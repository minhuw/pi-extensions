import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getCurrentSystemPrompt, InMemoryCredentialStore, type Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import {
	createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
	type AgentSession, type ExtensionAPI, type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import * as cliPath from "../../cli-path.ts";
import * as catalog from "../dependencies.ts";
import depsExtension from "../index.ts";

let root: string;
const sessions: AgentSession[] = [];
const errors: unknown[] = [];
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "pi-deps-"));
	vi.stubEnv("PATH", root);
	vi.stubEnv("PI_CODING_AGENT_DIR", root);
	vi.spyOn(catalog, "bwrapInstalled").mockReturnValue(undefined);
});
afterEach(async () => {
	for (const session of sessions.splice(0)) session.dispose();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	await rm(root, { recursive: true, force: true });
	expect(errors.splice(0)).toEqual([]);
});

const executable = (name: string, dir = root) => join(dir, process.platform === "win32" ? `${name}.exe` : name);
async function add(...tools: catalog.Dependency[]) {
	for (const tool of tools) await writeFile(executable(tool), "", { mode: 0o755 });
}
async function addManaged(tool: catalog.Dependency) {
	const bin = join(root, "bin");
	await mkdir(bin, { recursive: true });
	const path = executable(tool, bin);
	await writeFile(path, "", { mode: 0o755 });
	return path;
}

const success = { stdout: "jj 1.0\r\nextra details\n", stderr: "", code: 0, killed: false, truncated: false };
const automatic = (tools: readonly catalog.Dependency[]) => `One-time setup for this request only; do not repeat on later turns.\n${catalog.setupInstructions(tools)}`;
async function start({ linked = false, templates = false, mode = "rpc" }: { linked?: boolean; templates?: boolean; mode?: "rpc" | "tui" } = {}) {
	const check = vi.spyOn(catalog, "missingDependencies");
	const exec = vi.fn<ExtensionAPI["exec"]>().mockResolvedValue(success);
	const notify = vi.fn();
	const faux = fauxProvider({ api: "deps-test", provider: "deps-test", models: [{ id: "test" }] });
	const requests: Message[][] = [];
	const answer: FauxResponseFactory = ({ messages }) => {
		requests.push(structuredClone(messages));
		return fauxAssistantMessage("ok");
	};
	faux.setResponses(Array(16).fill(answer));
	const paths = templates ? ["review", "verify", "commit"].map((name) => join(root, `${name}.md`)) : [];
	for (const path of paths) await writeFile(path, "Expanded $ARGUMENTS");
	const resourceLoader = new DefaultResourceLoader({
		cwd: root, agentDir: root, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		additionalPromptTemplatePaths: paths,
		extensionFactories: [(pi) => { pi.registerProvider(faux.provider); depsExtension({ ...pi, exec }); }],
	});
	await resourceLoader.reload();
	expect(resourceLoader.getExtensions().errors).toEqual([]);
	const sessionManager = SessionManager.inMemory(root);
	if (linked) sessionManager.appendCustomEntry("pi-extensions.session-link", { kind: "subagent" });
	const { session } = await createAgentSession({
		cwd: root, agentDir: root, resourceLoader, sessionManager, model: faux.getModel(), tools: [],
		modelRuntime: await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false }),
		settingsManager: SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } }),
	});
	sessions.push(session);
	await session.bindExtensions({ mode, uiContext: { notify } as unknown as ExtensionUIContext, onError: (error) => errors.push(error) });
	// pi.sendUserMessage returns before the session finishes preflight. Await the real SDK call it starts.
	const send = vi.spyOn(session, "sendUserMessage");
	const prompt = async (text: string) => {
		send.mockClear();
		await session.prompt(text, mode === "rpc" ? { source: "rpc" } : undefined);
		await Promise.all(send.mock.results.map(({ value }) => value));
	};
	const hidden = () => sessionManager.getEntries().filter((e) => e.type === "custom_message" && e.customType === "deps-setup");
	return { session, prompt, requests, check, exec, notify, hidden };
}

// Pi converts both hidden custom messages and explicit setup requests to user text.
function userText(messages: Message[]) {
	return messages.flatMap(({ role, content }) => {
		if (role !== "user") return [];
		return typeof content === "string" ? content : content.flatMap((part) => part.type === "text" ? part.text : []);
	});
}

