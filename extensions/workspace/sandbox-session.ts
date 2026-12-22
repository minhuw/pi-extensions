import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { isAbsolute } from "node:path";
import type { ExtensionAPI, ExtensionContext, SessionHeader, SessionShutdownEvent, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import { SANDBOX_ENTRY, SANDBOX_EVENT, type SandboxAuthority, type SandboxExecutor, type SandboxOperation, type SandboxRequest } from "../sandbox-contract.ts";
import { containsPath, readProjectPolicy, resolveLiteralPath } from "./policy.ts";
import { WorkspaceQuotaError, type WorkspaceTouchResult } from "./registry.ts";
import { sandboxBackend, sandboxDefault, switchOrigin, type SandboxSwitch } from "./sandbox-config.ts";
import { canonicalDirectoryIdentity, isCurrentGrant, sameDirectory } from "./sandbox-grants.ts";
import { createSandboxPolicy, type SandboxGrant } from "./sandbox-policy.ts";

export const SESSION_LINK_TYPE = "pi-extensions.session-link";

type Manager = ExtensionContext["sessionManager"];
type Snapshot = { source?: string; enabled: boolean; failure?: string };

/** Shared by loaders, including separately imported copies of this extension. */
export function createSessionState() {
	return {
		active: new Set<SandboxSession>(),
		forks: new Map<string, Snapshot>(),
		memoryForks: new WeakMap<Manager, Snapshot>(),
		memoryOwners: new WeakMap<Manager, string>(),
	};
}

type State = ReturnType<typeof createSessionState>;

function latest(manager: Manager, type: string) {
	return manager.getEntries().findLast((entry) => entry.type === "custom" && entry.customType === type);
}

export function isChildSession(ctx: ExtensionContext): boolean {
	return !!latest(ctx.sessionManager, SESSION_LINK_TYPE);
}

/** Pi does not create the file until the first conversation message. */
function sessionPath(file: string | undefined, cwd: string): string | undefined {
	if (!file) return;
	return fs.existsSync(file) ? fs.realpathSync.native(file) : resolveLiteralPath(file, cwd);
}

function headerKey(header: SessionHeader | null): string {
	if (header?.type !== "session" || !header.id || !header.timestamp || !header.cwd) throw new Error("Invalid sandbox session header.");
	return JSON.stringify([header.id, header.timestamp, header.cwd, header.parentSession]);
}

/** Only the header is needed. Never include transcript text in a parse error. */
function readHeader(file: string): string {
	const descriptor = fs.openSync(file, "r");
	try {
		const buffer = Buffer.alloc(16 * 1024);
		const bytes = fs.readSync(descriptor, buffer);
		const end = buffer.subarray(0, bytes).indexOf(10);
		if (end < 0 && bytes === buffer.length) throw new Error("Sandbox session header is too large.");
		try {
			return headerKey(JSON.parse(buffer.toString("utf8", 0, end < 0 ? bytes : end)));
		} catch {
			throw new Error("Cannot verify the sandbox session header.");
		}
	} finally {
		fs.closeSync(descriptor);
	}
}

const modeText = (enabled: boolean) => enabled
	? "The command sandbox is on. Bash and managed commands require session or project approval for external writes. Use write or edit for a single approved write."
	: "The command sandbox is off. Workspace write approvals still apply.";

export class SandboxSession {
	readonly manager: Manager;
	readonly id: string;
	readonly file: string | undefined;
	readonly root: string;
	readonly owner: string;
	readonly child: boolean;
	readonly grants = new Map<string, SandboxGrant>();
	readonly legacyPaths = new Set<string>();
	readonly authority: SandboxAuthority;
	private readonly projectIdentity: string;
	private readonly header: string;
	private readonly parent?: SandboxSession;
	private readonly unsubscribe: () => void;
	private fileSeen: boolean;
	private setting: SandboxSwitch = { enabled: true };
	private legacyNotified = false;
	private revision = 0;
	private failure?: string;

	constructor(
		private readonly pi: ExtensionAPI,
		private readonly ctx: ExtensionContext,
		private readonly state: State,
		private readonly activeSessionIds: Set<string>,
		private readonly onTouch: (result: WorkspaceTouchResult) => void,
		private readonly onQuota: (error: WorkspaceQuotaError) => void,
		fromChildHook: boolean,
	) {
		const manager = ctx.sessionManager;
		this.manager = manager;
		this.id = manager.getSessionId();
		this.file = sessionPath(manager.getSessionFile(), ctx.cwd);
		this.fileSeen = !!this.file && fs.existsSync(this.file);
		this.header = headerKey(manager.getHeader());
		this.root = fs.realpathSync.native(ctx.cwd);
		this.projectIdentity = canonicalDirectoryIdentity(this.root);
		let identity = this.file;
		if (!identity) {
			identity = state.memoryOwners.get(manager) ?? randomUUID();
			state.memoryOwners.set(manager, identity);
		}
		this.child = fromChildHook || isChildSession(ctx);
		if (this.child) this.parent = this.findParent();
		// Leave out the birthtime. A copy into the project can move it, and a reload must keep the session's leases.
		this.owner = createHash("sha256").update(JSON.stringify([
			identity, this.header, this.root, this.projectIdentity.split(":", 2), this.parent?.owner,
		])).digest("hex");
		this.authority = {
			owner: this.owner,
			required: () => this.required(),
			authorize: async (operation) => {
				try {
					const policy = await this.protectedPolicy();
					return await policy.authorize(operation);
				} catch (error) {
					if (error instanceof WorkspaceQuotaError) this.onQuota(error);
					throw error;
				}
			},
		};
		state.active.add(this);
		activeSessionIds.add(this.id);
		this.unsubscribe = pi.events.on(SANDBOX_EVENT, (data) => {
			const request = data as SandboxRequest;
			if (request?.target === "workspace" && request.session === manager) request.reply(this.authority);
		});
	}

	start(event: SessionStartEvent): void {
		if (this.child) return;
		if (event.reason === "fork") {
			const snapshot = this.file ? this.state.forks.get(this.file) : this.state.memoryForks.get(this.manager);
			if (this.file) this.state.forks.delete(this.file);
			else this.state.memoryForks.delete(this.manager);
			const source = sessionPath(event.previousSessionFile, this.root);
			// A historical branch may contain an obsolete off entry, or no switch at all.
			const current = snapshot && snapshot.source === source ? snapshot : undefined;
			if (current?.failure) this.failure = current.failure;
			else this.save({ enabled: current?.enabled ?? true, source: "fork", platform: process.platform });
			return;
		}
		const entry = latest(this.manager, SANDBOX_ENTRY);
		if (entry?.type !== "custom") {
			const setting = sandboxDefault();
			// Leave the switch unset on error so fixing the global file and reloading can recover.
			if ("failure" in setting) this.failure = setting.failure;
			else this.save(setting);
			return;
		}
		const setting = entry.data as SandboxSwitch | undefined;
		if (typeof setting?.enabled === "boolean") this.setting = { ...setting };
		else this.failure = "Invalid sandbox switch. Run /sandbox on or /sandbox off to set it explicitly.";
	}

	close(event: SessionShutdownEvent): void {
		this.state.active.delete(this);
		this.unsubscribe();
		if (event.reason !== "reload" && ![...this.state.active].some((other) => other.id === this.id)) {
			this.activeSessionIds.delete(this.id);
		}
		if (event.reason === "fork" && !this.child) {
			// A broken global default has no saved switch. Do not turn the provisional value into a choice on fork.
			const failure = this.failure && !latest(this.manager, SANDBOX_ENTRY) ? this.failure : undefined;
			const snapshot = { source: this.file, enabled: this.setting.enabled, failure };
			const target = sessionPath(event.targetSessionFile, this.root);
			if (target) this.state.forks.set(target, snapshot);
			else this.state.memoryForks.set(this.manager, snapshot);
		}
	}

	private save(setting: SandboxSwitch): void {
		// An append failure must never turn protection off or let an attempted enable run unprotected.
		this.setting = { enabled: true };
		this.failure = "Could not save the sandbox switch. Run /sandbox on or /sandbox off again.";
		this.revision++;
		this.pi.appendEntry(SANDBOX_ENTRY, setting);
		this.setting = { ...setting };
		this.failure = undefined;
	}

	private findParent(): SandboxSession | undefined {
		const link = latest(this.manager, SESSION_LINK_TYPE);
		if (link?.type !== "custom") return;
		const data = link.data as { parentSessionId?: unknown; parentSessionFile?: unknown } | undefined;
		if (!data?.parentSessionId || typeof data.parentSessionId !== "string") return;
		const file = data.parentSessionFile;
		if (file !== undefined && (typeof file !== "string" || !isAbsolute(file))) return;
		const canonical = sessionPath(file, this.root);
		const matches = [...this.state.active].filter((other) => other.id === data.parentSessionId && other.file === canonical);
		return matches.length === 1 ? matches[0] : undefined;
	}

	private assertIdentity(): void {
		if (this.manager.getSessionId() !== this.id || this.manager.getHeader()?.id !== this.id ||
			headerKey(this.manager.getHeader()) !== this.header || sessionPath(this.manager.getSessionFile(), this.root) !== this.file ||
			fs.realpathSync.native(this.ctx.cwd) !== this.root || !sameDirectory(this.projectIdentity, canonicalDirectoryIdentity(this.root))) {
			throw new Error("Sandbox session or project identity changed.");
		}
		if (!this.file) return;
		if (!this.fileSeen && !fs.existsSync(this.file)) {
			if (this.manager.getEntries().some((entry) => entry.type === "message" && ["user", "assistant"].includes(entry.message.role))) {
				throw new Error("Sandbox session file is missing.");
			}
			return;
		}
		this.fileSeen = true;
		if (!fs.statSync(this.file).isFile() || readHeader(this.file) !== this.header) throw new Error("Sandbox session file header changed.");
	}

	private verifiedSessions(): SandboxSession[] {
		const chain: SandboxSession[] = [];
		let current: SandboxSession = this;
		while (true) {
			if (!this.state.active.has(current)) throw new Error("Sandbox session is no longer active.");
			if ([...this.state.active].some((other) => other !== current &&
				(other.manager === current.manager || (current.file && other.file === current.file)))) {
				throw new Error("Ambiguous sandbox session binding.");
			}
			current.assertIdentity();
			chain.push(current);
			if (!current.child) {
				if (isChildSession(current.ctx)) throw new Error("Sandbox session link changed.");
				return chain;
			}
			if (!current.parent || current.findParent() !== current.parent || chain.includes(current.parent)) {
				throw new Error("Missing, stale or ambiguous sandbox parent session link.");
			}
			current = current.parent;
		}
	}

	private sessions(): SandboxSession[] {
		const chain = this.verifiedSessions();
		const failure = chain.at(-1)!.failure;
		if (failure) throw new Error(failure);
		return chain;
	}

	required(): boolean {
		return this.sessions().at(-1)!.setting.enabled;
	}

	interactive(ctx: ExtensionContext = this.ctx): boolean {
		return !this.child && ctx.hasUI && (ctx.mode === "tui" || ctx.mode === "rpc");
	}

	private projectSessions(): SandboxSession[] {
		const current = canonicalDirectoryIdentity(this.root);
		return [...this.state.active].filter((other) => other.root === this.root && sameDirectory(other.projectIdentity, current));
	}

	revoke(path: string): void {
		for (const session of this.projectSessions()) {
			for (const entry of session.legacyPaths) if (containsPath(path, entry)) session.legacyPaths.delete(entry);
			for (const entry of session.grants.keys()) if (containsPath(path, entry)) session.grants.delete(entry);
		}
	}

	/** An operation may outlive its activation, a parent's mode change, or an approval dialog. */
	guard(executor?: SandboxExecutor) {
		const sessions = this.sessions();
		const root = sessions.at(-1)!;
		const revision = root.revision;
		const assertCurrent = () => {
			this.sessions();
			if (root.revision !== revision) throw new Error("Sandbox mode changed during authorization.");
			if (executor && this.executor() !== executor) throw new Error("Processes sandbox executor changed during authorization.");
		};
		// Static off-mode checks and ordinary direct writes do not require a viable command sandbox.
		const policy = () => createSandboxPolicy({
			ctx: this.ctx, owner: this.owner, sessions: () => sessions, activeSessionIds: this.activeSessionIds,
			projectSessions: () => this.projectSessions().map((session) => session.grants),
			interactive: () => this.interactive(), assertCurrent, onTouch: this.onTouch,
		});
		const access = {
			activeSessionIds: this.activeSessionIds,
			// The registry rereads sessions under lock, including after an interactive claim.
			get sessions() { assertCurrent(); return sessions; },
		};
		const paths = async () => {
			if (root.setting.enabled) return policy().paths();
			const project = await readProjectPolicy(this.root);
			const grants = [...(project.grants ?? []), ...sessions.flatMap((session) => [...session.grants.values()])];
			return [...new Set([
				...project.allowedPaths, ...sessions.flatMap((session) => [...session.legacyPaths]),
				...grants.filter(isCurrentGrant).map((grant) => grant.path),
			])];
		};
		return { enabled: root.setting.enabled, sessions, assertCurrent, access, paths, get policy() { return policy(); } };
	}

	private executor(): SandboxExecutor {
		const replies: SandboxExecutor[] = [];
		this.pi.events.emit(SANDBOX_EVENT, {
			target: "processes", session: this.manager, reply: (executor) => replies.push(executor),
		} satisfies SandboxRequest);
		if (replies.length !== 1 || typeof replies[0]?.probe !== "function" || typeof replies[0]?.running !== "function") {
			throw new Error(`${replies.length > 1 ? "Ambiguous" : "Missing or incompatible"} Processes sandbox executor. Reload or restart Pi.`);
		}
		return replies[0];
	}

	async notifyLegacy(): Promise<void> {
		if (this.legacyNotified || !this.interactive()) return;
		const { allowedPaths } = await readProjectPolicy(this.root);
		if (!allowedPaths.length || this.legacyNotified || !this.required()) return;
		this.legacyNotified = true;
		this.ctx.ui.notify("The sandbox ignores legacy path approvals. Review /sandbox status and confirm needed paths with /workspace allow <path>.", "warning");
	}

	private async protectedPolicy() {
		const executor = this.executor();
		const guard = this.guard(executor);
		if (!guard.enabled) throw new Error("Sandbox protection is no longer enabled.");
		await this.notifyLegacy();
		await executor.probe();
		guard.assertCurrent();
		return guard.policy;
	}

	async check(operation?: SandboxOperation): Promise<void> {
		const policy = await this.protectedPolicy();
		if (operation) await policy.check(operation);
	}

	message() {
		const root = this.verifiedSessions().at(-1)!;
		const content = root.failure
			? "Command launches are blocked until the user fixes the sandbox setting."
			: modeText(root.setting.enabled);
		if (typeof this.manager.buildSessionProjection === "function") {
			const entries = this.manager.buildSessionProjection().entries;
			const seen = entries.findLast(({ sourceEntry, messages }) =>
				sourceEntry.type === "custom_message" && sourceEntry.customType === SANDBOX_ENTRY && messages.length > 0);
			if (seen?.messages.some((message) => "content" in message && message.content === content)) return;
		} else {
			// Pi 1.3 and 1.4 predate projections and context edits.
			const entries = this.manager.buildContextEntries?.() ?? this.manager.getBranch();
			const seen = entries.findLast((entry) => entry.type === "custom_message" && entry.customType === SANDBOX_ENTRY);
			if (seen?.type === "custom_message" && seen.content === content) return;
		}
		return { message: { customType: SANDBOX_ENTRY, content, display: false } };
	}

	async command(args: string, ctx: ExtensionContext): Promise<void> {
		if (!this.interactive() || !this.interactive(ctx) || isChildSession(ctx)) {
			ctx.ui.notify("/sandbox is available only in an interactive root session.", "warning");
			return;
		}
		const action = args.trim().toLowerCase() || "status";
		if (!["on", "off", "status"].includes(action)) {
			ctx.ui.notify("Usage: /sandbox on | off | status", "warning");
			return;
		}
		this.verifiedSessions();
		if (action !== "status") this.save({ enabled: action === "on", source: "user", platform: process.platform });
		this.pi.appendEntry("pi-extensions.command", { command: "sandbox", kind: "extension", extension: "workspace" });
		if (action === "on") await this.notifyLegacy();
		const { enabled } = this.setting;
		const lines = [
			this.failure ? `Sandbox blocked. ${this.failure} Project root ${this.root}.`
				: `Sandbox ${enabled ? "on (required)" : "off"}. Source ${switchOrigin(this.setting)}. Project root ${this.root}.`,
			`Backend ${sandboxBackend()}.`,
		];
		let blocked = !!this.failure;
		try {
			const executor = this.executor();
			const running = executor.running();
			if (running.length) lines.push(`Running commands retain their launch permissions (command and owner)\n${running.join("\n")}`);
			if (action !== "off") {
				if (enabled && !this.failure) await this.check();
				else await executor.probe();
				lines.push("Probe passed.");
			} else lines.push("Probe skipped while off.");
		} catch (error) {
			blocked = enabled;
			lines.push(`${blocked ? "Blocked" : "Probe unavailable"}. ${error instanceof Error ? error.message : String(error)}`);
		}
		if (action === "status" && enabled) {
			const { allowedPaths } = await readProjectPolicy(this.root);
			if (allowedPaths.length) lines.push(`Unconfirmed legacy approvals are ignored. Use /workspace allow <path> to confirm each one.\n${allowedPaths.join("\n")}`);
		}
		ctx.ui.notify(lines.join("\n"), blocked ? "error" : "info");
	}
}
