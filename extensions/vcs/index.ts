import { existsSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { buildSessionContext, type CustomEntry, type ExtensionAPI, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { findExecutable } from "../cli-path.ts";
import { JJ_PRINCIPLES } from "./principles.ts";

const OFF = "VCS mode: off. Ignore earlier vcs instructions unless a later vcs message enables them again.";
type Switch = { root: string | null };

function readSwitch(branch: SessionEntry[]) {
	return branch.findLast((entry): entry is CustomEntry<Switch> => entry.type === "custom" && entry.customType === "vcs")?.data;
}

function hasJjMarker(cwd: string): boolean {
	for (let dir = cwd; ; dir = dirname(dir)) {
		if (statSync(join(dir, ".jj"), { throwIfNoEntry: false })?.isDirectory()) return true;
		if (existsSync(join(dir, ".git")) || dirname(dir) === dir) return false;
	}
}

export default function vcsExtension(pi: ExtensionAPI): void {
	// A session link identifies delegated workers even in RPC. Unlinked print and JSON sessions can be top-level.
	let linked: boolean | undefined;
	const isChild = (ctx: ExtensionContext) => linked ??= ctx.sessionManager.getEntries().some(
		(entry) => entry.type === "custom" && entry.customType === "pi-extensions.session-link",
	);
	const detected = new Map<string, Promise<string | null> | "missing">();
	const explicitRoots = new Map<string, string>();

	// Only an unavailable executable (undefined) warrants another automatic lookup.
	async function probe(ctx: ExtensionContext, mode: "auto" | "explicit", jj?: string): Promise<string | null | undefined> {
		const level = mode === "explicit" ? "error" : "warning";
		try {
			if (!hasJjMarker(ctx.cwd)) {
				if (mode === "auto") return null;
				throw new Error("No jj workspace found here. Discovery stops at a Git worktree without a .jj directory.");
			}
			// pi.exec inherits the process PATH, which can omit Pi's bin directory.
			jj ??= findExecutable("jj");
			if (!jj) {
				const retry = mode === "auto" ? "VCS will retry once when jj is available." : "Run /vcs jj when jj is available.";
				ctx.ui.notify(`jj is missing from PATH. ${retry}`, level);
				return undefined;
			}
			const { stdout, stderr, code, killed } = await pi.exec(jj, ["root", "--ignore-working-copy"], { cwd: ctx.cwd, timeout: 5000 });
			if (killed) throw new Error("jj root timed out or was terminated");
			if (code !== 0) throw new Error(stderr.trim() || `jj root exited with code ${code}`);
			const root = stdout.replace(/\r?\n$/, "");
			if (!isAbsolute(root)) throw new Error("jj root did not return an absolute workspace path");
			return root;
		} catch (error) {
			ctx.ui.notify(`Cannot enable jj mode. ${error instanceof Error ? error.message : error}`, level);
			return null;
		}
	}

	function effectiveRoot(ctx: ExtensionContext, branch: SessionEntry[]) {
		const state = readSwitch(branch);
		if (state?.root === null) return null;
		// Only reuse a switch validated here. A resumed session may now be in a different workspace.
		if (state && explicitRoots.get(ctx.cwd) === state.root) return state.root;
		const cached = detected.get(ctx.cwd);
		let jj: string | undefined;
		if (cached === "missing") {
			jj = findExecutable("jj");
			if (!jj) return null;
		} else if (cached) return cached;
		const result = probe(ctx, "auto", jj).then((root) => {
			if (root === undefined) detected.set(ctx.cwd, "missing");
			return root ?? null;
		});
		detected.set(ctx.cwd, result);
		return result;
	}

	pi.registerCommand("vcs", {
		description: "Set or show this session's VCS mode with /vcs [jj | off | status]",
		handler: async (args, ctx) => {
			if (isChild(ctx)) return ctx.ui.notify("Use /vcs in the parent session.", "warning");
			pi.appendEntry("pi-extensions.command", { command: "vcs", kind: "extension", extension: "vcs" });
			const arg = args.trim();
			const branch = ctx.sessionManager.getBranch();
			let root: string | null;
			if (arg === "jj" || arg === "off") {
				root = null;
				if (arg === "jj") {
					root = (await probe(ctx, "explicit")) ?? null;
					if (!root) return;
					explicitRoots.set(ctx.cwd, root);
				}
				if (readSwitch(branch)?.root !== root) pi.appendEntry<Switch>("vcs", { root });
			} else if (!arg || arg === "status") {
				root = await effectiveRoot(ctx, branch);
			} else {
				return ctx.ui.notify("Usage: /vcs [jj | off | status]", "warning");
			}
			ctx.ui.notify(root ? `VCS mode: jj (${root})` : "VCS mode: off", "info");
		},
	});

	pi.on("before_agent_start", async (_event, ctx) => {
		if (isChild(ctx)) return;
		const branch = ctx.sessionManager.getBranch();
		const root = await effectiveRoot(ctx, branch);
		if (!root && !branch.some((e) => e.type === "custom_message" && e.customType === "vcs")) return;
		// The switch survives compaction, but its hidden message may have left the model's context.
		const { messages } = ctx.sessionManager.buildSessionProjection?.() ?? buildSessionContext(branch);
		const last = messages.findLast((m) => m.role === "custom" && m.customType === "vcs");
		const seen = last?.role === "custom" ? last.content : OFF;
		const content = root
			? `VCS mode: jj\nApply these instructions only to the jj workspace rooted at ${JSON.stringify(root)}. A later vcs message supersedes this one.\n${JJ_PRINCIPLES}`
			: OFF;
		if (seen !== content) return { message: { customType: "vcs", content, display: false } };
	});
}