const fdLocations = [
	{ location: "PATH", addFd: () => add("fd") },
	{ location: "Pi's bin", addFd: () => addManaged("fd") },
];

it.each(fdLocations)("checks once at startup and leaves a ready session with fd in $location alone", async ({ addFd }) => {
	await add("jj", "rg");
	await addFd();
	const { requests, check, exec, notify, prompt, hidden } = await start();
	const lookup = vi.spyOn(cliPath, "findExecutable");
	expect(check).toHaveBeenCalledTimes(1);
	expect(requests).toEqual([]);
	await rm(executable("jj"));
	await prompt("hello?");
	await prompt("second");
	expect(check).toHaveBeenCalledTimes(1);
	expect(lookup).not.toHaveBeenCalled();
	expect(exec).not.toHaveBeenCalled();
	expect(notify).not.toHaveBeenCalled();
	expect(hidden()).toEqual([]);
	expect(requests.map(userText)).toEqual([["hello?"], ["hello?", "second"]]);
});

it.each(fdLocations)("skips setup when fd appears in $location between startup and the first prompt", async ({ addFd }) => {
	await add("jj", "rg");
	const { requests, prompt, exec, notify, hidden } = await start();
	const lookup = vi.spyOn(cliPath, "findExecutable");
	await addFd();
	await prompt("hello?");
	await prompt("next task");
	expect(lookup.mock.calls).toEqual([["fd"]]);
	expect(hidden()).toEqual([]);
	expect(requests.map(userText)).toEqual([["hello?"], ["hello?", "next task"]]);
	expect(exec).not.toHaveBeenCalled();
	expect(notify).not.toHaveBeenCalled();
});

it("rechecks only initially missing tools and requests only those still missing", async () => {
	await add("jj");
	const { requests, prompt, exec, hidden } = await start();
	const lookup = vi.spyOn(cliPath, "findExecutable");
	await add("rg");
	await prompt("fix this");
	await prompt("keep going");
	expect(lookup.mock.calls).toEqual([["rg"], ["fd"]]);
	const setup = automatic(["fd"]);
	expect(hidden()).toMatchObject([{ display: false, content: setup }]);
	expect(userText(requests[0])).toEqual(["fix this", setup]);
	expect(exec).not.toHaveBeenCalled();
});

it("uses Pi's managed fd for status and treats /deps install fd as satisfied", async () => {
	const fd = await addManaged("fd");
	const { requests, prompt, exec, notify, hidden } = await start();
	exec.mockResolvedValueOnce({ ...success, stdout: "fd 10.0" });
	await prompt("/deps status");
	expect(exec.mock.calls).toEqual([[fd, ["--version"], expect.any(Object)]]);
	expect(notify).toHaveBeenLastCalledWith("jj: missing\nrg: missing\nfd: fd 10.0", "info");
	await prompt("/deps install fd");
	expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("fd already on PATH"), "info");
	expect(requests).toEqual([]);
	await prompt("next task");
	expect(requests.map(userText)).toEqual([["next task"]]);
	expect(hidden()).toEqual([]);
	expect(exec).toHaveBeenCalledTimes(1);
});

it.each(["tui", "rpc"] as const)("handles explicit installs before the first ordinary %s task with a fresh PATH check", async (mode) => {
	await add(...catalog.COMMON);
	const { requests, prompt, notify, exec, hidden } = await start({ mode });
	await prompt("/deps install");
	expect(requests).toEqual([]);
	expect(notify).toHaveBeenCalledWith(expect.stringContaining("already on PATH"), "info");
	await rm(executable("rg"));
	await prompt("/deps install");
	expect(requests.map(userText)).toEqual([[catalog.setupInstructions(["rg"])]]);
	expect(hidden()).toEqual([]);
	expect(exec).not.toHaveBeenCalled();
});

