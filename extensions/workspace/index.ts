import * as fs from "node:fs";
import { resolve } from "node:path";
import { type Static, Type } from "typebox";
import type { ExtensionAPI, ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { releaseAndCollectWorkspace, runScheduledSweep, runWorkspaceGc, summarizeGc, type GcResult } from "./gc.ts";
import { handleRecoverCommand } from "./recover-command.ts";
import { createSessionState, SandboxSession } from "./sandbox-session.ts";
import { reopenOwnedWorkspaces, touchAuthorizedWorkspace, WorkspaceClaimRequiredError } from "./sandbox-registry.ts";
import { effectiveProjectGrants } from "./sandbox-policy.ts";
import { inspectApproval } from "./sandbox-grants.ts";
import {
	allowProjectPath,
	containsPath,
	denyProjectPath,
	ensureWorkspacesClosure,
	evaluatePathAccess,
	expandHomeTokens,
	extractAgentBrowserWriteTargets,
	extractAgentDesktopWriteTargets,
	extractWorkspaceNameFromPath,
	inspectBashCommand,
	normalizeAgentDesktopCwd,
	normalizeFileToolPath,
	policyFilePath,
	type ProjectPolicy,
	readProjectPolicy,
	resolveCanonicalPath,
	resolveLiteralPath,
	workspaceGitFilePath,
	workspacesDir,
} from "./policy.ts";
import {
	assertWorkspaceQuota,
	heldWorkspaceNames,
	inspectWorkspaceSafety,
	markSessionWorkspacesClosed,
	readRegistry,
	registryFilePath,
	registryLockFilePath,
	setWorkspacePin,
	syncWorkspaces,
	touchWorkspace,
	validateWorkspaceName,
	WORKSPACE_LIMITS,
	WorkspaceQuotaError,
	type CreateOrTouchWorkspaceInput,
	type WorkspaceSafetyReport,
	type WorkspaceTouchResult,
} from "./registry.ts";

export const WORKSPACE_SHARED_KEY = Symbol.for("pi-extensions.workspace");
export const CHILD_SESSION_HOOKS = Symbol.for("pi-extensions.child-session-hooks");
export { isChildSession, SESSION_LINK_TYPE } from "./sandbox-session.ts";
export const TELEMETRY_TYPE = "pi-extensions.workspace";

export interface ChildSessionHook {
	name: string;
	extensionFactory: (pi: ExtensionAPI) => void;
}

export interface WorkspaceSharedState {
	activeSessionIds: Set<string>;
	sandbox: ReturnType<typeof createSessionState>;
	/** In-flight automatic sweeps by canonical project directory: one per project in this process. */
	sweeps: Map<string, Promise<void>>;
	hook?: ChildSessionHook;
}

const boundApis = new WeakSet<ExtensionAPI>();

function getSharedState(): WorkspaceSharedState {
	const g = globalThis as Record<symbol, unknown>;
	let state = g[WORKSPACE_SHARED_KEY] as WorkspaceSharedState | undefined;
	if (!state) {
		state = {
			activeSessionIds: new Set<string>(),
			sandbox: createSessionState(),
			sweeps: new Map<string, Promise<void>>(),
		};
		g[WORKSPACE_SHARED_KEY] = state;
	}
	// An older load mixed project approvals with session approvals. Never import those copies.
	if (!state.sandbox) {
		state.sandbox = createSessionState();
		delete state.hook;
	}
	state.sweeps ??= new Map<string, Promise<void>>();
	return state;
}

function getChildHooksSet(): Set<ChildSessionHook> {
	const g = globalThis as Record<symbol, unknown>;
	let hooks = g[CHILD_SESSION_HOOKS] as Set<ChildSessionHook> | undefined;
	if (!(hooks instanceof Set)) {
		hooks = new Set<ChildSessionHook>();
		g[CHILD_SESSION_HOOKS] = hooks;
	}
	return hooks;
}

function syncChildSessionHook(): void {
	const state = getSharedState();
	state.hook ??= { name: "workspace", extensionFactory: (pi) => installWorkspace(pi, true) };
	const hooks = getChildHooksSet();
	if (state.sandbox.active.size > 0) {
		for (const item of [...hooks]) {
			if (item.name === "workspace" && item !== state.hook) {
				hooks.delete(item);
			}
		}
		hooks.add(state.hook);
	} else {
		delete state.hook;
		for (const item of [...hooks]) {
			if (item.name === "workspace") {
				hooks.delete(item);
			}
		}
	}
}

/** Resolves when every automatic sweep running in this process has finished. */
export async function settleWorkspaceSweeps(): Promise<void> {
	await Promise.all([...getSharedState().sweeps.values()]);
}

/** The recovery store protects its entire tree. The other entries, including `.git`, match only themselves. */
function managedStateFiles(cwd: string) {
	return [policyFilePath(cwd), registryFilePath(cwd), registryLockFilePath(cwd), workspaceGitFilePath(cwd), { tree: `${workspacesDir(cwd)}/.recovery` }];
}

/** Match literal paths through symlinks, ignoring case for case-insensitive filesystems. */
function findManagedStateFile(targetPaths: string[], cwd: string): string | undefined {
	const resolvedTargets = targetPaths.map((targetPath) => resolveLiteralPath(targetPath, cwd).toLowerCase());
	for (const state of managedStateFiles(cwd)) {
		if (typeof state === "string") {
			if (resolvedTargets.includes(resolveCanonicalPath(state).toLowerCase())) return state;
		} else {
			const root = resolveCanonicalPath(state.tree).toLowerCase();
			if (resolvedTargets.some((target) => containsPath(root, target))) return state.tree;
			// A tool can replace a link in the recovery store even when its destination is outside.
			if (targetPaths.some((entry) => containsPath(state.tree.toLowerCase(), entry.toLowerCase()))) return state.tree;
		}
	}
	return undefined;
}

export function buildWorkspaceSystemPromptSection(cwd: string): string {
	return `Workspace rules: Keep file writes inside the current project (${cwd}). When you need a side checkout, clone, worktree, or isolated experiment, create it under ${cwd}/.pi/workspaces/<name> (which is git-ignored) or use the workspace tool. Ephemeral temporary files may use /tmp. Do not create or modify directories in ~/projects or other paths outside ${cwd} unless explicitly approved by the user.`;
}

export const WorkspaceToolParameters = Type.Object({
	action: Type.Union([
		Type.Literal("create"),
		Type.Literal("release"),
		Type.Literal("pin"),
		Type.Literal("unpin"),
		Type.Literal("list"),
	]),
	name: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
	purpose: Type.Optional(Type.String({ maxLength: 500 })),
	ttlHours: Type.Optional(Type.Number({ minimum: 0 })),
});

/** A copy of a call's raw arguments without blank optional fields. Validation would reject a blank name and turn a blank ttlHours into 0. */
function prepareWorkspaceArguments(args: unknown): Static<typeof WorkspaceToolParameters> {
	if (typeof args !== "object" || args === null || Array.isArray(args)) return args as Static<typeof WorkspaceToolParameters>;
	const required: readonly string[] = WorkspaceToolParameters.required;
	const given = Object.entries(args).filter(([key, value]) => required.includes(key) || typeof value !== "string" || value.trim());
	return Object.fromEntries(given) as Static<typeof WorkspaceToolParameters>;
}

export type WorkspaceTelemetry =
	| { event: "create"; name: string; source: "tool" | "guard"; held: number; projectTotal: number }
	| { event: "quota_refused"; name: string; held: string[]; limit: number }
	| {
			event: "release";
			name: string;
			status: string;
			removed: boolean;
			reasons: string[];
			sizeBytes: number;
			ageMs: number;
	  }
	| {
			event: "sweep";
			trigger: "session_start" | "manual";
			removed: string[];
			bytesFreed: number;
			counts: Record<string, number>;
			durationMs: number;
	  }
	| { event: "session_end"; reason: string; held: string[] };

function sweepTelemetry(trigger: "session_start" | "manual", result: GcResult, durationMs: number): WorkspaceTelemetry {
	const { counts, bytesFreed } = summarizeGc(result);
	return {
		event: "sweep",
		trigger,
		removed: result.removed.map((report) => report.entry.name),
		bytesFreed,
		counts,
		durationMs,
	};
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

async function inspectWorkspaces(cwd: string): Promise<WorkspaceSafetyReport[]> {
	const entries = await syncWorkspaces(cwd);
	const { activeSessionIds } = getSharedState();
	return Promise.all(entries.map((entry) => inspectWorkspaceSafety(entry, { activeSessionIds })));
}

// Keep inspection snapshots, Git HEADs and individual recovery paths out of the session transcript.
function listDetails(report: WorkspaceSafetyReport) {
	const { entry, status, reasons, sizeBytes, isWorktree, worktreeMainRepo, removalBlocked, inventory } = report;
	return {
		entry, status, reasons, sizeBytes, isWorktree, worktreeMainRepo, removalBlocked,
		...(inventory && { preserveBytes: inventory.preserveBytes, discardBytes: inventory.discardBytes, artifacts: inventory.artifacts }),
	};
}

function workspaceSize(report: WorkspaceSafetyReport): string {
	return report.removalBlocked && !report.sizeBytes ? "size unknown" : `${formatBytes(report.sizeBytes)} logical`;
}

function describeCleanup(report: GcResult["kept"][number], action: "preview" | "removed" | "kept"): string {
	const { inventory, recoveryId } = report;
	const parts: string[] = [];
	// Managed SAFE reasons describe these same actions without names or sizes.
	if (action !== "kept" && inventory) {
		const preview = action === "preview";
		if (inventory.files.length) {
			parts.push(`${preview ? "would save" : "saved"} ${formatBytes(inventory.preserveBytes)} of local files for recovery`);
		}
		if (inventory.artifacts.length) {
			const names = inventory.artifacts.map((name) => `${name}/`).join(" and ");
			const discard = preview ? "would permanently discard" : "permanently discarded";
			const warning = preview ? ", including hand-written files" : "";
			parts.push(`${discard} ${names} (${formatBytes(inventory.discardBytes)} of ignored artifacts${warning})`);
		}
	}
	if (!parts.length) parts.push(report.reasons.join(", "));
	if (recoveryId) {
		if (report.recoveryBytes !== undefined) parts.push(`recovery copy (${formatBytes(report.recoveryBytes)})`);
		parts.push(`/workspace recover ${recoveryId}`);
	}
	return parts.join(" · ");
}

function formatWorkspaceList(cwd: string, reports: WorkspaceSafetyReport[], source: "tool" | "command"): string {
	if (!reports.length) return `No workspaces in ${workspacesDir(cwd)}.`;
	const lines = reports.map((report) => {
		const { entry, status } = report;
		const label = source === "tool" ? `- ${entry.name} [${status}]` : `  ${entry.name}: ${status}`;
		const remove = status === "SAFE";
		const reason = describeCleanup(report, remove ? "preview" : "kept");
		const purpose = entry.purpose ? ` (${entry.purpose})` : "";
		return `${label} (${reason}) — ${workspaceSize(report)} · GC would ${remove ? "remove" : "keep"} it — ${entry.path}${purpose}`;
	});
	return `Workspaces in ${workspacesDir(cwd)}:\n${lines.join("\n")}`;
}

function formatGc(result: GcResult, scope: "project" | "all" | "scheduled"): string {
	const { dryRun, prunedProjects, pinned } = result;
	const scheduled = scope === "scheduled";
	// A routine sweep stays quiet unless it saved files, discarded artifacts or hit a blocker.
	const removed = scheduled ? result.removed.filter((r) => r.recoveryId || r.inventory?.artifacts.length) : result.removed;
	const kept = scheduled ? result.kept.filter((r) => r.removalBlocked || r.recoveryId) : result.kept;
	if (scheduled && !removed.length && !kept.length) return "";

	const { recoveryBytes } = summarizeGc(result);
	const removedBytes = result.removed.reduce((total, report) => total + report.sizeBytes, 0);
	const name = (report: WorkspaceSafetyReport) => scope === "all" ? report.entry.path : report.entry.name;
	const removedSize = `${formatBytes(removedBytes)} ${dryRun ? "to remove" : "removed"}`;
	const retainedSize = `${formatBytes(recoveryBytes)} ${dryRun ? "to retain" : "retained"} in recovery`;
	const lines = [
		scheduled ? "Workspace sweep" : `${dryRun ? "[Dry run] " : ""}Workspace GC complete`,
		`Estimated logical sizes — ${removedSize}, ${retainedSize}.`,
	];
	if (scope === "all" && [...removed, ...kept].some((r) => r.recoveryId)) {
		lines.push("Run each recovery command in the project shown.");
	}
	const groups = [
		{ title: dryRun ? "Would remove" : "Removed", action: dryRun ? "preview" : "removed", reports: removed },
		{ title: dryRun ? "Would keep" : "Kept", action: "kept", reports: kept },
	] as const;
	for (const { title, action, reports } of groups) {
		if (!scheduled) lines.push(`${title} (${reports.length})`);
		for (const report of reports) {
			const label = scheduled ? `${title} ${name(report)}` : `  ${name(report)}`;
			lines.push(`${label} (${report.status}, ${workspaceSize(report)}) — ${describeCleanup(report, action)}`);
		}
	}
	if (pinned.length) lines.push(`Newly pinned (${pinned.length}): ${pinned.map(name).join(", ")}`);
	if (prunedProjects.length) lines.push(`Pruned missing projects (${prunedProjects.length}): ${prunedProjects.join(", ")}`);
	return lines.join("\n");
}

export default function workspaceExtension(pi: ExtensionAPI): void {
	installWorkspace(pi, false);
}

function installWorkspace(pi: ExtensionAPI, fromChildHook: boolean): void {
	if (boundApis.has(pi)) return;
	boundApis.add(pi);

	let activation: SandboxSession | undefined;
	const current = (ctx: ExtensionContext) => {
		if (!activation || activation.manager !== ctx.sessionManager) throw new Error("Missing or stale Workspace session binding.");
		return activation;
	};
	// Whether a session is bound to this instance: telemetry and background notices need one.
	let bound = false;

	const emitTelemetry = (data: WorkspaceTelemetry) => {
		if (!bound) return;
		try {
			pi.appendEntry(TELEMETRY_TYPE, data);
		} catch (error) {
			// Telemetry never breaks the operation it records.
			console.error(`[workspace] telemetry entry "${data.event}" failed:`, error);
		}
	};

	const recordTouch = (result: WorkspaceTouchResult, source: "tool" | "guard") => {
		if (!result.acquired) return;
		emitTelemetry({
			event: "create",
			name: result.entry.name,
			source,
			held: result.held.length,
			projectTotal: result.projectTotal,
		});
	};

	const recordQuotaRefusal = (error: WorkspaceQuotaError) => {
		emitTelemetry({ event: "quota_refused", name: error.requested[0]!, held: error.held, limit: error.limit });
	};

	/** Starts the project's automatic sweep in the background, at most one per project in this process. */
	const startSweep = (ctx: ExtensionContext) => {
		const state = getSharedState();
		const projectCwd = resolveCanonicalPath(ctx.cwd);
		if (state.sweeps.has(projectCwd)) return;
		const sweep = (async () => {
			try {
				const outcome = await runScheduledSweep({
					cwd: projectCwd,
					intervalMs: WORKSPACE_LIMITS.sweepIntervalMs,
					activeSessionIds: state.activeSessionIds,
				});
				if (!outcome) return;
				const { result, durationMs } = outcome;
				emitTelemetry(sweepTelemetry("session_start", result, durationMs));
				const { counts, reviewBytes } = summarizeGc(result);
				const failed = result.kept.some((report) => report.removalBlocked);
				const notices = [formatGc(result, "scheduled")];
				if (counts.REVIEW >= WORKSPACE_LIMITS.reviewNoticeThreshold) {
					notices.push(`${counts.REVIEW} workspaces in ${workspacesDir(projectCwd)} need review (${formatBytes(reviewBytes)}); run /workspace gc to review them.`);
				}
				const message = notices.filter(Boolean).join("\n");
				if (message && bound && ctx.hasUI) ctx.ui.notify(message, failed ? "error" : "info");
				else if (failed) console.error(`[workspace] ${message}`);
			} catch (error) {
				const message = `Workspace sweep of ${workspacesDir(projectCwd)} failed: ${error instanceof Error ? error.message : String(error)}`;
				if (bound && ctx.hasUI) {
					ctx.ui.notify(message, "error");
				} else {
					console.error(`[workspace] ${message}`);
				}
			} finally {
				state.sweeps.delete(projectCwd);
			}
		})();
		state.sweeps.set(projectCwd, sweep);
	};

	pi.registerCommand("sandbox", {
		description: "Control local command write protection with /sandbox on | off | status",
		handler: async (args, ctx) => current(ctx).command(args, ctx),
	});

	pi.on("session_start", async (event, ctx) => {
		const state = getSharedState();
		activation?.close({ type: "session_shutdown", reason: "reload" });
		const session = new SandboxSession(pi, ctx, state.sandbox, state.activeSessionIds,
			(result) => recordTouch(result, "guard"), recordQuotaRefusal, fromChildHook);
		activation = session;
		bound = true;
		syncChildSessionHook();
		// Processes may start later on this same loader. Probe at the first command or status request.
		session.start(event);
		try {
			await ensureWorkspacesClosure(ctx.cwd);
		} catch {
			// Read-only projects still get the guard. Protected launches must validate the closure themselves.
			return;
		}
		let guard;
		try {
			guard = session.guard();
		} catch (error) {
			// Keep the binding so an unlinked child still blocks launches and a root can repair its switch.
			if (session.interactive()) ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			return;
		}
		if (guard.enabled) await session.notifyLegacy();
		try {
			// Restore verified leases even while off. A later switch must not require another claim.
			await reopenOwnedWorkspaces(ctx.cwd, guard.access);
		} catch (error) {
			// Keep the guard active, but never sweep leases that we could not check for resume.
			const message = `Could not restore workspace leases. ${error instanceof Error ? error.message : String(error)}`;
			if (session.interactive()) ctx.ui.notify(message, "error");
			else console.error(`[workspace] ${message}`);
			return;
		}
		if (!session.child && (ctx.mode === "tui" || ctx.mode === "rpc")) startSweep(ctx);
	});

	pi.on("session_shutdown", async (event, ctx) => {
		if (!activation) return;
		const session = current(ctx);
		const { id: sessionId, owner } = session;
		// Revoke before any I/O, including telemetry and lock acquisition.
		activation = undefined;
		session.close(event);
		syncChildSessionHook();
		try {
			if (fs.existsSync(registryFilePath(ctx.cwd))) {
				emitTelemetry({ event: "session_end", reason: event.reason, held: heldWorkspaceNames(await readRegistry(ctx.cwd), sessionId) });
			}
		} finally {
			bound = false;
			// A reloaded session keeps its open leases. A shared id alone never identifies the owner.
			if (event.reason !== "reload" && ![...getSharedState().sandbox.active].some((other) => other.owner === owner)) {
				await markSessionWorkspacesClosed(ctx.cwd, sessionId, undefined, undefined, owner);
			}
		}
	});

	pi.on("before_agent_start", async (event, ctx) => {
		try {
			if (ctx.cwd && fs.existsSync(ctx.cwd)) {
				await ensureWorkspacesClosure(ctx.cwd);
			}
		} catch {
			// Ignore closure creation failure on read-only fs.
		}
		if (event?.systemPromptOptions) {
			event.systemPromptOptions.sections ??= {};
			event.systemPromptOptions.sections.workspace = buildWorkspaceSystemPromptSection(ctx.cwd);
		}
		return current(ctx).message();
	});

	pi.on("tool_call", async (event, ctx) => {
		if (!["bash", "process_start", "process_restart", "write", "edit", "agent_browser", "agent_desktop"].includes(event.toolName)) return;
		try {
			return await guardTool(event, ctx);
		} catch (error) {
			if (error instanceof WorkspaceQuotaError) recordQuotaRefusal(error);
			return { block: true, reason: error instanceof Error ? error.message : String(error) };
		}
	});

	async function guardTool(event: ToolCallEvent, ctx: ExtensionContext) {
		const state = getSharedState();
		const sandbox = current(ctx);
		const { id: sessionId } = sandbox;
		const guard = sandbox.guard();
		if (guard.enabled && (event.toolName === "bash" || event.toolName === "process_start" || event.toolName === "process_restart")) {
			// Early checks neither register workspaces nor supply a permit to the eventual launcher.
			// Only the manager knows the final command and directory for a restart.
			if (event.toolName === "process_restart") return sandbox.check();
			const input = event.input as { command: string; cwd?: string };
			const start = event.toolName === "process_start";
			// Preserve relative parent traversal for the static guard. Processes supplies the final real cwd at launch.
			const cwd = start && input.cwd ? input.cwd.replace(/^@/, "") : sandbox.root;
			return sandbox.check({ kind: start ? "start" : "bash", command: input.command, cwd });
		}

		let targetPaths: string[] = [];
		// Every local write target, deletions included: the state-file block sees them all.
		let localWritePaths: string[] = [];
		// Targets that create or change files; a deletion (`rm`, `rmdir`) never registers a workspace.
		let workspaceTouchPaths: string[] = [];
		let namedStateFile: string | undefined;
		const isFileTool = event.toolName === "write" || event.toolName === "edit";

		if (isFileTool) {
			const input = event.input as { path?: unknown; file_path?: unknown } | undefined;
			const rawPath = typeof input?.path === "string" ? input.path : typeof input?.file_path === "string" ? input.file_path : undefined;
			if (!rawPath) return undefined;
			// Judge the file Pi's tool will touch, not the raw argument (`@/x` and `file:///x` both mean `/x`).
			// Past this normalization Pi takes the path as written, so every check below reads it literally.
			let filePath: string;
			try {
				filePath = normalizeFileToolPath(rawPath);
			} catch (error) {
				return {
					block: true,
					reason: `Blocked write to "${rawPath}": ${error instanceof Error ? error.message : String(error)}`,
				};
			}
			targetPaths = [filePath];
			localWritePaths = [resolveLiteralPath(filePath, ctx.cwd, "entry")];
			workspaceTouchPaths = [filePath];
		} else if (event.toolName === "bash") {
			const input = event.input as { command?: unknown } | undefined;
			const command = typeof input?.command === "string" ? input.command : undefined;
			if (!command || !command.trim()) return undefined;
			// The extractor reads each word the way bash does and resolves it, so every check below reads these paths literally too.
			// A command that names a state file counts whatever it is, not only the writes the extractor knows.
			const inspected = inspectBashCommand(command, ctx.cwd, ctx.cwd, managedStateFiles(ctx.cwd));
			localWritePaths = inspected.writeTargets.map((target) => target.path);
			workspaceTouchPaths = inspected.writeTargets.filter((target) => !target.deletes).map((target) => target.path);
			namedStateFile = inspected.namedStateFile;
			targetPaths = localWritePaths;
		} else if (event.toolName === "process_start") {
			const input = event.input as { command?: unknown; cwd?: unknown } | undefined;
			const command = typeof input?.command === "string" ? input.command : undefined;
			const rawCwd = typeof input?.cwd === "string" && input.cwd.length > 0 ? input.cwd : undefined;
			const cleanedCwd = rawCwd ? (rawCwd.startsWith("@") ? rawCwd.slice(1) : rawCwd) : undefined;
			if ((!command || !command.trim()) && !cleanedCwd) return undefined;
			const targetCwd = cleanedCwd ? resolveLiteralPath(cleanedCwd, ctx.cwd) : ctx.cwd;
			if (command && command.trim()) {
				const inspected = inspectBashCommand(command, targetCwd, ctx.cwd, managedStateFiles(ctx.cwd));
				localWritePaths = inspected.writeTargets.map((target) => target.path);
				workspaceTouchPaths = inspected.writeTargets.filter((target) => !target.deletes).map((target) => target.path);
				namedStateFile = inspected.namedStateFile;
			}
			// Keep raw `cleanedCwd` first so `isRelativeParentTraversal` still fires in `evaluatePathAccess`.
			targetPaths = [...(cleanedCwd ? [cleanedCwd] : []), ...localWritePaths];
		} else if (event.toolName === "agent_browser") {
			const input = event.input as { argv?: unknown; cwd?: unknown } | undefined;
			const argv = Array.isArray(input?.argv)
				? input.argv.filter((arg): arg is string => typeof arg === "string")
				: [];
			const rawCwd = typeof input?.cwd === "string" && input.cwd.length > 0 ? input.cwd : undefined;
			if (argv.length === 0 && !rawCwd) return undefined;
			const targetCwd = rawCwd ? resolveLiteralPath(rawCwd, ctx.cwd) : ctx.cwd;
			const writeTargets = extractAgentBrowserWriteTargets(argv, targetCwd, "entry");
			localWritePaths = writeTargets;
			workspaceTouchPaths = writeTargets;
			// Keep raw `rawCwd` first so `isRelativeParentTraversal` still fires in `evaluatePathAccess`.
			targetPaths = [...(rawCwd ? [rawCwd] : []), ...localWritePaths];
		} else if (event.toolName === "agent_desktop") {
			const input = event.input as { argv?: unknown; cwd?: unknown } | undefined;
			const argv = Array.isArray(input?.argv)
				? input.argv.filter((arg): arg is string => typeof arg === "string" && arg.trim().length > 0)
				: [];
			const rawCwd = typeof input?.cwd === "string" ? input.cwd : undefined;
			if (argv.length === 0) return undefined;
			const normalizedCwd = normalizeAgentDesktopCwd(rawCwd);
			const targetCwd = normalizedCwd ? resolveLiteralPath(normalizedCwd, ctx.cwd) : ctx.cwd;
			const writeTargets = extractAgentDesktopWriteTargets(argv, targetCwd, "entry");
			if (writeTargets.length === 0) return undefined;
			localWritePaths = writeTargets;
			workspaceTouchPaths = writeTargets;
			targetPaths = writeTargets;
		} else {
			return undefined;
		}

		// The guard's own state and <cwd>/.git are never a tool's to write: no prompt, and no allow list unblocks them.
		const managedFile = findManagedStateFile(localWritePaths, ctx.cwd) ?? namedStateFile;
		if (managedFile) {
			if (managedFile.endsWith("/.recovery")) {
				return {
					block: true,
					reason: `Blocked change to "${managedFile}". The workspace extension manages this directory and its saved copies. Use "/workspace recover" to list, restore, or discard copies.`,
				};
			}
			if (managedFile === workspaceGitFilePath(ctx.cwd)) {
				return {
					block: true,
					reason: `Blocked write to "${managedFile}": modifying the workspace ".git" entry directly is not allowed because it controls Git metadata path access.`,
				};
			}
			return {
				block: true,
				reason: `Blocked write to "${managedFile}": this file is managed by the workspace extension and tool calls cannot change it. The user changes it with "/workspace allow <path>" or "/workspace deny <path>".`,
			};
		}

		// Workspaces this call touches; a path whose first segment is no valid workspace name registers nothing.
		const touchedWorkspaces = [
			...new Set(
				workspaceTouchPaths.flatMap((touchPath) => {
					const wsName = extractWorkspaceNameFromPath(touchPath, ctx.cwd, true);
					if (!wsName) return [];
					try {
						return [validateWorkspaceName(wsName)];
					} catch {
						return [];
					}
				}),
			),
		];
		// Refuse before any approval prompt: a call that would hold too many workspaces never runs.
		if (touchedWorkspaces.length > 0) {
			assertWorkspaceQuota(
				await readRegistry(ctx.cwd),
				sessionId,
				touchedWorkspaces,
				WORKSPACE_LIMITS.maxHeldPerSession,
				{ activeSessionIds: state.activeSessionIds },
			);
		}

		const policy: ProjectPolicy = guard.enabled
			? { allowedPaths: [], grants: effectiveProjectGrants(sandbox.root, guard.sessions) }
			: await readProjectPolicy(ctx.cwd);
		const sessionAllowed = new Set(guard.enabled ? [] : guard.sessions.flatMap((session) => [...session.legacyPaths]));
		const grants = [...(policy.grants ?? []), ...guard.sessions.flatMap((session) => [...session.grants.values()])];
		const seenResolved = new Set<string>();

		for (const rawTarget of targetPaths) {
			const check = evaluatePathAccess({
				targetPath: rawTarget,
				cwd: ctx.cwd,
				literal: true,
				sessionAllowed,
				projectAllowed: policy.allowedPaths,
				grants,
				protectParentCheckout: guard.enabled && isFileTool,
			});

			const resolvedPath = check.resolvedPath;
			if (seenResolved.has(resolvedPath)) continue;
			seenResolved.add(resolvedPath);

			if (check.allowed) continue;

			const blockedReason = check.requiredCheckout
				? `Blocked write to protected Git checkout at "${resolvedPath}". To allow the entire checkout, ask the user to run /workspace allow ${check.requiredCheckout}.`
				: `Blocked write outside project working directory: "${resolvedPath}". Use "${workspacesDir(ctx.cwd)}/<name>" for side workspaces or "/tmp" for temporary files, or ask the user to run "/workspace allow ${resolvedPath}".`;

			if (!sandbox.interactive(ctx) || typeof ctx.ui?.select !== "function") {
				return {
					block: true,
					reason: blockedReason,
				};
			}

			// Capture identity before asking. A one-time direct write may still have missing parent directories.
			let observed: ReturnType<typeof inspectApproval> | Error | undefined;
			if (guard.enabled) {
				try {
					observed = inspectApproval(resolvedPath);
				} catch (error) {
					observed = error instanceof Error ? error : new Error(String(error));
				}
			}
			const choice = await ctx.ui.select(
				`Allow write outside workspace (${resolvedPath})?`,
				check.requiredCheckout ? ["Allow once", "Deny"] : ["Allow once", "Allow for this session", "Allow for this project", "Deny"],
			);

			guard.assertCurrent();
			if (guard.enabled && resolveLiteralPath(rawTarget, ctx.cwd) !== resolvedPath) {
				throw new Error("The write target changed during approval.");
			}
			if (choice === "Allow once") {
				continue;
			}

			// Both lasting choices cover exactly the path the prompt shows, never its parent directory.
			if (choice === "Allow for this session" || choice === "Allow for this project") {
				const scope = choice === "Allow for this session" ? "session" : "project";
				if (observed) {
					if (observed instanceof Error) throw observed;
					await guard.policy.allow(resolvedPath, scope, { literal: true, kind: isFileTool ? "file" : undefined, observed });
				} else if (scope === "session") {
					sandbox.legacyPaths.add(resolvedPath);
					sessionAllowed.add(resolvedPath);
				} else {
					policy.allowedPaths.push(await allowProjectPath(ctx.cwd, resolvedPath, true));
				}
				continue;
			}

			return {
				block: true,
				reason: blockedReason,
			};
		}

		// Auto-register any workspace touched under <cwd>/.pi/workspaces/<name>.
		for (const wsName of touchedWorkspaces) {
			guard.assertCurrent();
			const input: CreateOrTouchWorkspaceInput = { name: wsName, source: "guard", sessionId, pid: process.pid, activeSessionIds: state.activeSessionIds };
			const result = guard.enabled
				? await touchAuthorizedWorkspace(ctx.cwd, input, guard.access)
				: await touchWorkspace(ctx.cwd, input);
			recordTouch(result, "guard");
		}

		guard.assertCurrent();
	}

	pi.registerTool({
		name: "workspace",
		label: "Workspace",
		description:
			"Create, list, pin, unpin, or release isolated project workspaces under <cwd>/.pi/workspaces/<name>. Use this for side git clones, worktrees, or scratch directories that belong to this project.",
		promptSnippet: "Manage isolated side workspaces under .pi/workspaces/<name> (create, list, pin, unpin, release).",
		parameters: WorkspaceToolParameters,
		prepareArguments: prepareWorkspaceArguments,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const sandbox = current(ctx);
			const sessionId = sandbox.id;
			const guard = sandbox.guard();

			if (params.action === "create") {
				if (!params.name) {
					throw new Error('Workspace "name" is required for action "create".');
				}
				const ttlMs = typeof params.ttlHours === "number" ? Math.round(params.ttlHours * 3600_000) : undefined;
				let result: WorkspaceTouchResult;
				try {
					const input: CreateOrTouchWorkspaceInput = {
						name: validateWorkspaceName(params.name),
						source: "tool",
						purpose: params.purpose,
						sessionId,
						pid: process.pid,
						ttlMs,
						maxHeld: WORKSPACE_LIMITS.maxHeldPerSession,
					};
					if (guard.enabled) {
						try {
							result = await touchAuthorizedWorkspace(ctx.cwd, input, guard.access);
						} catch (error) {
							if (!(error instanceof WorkspaceClaimRequiredError) || !sandbox.interactive(ctx)) throw error;
							const ok = await ctx.ui.confirm(
								`Claim existing workspace "${input.name}"?`,
								`Allow this session and its children to write files under ${workspacesDir(ctx.cwd)}/${input.name}?`,
							);
							if (!ok) throw new Error(`Workspace claim denied for "${input.name}".`);
							guard.assertCurrent();
							result = await touchAuthorizedWorkspace(ctx.cwd, input, guard.access, true);
						}
					} else {
						result = await touchWorkspace(ctx.cwd, { ...input, activeSessionIds: getSharedState().activeSessionIds });
					}
				} catch (error) {
					if (error instanceof WorkspaceQuotaError) recordQuotaRefusal(error);
					throw error;
				}
				recordTouch(result, "tool");
				const entry = result.entry;
				const cleanup = entry.managedId
					? ` Managed cleanup can run on release or ${entry.ttlMs / 3600_000}h after the owning session closes. It saves local results for recovery and permanently discards eligible ignored node_modules/ and target/ at the Git root, including hand-written files there.`
					: "";
				return {
					content: [
						{
							type: "text",
							text: `Workspace "${entry.name}" ready at ${entry.path}${entry.purpose ? ` (${entry.purpose})` : ""}.${result.ownedByOther ? " Another active session owns it. It does not count toward this session's quota." : ""}${cleanup}`,
						},
					],
					details: { action: "create", workspace: entry },
				};
			}

			if (params.action === "release") {
				if (!params.name) {
					throw new Error('Workspace "name" is required for action "release".');
				}
				const outcome = await releaseAndCollectWorkspace({
					cwd: ctx.cwd,
					name: params.name,
					sessionId,
					owner: sandbox.owner,
					activeSessionIds: getSharedState().activeSessionIds,
				});
				if (!outcome) {
					throw new Error(`Workspace "${params.name}" does not exist.`);
				}
				const { entry, report, removed } = outcome;
				const createdAt = Date.parse(entry.createdAt);
				emitTelemetry({
					event: "release",
					name: entry.name,
					status: report.status,
					removed,
					reasons: report.reasons,
					sizeBytes: report.sizeBytes,
					ageMs: Number.isFinite(createdAt) ? Date.now() - createdAt : 0,
				});
				const { status, reasons, sizeBytes, recoveryId, removalBlocked } = report;
				let action = `Kept workspace "${entry.name}"`;
				if (removed) action = `Released and removed workspace "${entry.name}"`;
				else if (entry.releasedAt && status === "REVIEW") action = `Released workspace "${entry.name}" but kept it`;
				const reason = describeCleanup(report, removed ? "removed" : "kept");
				const retry = status === "REVIEW" && !removalBlocked ? ". Review the files before you release it again." : "";
				const text = `${action} (${entry.path}, ${workspaceSize(report)}). ${status} — ${reason}${retry}`;
				return {
					content: [{ type: "text", text }],
					details: { action: "release", workspace: report.entry, status, reasons, removed, sizeBytes, recoveryId, removalBlocked },
				};
			}

			if (params.action === "pin" || params.action === "unpin") {
				if (!params.name) {
					throw new Error(`Workspace "name" is required for action "${params.action}".`);
				}
				const pinned = params.action === "pin";
				const entry = await setWorkspacePin(ctx.cwd, params.name, pinned, undefined, guard.enabled ? sandbox.owner : undefined);
				if (!entry) {
					throw new Error(`Workspace "${params.name}" does not exist.`);
				}
				return {
					content: [
						{
							type: "text",
							text: `${pinned ? "Pinned" : "Unpinned"} workspace "${entry.name}" (${entry.path}).`,
						},
					],
					details: { action: params.action, workspace: entry },
				};
			}

			// action === "list"
			const reports = await inspectWorkspaces(ctx.cwd);
			return {
				content: [{ type: "text", text: formatWorkspaceList(ctx.cwd, reports, "tool") }],
				details: { action: "list", workspaces: reports.map(listDetails) },
			};
		},
	});

	pi.registerCommand("workspace", {
		description:
			"Manage project workspaces and external path permissions: /workspace [list | gc [--dry-run] [--yes] [--all] | recover [id] | allow <path> | deny <path> | pin <name> | unpin <name>]",
		handler: async (args, ctx) => {
			pi.appendEntry("pi-extensions.command", { command: "workspace", kind: "extension", extension: "workspace" });
			const trimmed = args.trim();
			const tokens = trimmed ? trimmed.split(/\s+/) : [];
			const subcommand = (tokens[0] ?? "list").toLowerCase();
			const rest = tokens.slice(1);

			if (subcommand === "recover") return handleRecoverCommand(rest, ctx);

			if (!trimmed || subcommand === "list") {
				const reports = await inspectWorkspaces(ctx.cwd);
				const policy = await readProjectPolicy(ctx.cwd);
				const guard = current(ctx).guard();
				const lines = [formatWorkspaceList(ctx.cwd, reports, "command")];
				const allowedCombined = await guard.paths();
				if (guard.enabled && policy.allowedPaths.length) lines.push(`Unconfirmed legacy paths: ${policy.allowedPaths.join(", ")}`);
				if (allowedCombined.length > 0) {
					lines.push(`Allowed external paths: ${allowedCombined.join(", ")}`);
				}

				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}

			if (subcommand === "allow") {
				const rawPath = trimmed.slice(tokens[0]!.length).trim();
				if (!rawPath) {
					ctx.ui.notify("Usage: /workspace allow <path>", "warning");
					return;
				}
				const guard = current(ctx).guard();
				const canonical = resolveCanonicalPath(rawPath, ctx.cwd);
				if (guard.enabled) await guard.policy.allow(rawPath, "project");
				else await allowProjectPath(ctx.cwd, canonical, true);
				ctx.ui.notify(`Allowed external path: ${canonical}`, "info");
				return;
			}

			if (subcommand === "deny") {
				const rawPath = trimmed.slice(tokens[0]!.length).trim();
				if (!rawPath) {
					ctx.ui.notify("Usage: /workspace deny <path>", "warning");
					return;
				}
				const sandbox = current(ctx);
				const guard = sandbox.guard();
				const canonical = resolveCanonicalPath(rawPath, ctx.cwd);
				if (guard.enabled) await guard.policy.deny(rawPath);
				else await denyProjectPath(ctx.cwd, rawPath);
				sandbox.revoke(canonical);
				sandbox.revoke(resolve(sandbox.root, expandHomeTokens(rawPath)));
				const paths = await guard.paths();
				const remaining = paths.filter((path) => containsPath(path, canonical));
				ctx.ui.notify(`Denied external path: ${canonical}${remaining.length ? `. Still covered by ${remaining.join(", ")}` : ""}`, "info");
				return;
			}

			if (subcommand === "pin" || subcommand === "unpin") {
				const name = rest[0];
				if (!name) {
					ctx.ui.notify(`Usage: /workspace ${subcommand} <name>`, "warning");
					return;
				}
				const pinned = subcommand === "pin";
				const updated = await setWorkspacePin(ctx.cwd, name, pinned);
				if (!updated) {
					ctx.ui.notify(`Workspace "${name}" not found.`, "warning");
					return;
				}
				ctx.ui.notify(`${pinned ? "Pinned" : "Unpinned"} workspace "${name}".`, "info");
				return;
			}

			if (subcommand === "gc") {
				const dryRun = rest.includes("--dry-run");
				const yes = rest.includes("--yes");
				const allProjects = rest.includes("--all");
				const activeIds = getSharedState().activeSessionIds;

				const started = Date.now();
				const result = await runWorkspaceGc({
					cwd: ctx.cwd,
					allProjects,
					dryRun,
					activeSessionIds: activeIds,
					confirmReview:
						ctx.hasUI && !yes && !dryRun && typeof ctx.ui?.select === "function"
							? async (report) => {
									const choice = await ctx.ui.select(
										`Workspace "${allProjects ? report.entry.path : report.entry.name}" needs review (${workspaceSize(report)}, ${report.reasons.join(", ")}). Action?`,
										["Keep for now", "Pin permanently", "Remove anyway"],
									);
									if (choice === "Remove anyway") return "remove";
									if (choice === "Pin permanently") return "pin";
									return "skip";
								}
							: undefined,
				});

				if (!dryRun) {
					emitTelemetry(sweepTelemetry("manual", result, Date.now() - started));
				}
				const blocked = result.kept.some((report) => report.removalBlocked);
				ctx.ui.notify(formatGc(result, allProjects ? "all" : "project"), blocked ? "warning" : "info");
				return;
			}

			ctx.ui.notify(
				"Usage: /workspace [list | gc [--dry-run] [--yes] [--all] | recover [id] | allow <path> | deny <path> | pin <name> | unpin <name>]",
				"warning",
			);
		},
	});
}
