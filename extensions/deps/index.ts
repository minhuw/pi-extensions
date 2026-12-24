import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ExecOptions, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { findExecutable } from "../cli-path.ts";
import {
	asRoot, BWRAP, BWRAP_MANUAL, BWRAP_PROBE, BWRAP_PROFILE, BWRAP_PROFILE_FETCH, BWRAP_PROFILE_SOURCE, bwrapInstallCommand, bwrapInstalled,
	bwrapProfileInstalled, COMMON, type Dependency, missingDependencies, setupInstructions, usernsRestricted,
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

/** Why the command failed, or undefined if it succeeded. */
async function failure(pi: ExtensionAPI, [file, ...args]: string[], options?: ExecOptions): Promise<string | undefined> {
	try {
		const { code, killed, stderr } = await pi.exec(file, args, options);
		if (code === 0 && !killed) return undefined;
		return stderr.trim().split("\n").at(-1) || (killed ? "timed out or terminated" : `exit ${code}`);
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

function bwrapBlocked(pi: ExtensionAPI): Promise<string | undefined> {
	return failure(pi, BWRAP_PROBE, { timeout: 5000 });
}

/** Installs bwrap if it is missing, then makes sure the host lets it create a sandbox. */
async function setUpBwrap(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	if (!bwrapInstalled()) {
		const install = bwrapInstallCommand();
		if (!install) return ctx.ui.notify(`Cannot install bwrap here without apt. ${BWRAP_MANUAL}`, "warning");
		ctx.ui.notify(`Running ${install.join(" ")}`, "info");
		// No timeout: killing apt halfway can leave dpkg broken.
		const reason = await failure(pi, install) ?? (bwrapInstalled() ? undefined : `apt did not create ${BWRAP}`);
		if (reason) return ctx.ui.notify(`Could not install bwrap (${reason}). ${BWRAP_MANUAL}`, "error");
	}
	let blocked = await bwrapBlocked(pi);
	if (blocked && usernsRestricted()) {
		if (!await loadBwrapProfile(pi, ctx)) return;
		blocked = await bwrapBlocked(pi);
	}
	if (blocked) {
		return ctx.ui.notify(`bwrap is installed but cannot create a sandbox (${blocked}). Check that this host allows unprivileged user and PID namespaces.`, "error");
	}
	ctx.ui.notify(`${await version(pi, BWRAP)} works. Check the sandbox with /sandbox status.`, "info");
}

async function loadBwrapProfile(pi: ExtensionAPI, ctx: ExtensionContext): Promise<boolean> {
	const commands = [["/usr/sbin/apparmor_parser", "-r", BWRAP_PROFILE]];
	let dir: string | undefined;
	// Keep a profile that is already there: it may have local changes.
	if (!bwrapProfileInstalled()) {
		// Only this user can write here, which matters because root installs a file from it.
		dir = mkdtempSync("/tmp/pi-apparmor-");
		const profile = join(dir, BWRAP_PROFILE_SOURCE);
		const reason = await failure(pi, BWRAP_PROFILE_FETCH, { cwd: dir }) ?? (existsSync(profile) ? undefined : "apparmor-profiles does not contain it");
		if (reason) {
			rmSync(dir, { recursive: true, force: true });
			ctx.ui.notify(`AppArmor blocks bwrap, and its profile could not be downloaded (${reason}). Run "sudo apt update" in your own terminal, then /deps install bwrap again.`, "error");
			return false;
		}
		commands.unshift(["/usr/bin/install", "-m", "644", profile, BWRAP_PROFILE]);
	}
	for (const command of commands.map(asRoot)) {
		ctx.ui.notify(`Running ${command.join(" ")}`, "info");
		const reason = await failure(pi, command);
		if (!reason) continue;
		// The commands below still need the downloaded profile.
		const manual = commands.map((args) => `sudo ${args.join(" ")}`).join(" && ");
		ctx.ui.notify(`AppArmor blocks bwrap, and its profile could not be loaded (${reason}). Run this in your own terminal:\n${manual}`, "error");
		return false;
	}
	if (dir) rmSync(dir, { recursive: true, force: true });
	return true;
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
				if (bwrap === false) lines.push("bwrap: missing. The command sandbox needs it. Run /deps install bwrap.");
				if (bwrap) {
					const blocked = await bwrapBlocked(pi);
					lines.push(`bwrap: ${await version(pi, BWRAP)}${blocked ? `, but it cannot create a sandbox (${blocked}). Run /deps install bwrap.` : ""}`);
				}
				return ctx.ui.notify(lines.join("\n"), "info");
			}
			if (action !== "install" || extra || (name && name !== "bwrap" && !COMMON.some((tool) => tool === name))) {
				return ctx.ui.notify("Usage: /deps [status | install [jj|rg|fd|bwrap]]", "warning");
			}
			if (!name || name === "bwrap") {
				if (bwrapInstalled() !== undefined) await setUpBwrap(pi, ctx);
				else if (name) ctx.ui.notify("Only the Linux command sandbox needs bwrap.", "info");
				if (name) return;
			}
			// A named request supersedes automatic setup, even when that tool is already present.
			pending = [];
			const missing = missingDependencies().filter((tool) => !name || tool === name);
			if (!missing.length) return ctx.ui.notify(`${name ?? "All common CLIs"} already on PATH.`, "info");
			pi.sendUserMessage(setupInstructions(missing), { deliverAs: "followUp" });
		},
	});
}