it.each(["tui", "rpc"] as const)("attaches one request-scoped instruction for missing tools and preserves the %s prefix", async (mode) => {
	await add("rg");
	const { requests, check, exec, notify, prompt, hidden } = await start({ mode });
	expect(check).toHaveBeenCalledTimes(1);
	expect(requests).toEqual([]);
	await prompt("fix this");
	await prompt("keep going");
	const setup = automatic(["jj", "fd"]);
	expect(hidden()).toMatchObject([{ display: false, content: setup }]);
	expect(requests.map(userText)).toEqual([["fix this", setup], ["fix this", setup, "keep going"]]);
	expect(requests[1].slice(0, requests[0].length)).toEqual(requests[0]);
	expect(getCurrentSystemPrompt(requests[0])).not.toContain(setup);
	expect(getCurrentSystemPrompt(requests[1])).toEqual(getCurrentSystemPrompt(requests[0]));
	expect(check).toHaveBeenCalledTimes(1);
	expect(exec).not.toHaveBeenCalled();
	expect(notify).not.toHaveBeenCalled();
});

it("defers setup across custom and extension triggers, expanded slash prompts and restricted tasks", async () => {
	const { requests, session, prompt, hidden } = await start({ templates: true });
	await session.sendCustomMessage({ customType: "event", content: "nudge", display: false }, { triggerTurn: true });
	await session.sendUserMessage("extension prompt");
	for (const command of ["review", "verify", "commit"]) {
		await prompt(`/${command} these files`);
		expect(userText(requests.at(-1)!).at(-1)).toBe("Expanded these files");
	}
	for (const text of ["Read-only inspection", "No installs", "Don't install anything", "Do not install packages", "Work without installing anything"]) await prompt(text);
	expect(hidden()).toEqual([]);
	await prompt("implement this");
	expect(userText(requests.at(-1)!).slice(-2)).toEqual(["implement this", automatic(catalog.COMMON)]);
});

it("skips linked RPC sessions, including commands", async () => {
	const { requests, prompt, check, exec, notify } = await start({ linked: true });
	await prompt("delegated task");
	await prompt("/deps");
	await prompt("/deps install");
	expect(check).not.toHaveBeenCalled();
	expect(exec).not.toHaveBeenCalled();
	expect(notify).toHaveBeenCalledWith(expect.stringContaining("parent session"), "warning");
	expect(requests.map(userText)).toEqual([["delegated task"]]);
});

it("refreshes versions on demand, reports missing tools and errors, and records command usage", async () => {
	const { requests, session, prompt, exec, notify } = await start();
	await add("jj", "rg");
	exec.mockResolvedValueOnce(success).mockResolvedValueOnce({ ...success, stdout: "", stderr: "ripgrep 2\nextra" });
	await prompt("/deps");
	expect(exec.mock.calls).toEqual(["jj", "rg"].map((name) => [executable(name), ["--version"], expect.objectContaining({ timeout: expect.any(Number) })]));
	expect(notify).toHaveBeenLastCalledWith("jj: jj 1.0\nrg: ripgrep 2\nfd: missing", "info");
	await add("fd");
	exec.mockResolvedValueOnce({ ...success, code: 1, stderr: "broken\nextra" })
		.mockResolvedValueOnce({ ...success, killed: true }).mockRejectedValueOnce(new Error("spawn failed"));
	await prompt("/deps status");
	expect(notify).toHaveBeenLastCalledWith(expect.stringMatching(/jj: .*broken\nrg: .*timed out.*\nfd: .*spawn failed/), "info");
	const usage = session.sessionManager.getEntries().filter((e) => e.type === "custom" && e.customType === "pi-extensions.command");
	expect(usage).toMatchObject(Array(2).fill({ data: { command: "deps", kind: "extension", extension: "deps" } }));
	expect(requests).toEqual([]);
	await prompt("work");
	expect(requests.map(userText)).toEqual([["work"]]);
});

