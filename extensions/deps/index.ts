import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { findExecutable } from "../cli-path.ts";
import {
	BWRAP, BWRAP_MANUAL, bwrapInstallCommand, bwrapInstalled, COMMON, type Dependency, missingDependencies, setupInstructions,
} from "./dependencies.ts";

const ONCE = "One-time setup for this request only; do not repeat on later turns.";
const RESTRICTED = /\b(?:read[- ]?only|no[- ]installs?|without installing|(?:do not|don['’]t|never) install)\b/i;

function isChild(ctx: ExtensionContext): boolean {
	return ctx.sessionManager.getEntries().some((entry) => entry.type === "custom" && entry.customType === "pi-extensions.session-link");
}

async function version(pi: ExtensionAPI, path: string): Promise<string> {
	try {
		const { stdout, stderr, code, killed, truncated } = await pi.exec(path, ["--version"], { timeout: 5000, maxBuffer: 16384 });
		if (truncated) return "error (too much output)";
		if (killed) return "error (timed out or terminated)";
		const output = code === 0 ? stdout.trim() || stderr.trim() : stderr.trim() || stdout.trim();
		const firstLine = output.split(/[\r\n]/, 1)[0];
		if (code !== 0) return `error (exit ${code}) ${firstLine}`.trimEnd();
		return firstLine || "error (no version output)";
	} catch (error) {
		return `error (${error instanceof Error ? error.message : error})`;
	}
}

async function installBwrap(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	const [command, ...args] = bwrapInstallCommand() ?? [];
	if (!command) return ctx.ui.notify(`Cannot install bwrap here without apt. ${BWRAP_MANUAL}`, "warning");
	ctx.ui.notify(`Running ${[command, ...args].join(" ")}`, "info");
	let reason: string;
	try {
		// No timeout: killing apt halfway can leave dpkg broken.
		const { code, stderr } = await pi.exec(command, args);
		if (code === 0 && bwrapInstalled()) {
			return ctx.ui.notify(`Installed ${await version(pi, BWRAP)}. Check the sandbox with /sandbox status.`, "info");
		}
		reason = stderr.trim().split("\n").at(-1) || `exit ${code}`;
	} catch (error) {
		reason = error instanceof Error ? error.message : String(error);
	}
	ctx.ui.notify(`Could not install bwrap (${reason}). ${BWRAP_MANUAL}`, "error");
}

export default function depsExtension(pi: ExtensionAPI): void {
	let pending: Dependency[] = [];
	let ordinary = false;
	pi.on("session_start", (_event, ctx) => {
		pending = isChild(ctx) ? [] : missingDependencies();
	});

	// Only input sees slash commands before Pi expands templates and skills.
	pi.on("input", (event) => {
		if (!pending.length || event.streamingBehavior) return;
		ordinary = event.source !== "extension" && !event.text.trimStart().startsWith("/");
	});
	pi.on("before_agent_start", (event, ctx) => {
		if (!pending.length || event.messageType !== "user" || !ordinary || RESTRICTED.test(event.prompt) || isChild(ctx)) return;
		// Pi may have installed managed tools since session_start.
		const missing = pending.filter((name) => !findExecutable(name));
		pending = [];
		if (!missing.length) return;
		const content = `${ONCE}\n${setupInstructions(missing)}`;
		return { message: { customType: "deps-setup", content, display: false } };
	});

	pi.registerCommand("deps", {
		description: "Check CLI versions or install missing tools with /deps install [jj|rg|fd|bwrap]",
		async handler(args, ctx) {
			if (isChild(ctx)) return ctx.ui.notify("Use /deps in the parent session.", "warning");
			pi.appendEntry("pi-extensions.command", { command: "deps", kind: "extension", extension: "deps" });
			const [action, name, extra] = args.trim().split(/\s+/);
			if (!action || (action === "status" && !name)) {
				const tools = COMMON.map((name) => ({ name, path: findExecutable(name) }));
				if (pending.length) pending = tools.filter(({ name, path }) => !path && pending.includes(name)).map(({ name }) => name);
				const lines = await Promise.all(tools.map(async ({ name, path }) => `${name}: ${path ? await version(pi, path) : "missing"}`));
				const bwrap = bwrapInstalled();
				if (bwrap !== undefined) lines.push(`bwrap: ${bwrap ? await version(pi, BWRAP) : "missing. The command sandbox needs it. Run /deps install bwrap."}`);
				return ctx.ui.notify(lines.join("\n"), "info");
			}
			if (action !== "install" || extra || (name && name !== "bwrap" && !COMMON.some((tool) => tool === name))) {
				return ctx.ui.notify("Usage: /deps [status | install [jj|rg|fd|bwrap]]", "warning");
			}
			const bwrap = !name || name === "bwrap" ? bwrapInstalled() : undefined;
			if (name === "bwrap" && bwrap === undefined) return ctx.ui.notify("Only the Linux command sandbox needs bwrap.", "info");
			if (bwrap === false) await installBwrap(pi, ctx);
			if (name === "bwrap") return bwrap ? ctx.ui.notify(`bwrap already at ${BWRAP}.`, "info") : undefined;
			// A named request supersedes automatic setup, even when that tool is already present.
			pending = [];
			const missing = missingDependencies().filter((tool) => !name || tool === name);
			if (!missing.length) return ctx.ui.notify(`${name ?? "All common CLIs"} already on PATH.`, "info");
			pi.sendUserMessage(setupInstructions(missing), { deliverAs: "followUp" });
		},
	});
}