it("reports bwrap on Linux and installs it itself, without involving the agent", async () => {
	await add(...catalog.COMMON);
	const { requests, prompt, exec, notify, hidden } = await start();
	const bwrap = vi.mocked(catalog.bwrapInstalled);
	await prompt("/deps install bwrap");
	expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Only the Linux"), "info");

	bwrap.mockReturnValue(false);
	await prompt("/deps");
	expect(notify).toHaveBeenLastCalledWith(expect.stringMatching(/\nbwrap: missing\. .*\/deps install bwrap/), "info");
	expect(exec).toHaveBeenCalledTimes(3);

	const command = vi.spyOn(catalog, "bwrapInstallCommand").mockReturnValue(undefined);
	await prompt("/deps install bwrap");
	expect(notify).toHaveBeenLastCalledWith(expect.stringMatching(/without apt.*sudo apt install bubblewrap/), "warning");
	expect(exec).toHaveBeenCalledTimes(3);

	command.mockReturnValue(["/usr/bin/sudo", "-n", "install-bwrap"]);
	exec.mockResolvedValueOnce({ ...success, code: 1, stderr: "sudo: a password is required\n" });
	await prompt("/deps install bwrap");
	expect(exec).toHaveBeenLastCalledWith("/usr/bin/sudo", ["-n", "install-bwrap"], undefined);
	expect(notify).toHaveBeenLastCalledWith(expect.stringMatching(/password is required.*sudo apt install bubblewrap.*\/deps install bwrap again/), "error");

	exec.mockResolvedValueOnce(success);
	await prompt("/deps install bwrap");
	expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("did not create /usr/bin/bwrap"), "error");

	exec.mockImplementation(async (file) => {
		bwrap.mockReturnValue(true);
		return { ...success, stdout: file === "/usr/bin/bwrap" ? "bubblewrap 0.6.1\n" : "" };
	});
	await prompt("/deps install");
	expect(notify).toHaveBeenCalledWith(expect.stringMatching(/^bubblewrap 0\.6\.1 works\./), "info");
	await prompt("/deps");
	expect(notify).toHaveBeenLastCalledWith(expect.stringMatching(/\nbwrap: bubblewrap 0\.6\.1$/), "info");
	exec.mockClear();
	await prompt("/deps install bwrap");
	expect(exec.mock.calls.map(([file, args]) => [file, ...args])).toEqual([catalog.BWRAP_PROBE, ["/usr/bin/bwrap", "--version"]]);

	await prompt("work");
	expect(requests.map(userText)).toEqual([["work"]]);
	expect(hidden()).toEqual([]);
});

it.skipIf(process.platform === "win32")("loads only Ubuntu's bwrap profile when AppArmor blocks user namespaces", async () => {
	await add(...catalog.COMMON);
	const { prompt, exec, notify } = await start();
	vi.mocked(catalog.bwrapInstalled).mockReturnValue(true);
	vi.spyOn(catalog, "asRoot").mockImplementation((command) => ["sudo", ...command]);
	const restricted = vi.spyOn(catalog, "usernsRestricted").mockReturnValue(false);
	const installed = vi.spyOn(catalog, "bwrapProfileInstalled").mockReturnValue(false);

	const denied = { ...success, code: 1, stderr: "bwrap: setting up uid map: Permission denied\n" };
	const dirs = new Set<string>();
	let loaded = false;
	let packaged = false;
	let sudo: typeof success = { ...success, code: 1, stderr: "sudo: no terminal\n" };
	exec.mockImplementation(async (file, args, options) => {
		if (file === "/bin/sh") {
			dirs.add(options!.cwd!);
			const profile = join(options!.cwd!, catalog.BWRAP_PROFILE_SOURCE);
			if (packaged) {
				await mkdir(dirname(profile), { recursive: true });
				await writeFile(profile, "profile bwrap");
			}
		}
		if (file === "sudo") {
			loaded ||= sudo.code === 0 && args[0] === "/usr/sbin/apparmor_parser";
			return sudo;
		}
		if (file !== catalog.BWRAP) return success;
		return args[0] === "--version" ? { ...success, stdout: "bubblewrap 0.9.0\n" } : loaded ? success : denied;
	});
	const rootCommands = () => exec.mock.calls.filter(([file]) => file === "sudo").map(([, args]) => args);

	try {
		await prompt("/deps");
		expect(notify).toHaveBeenLastCalledWith(expect.stringMatching(/\nbwrap: bubblewrap 0\.9\.0, but .*uid map: Permission denied.*\/deps install bwrap/), "info");

		// Some other cause: leave AppArmor alone.
		await prompt("/deps install bwrap");
		expect(notify).toHaveBeenLastCalledWith(expect.stringMatching(/cannot create a sandbox .*uid map/), "error");
		expect(dirs.size).toBe(0);

		restricted.mockReturnValue(true);
		await prompt("/deps install bwrap");
		expect(notify).toHaveBeenLastCalledWith(expect.stringMatching(/does not contain it.*sudo apt update/), "error");
		expect([...dirs].filter((dir) => existsSync(dir))).toEqual([]);
		expect(rootCommands()).toEqual([]);

		// Without passwordless sudo, the printed commands must still find the downloaded profile.
		packaged = true;
		await prompt("/deps install bwrap");
		const kept = [...dirs].at(-1)!;
		const profile = join(kept, catalog.BWRAP_PROFILE_SOURCE);
		const steps = [["/usr/bin/install", "-m", "644", profile, catalog.BWRAP_PROFILE], ["/usr/sbin/apparmor_parser", "-r", catalog.BWRAP_PROFILE]];
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining(`\nsudo ${steps[0].join(" ")} && sudo ${steps[1].join(" ")}`), "error");
		expect(existsSync(profile)).toBe(true);
		expect(rootCommands()).toEqual([steps[0]]);

		exec.mockClear();
		sudo = success;
		await prompt("/deps install bwrap");
		expect(notify).toHaveBeenLastCalledWith(expect.stringMatching(/^bubblewrap 0\.9\.0 works\./), "info");
		expect(rootCommands().map(([command]) => command)).toEqual(["/usr/bin/install", "/usr/sbin/apparmor_parser"]);
		expect([...dirs].filter((dir) => existsSync(dir))).toEqual([kept]);

		// An existing profile is only reloaded.
		loaded = false;
		installed.mockReturnValue(true);
		exec.mockClear();
		await prompt("/deps install bwrap");
		expect(rootCommands()).toEqual([steps[1]]);
		expect(notify).toHaveBeenLastCalledWith(expect.stringMatching(/works\./), "info");
	} finally {
		for (const dir of dirs) await rm(dir, { recursive: true, force: true });
	}
});

it("refreshes status without widening pending setup or rearming it after use", async () => {
	await add("jj");
	const { requests, prompt, hidden, notify } = await start();
	await rm(executable("jj"));
	await add("rg");
	await prompt("/deps status");
	expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("jj: missing"), "info");
	expect(requests).toEqual([]);
	const lookup = vi.spyOn(cliPath, "findExecutable");
	await prompt("first");
	expect(lookup.mock.calls).toEqual([["fd"]]);
	expect(userText(requests[0])).toEqual(["first", automatic(["fd"])]);
	await prompt("/deps");
	await prompt("second");
	expect(hidden()).toHaveLength(1);
	expect(requests).toHaveLength(2);
});

it("rejects unknown names, extra arguments and arbitrary install text", async () => {
	const { prompt, requests, notify, exec, check } = await start();
	for (const args of ["status jj", "other", "install rg fd", "install git", "install jj;echo", "install jj extra"]) {
		await prompt(`/deps ${args}`);
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Usage: /deps"), "warning");
	}
	expect(requests).toEqual([]);
	expect(exec).not.toHaveBeenCalled();
	expect(check).toHaveBeenCalledTimes(1);
});

it.each(catalog.COMMON)("keeps /deps install %s scoped to the requested tool and suppresses pending setup", async (name) => {
	const { prompt, requests, hidden, exec } = await start();
	await prompt(`/deps install ${name}`);
	await prompt("next task");
	const setup = catalog.setupInstructions([name]);
	expect(requests.map(userText)).toEqual([[setup], [setup, "next task"]]);
	expect(hidden()).toEqual([]);
	expect(exec).not.toHaveBeenCalled();
});

it("refreshes explicit retries after automatic setup and status without duplicating hidden instructions", async () => {
	const { prompt, requests, hidden, notify } = await start();
	await prompt("work");
	await prompt("/deps status");
	await add("jj");
	await prompt("/deps install");
	const first = ["work", automatic(catalog.COMMON)];
	expect(requests.map(userText)).toEqual([first, [...first, catalog.setupInstructions(["rg", "fd"])]]);
	await add("rg", "fd");
	await prompt("/deps install");
	expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("already on PATH"), "info");
	expect(requests).toHaveLength(2);
	expect(hidden()).toHaveLength(1);
});

it("does not widen an already satisfied named request to other missing tools", async () => {
	const { requests, prompt, notify } = await start();
	await add("jj");
	await prompt("/deps install jj");
	expect(notify).toHaveBeenCalledWith(expect.stringContaining("jj already on PATH"), "info");
	await prompt("next task");
	expect(requests.map(userText)).toEqual([["next task"]]);
});
