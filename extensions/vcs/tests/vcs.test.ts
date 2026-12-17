import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getCurrentSystemPrompt, InMemoryCredentialStore, type Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import {
	createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
	type AgentSession, type ExtensionAPI, type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import vcsExtension from "../index.ts";
import { JJ_PRINCIPLES } from "../principles.ts";

let root: string;
let pathBin: string;
let agentDir: string;
const sessions: AgentSession[] = [];
const errors: unknown[] = [];
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "pi-vcs-"));
	await mkdir(join(root, ".git"));
	pathBin = join(root, "path-bin");
	agentDir = join(root, "agent");
	vi.stubEnv("PATH", pathBin);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
});
afterEach(async () => {
	for (const session of sessions.splice(0)) session.dispose();
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
	expect(errors.splice(0)).toEqual([]);
});

async function start({ file, cwd = root, mode = "rpc" }: { file?: string; cwd?: string; mode?: "rpc" | "print" | "json" } = {}) {
	const success = { stdout: `${root}\n`, stderr: "", code: 0, killed: false, truncated: false };
	const exec = vi.fn<ExtensionAPI["exec"]>().mockResolvedValue(success);
	const notify = vi.fn();
	const faux = fauxProvider({ api: "vcs-test", provider: "vcs-test", models: [{ id: "test" }] });
	const requests: Message[][] = [];
	const answer: FauxResponseFactory = ({ messages }) => {
		requests.push(structuredClone(messages));
		return fauxAssistantMessage("ok");
	};
	faux.setResponses(Array(16).fill(answer));
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		extensionFactories: [(pi) => { pi.registerProvider(faux.provider); vcsExtension({ ...pi, exec }); }],
	});
	await resourceLoader.reload();
	expect(resourceLoader.getExtensions().errors).toEqual([]);
	const { session } = await createAgentSession({
		cwd, agentDir, resourceLoader, model: faux.getModel(), tools: [],
		modelRuntime: await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false }),
		sessionManager: file ? SessionManager.open(file, cwd, cwd) : SessionManager.create(cwd, cwd),
		settingsManager: SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 1 } }),
	});
	sessions.push(session);
	await session.bindExtensions({ mode, uiContext: { notify } as unknown as ExtensionUIContext, onError: (error) => errors.push(error) });
	const prompt = (text: string) => session.prompt(text);
	return { session, exec, success, notify, requests, prompt };
}

async function installJj(bin = pathBin) {
	await mkdir(bin, { recursive: true });
	const jj = join(bin, process.platform === "win32" ? "jj.exe" : "jj");
	await writeFile(jj, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	return jj;
}

// Custom messages reach the provider as user text.
function switches(messages: Message[]) {
	return messages.flatMap(({ role, content }) => {
		if (role !== "user") return [];
		const text = typeof content === "string" ? content : content.map((part) => part.type === "text" ? part.text : "").join("");
		return text.startsWith("VCS mode:") ? [text] : [];
	});
}

it("leaves plain Git alone, caches a negative result and rejects invalid arguments", async () => {
	await installJj();
	const { prompt, notify, exec, requests } = await start();
	await prompt("plain Git");
	await mkdir(join(root, ".jj"));
	for (const command of ["/vcs", "/vcs status"]) {
		await prompt(command);
		expect(notify).toHaveBeenLastCalledWith("VCS mode: off", "info");
	}
	await prompt("/vcs jj extra");
	expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Usage: /vcs"), "warning");
	await prompt("hello");
	expect(exec).not.toHaveBeenCalled();
	expect(requests).toHaveLength(2);
	expect(JSON.stringify(requests)).not.toContain("VCS mode:");
});

it.each(["rpc", "print", "json"] as const)("detects a colocated ancestor once in top-level %s mode", async (mode) => {
	await mkdir(join(root, ".jj"));
	const jj = await installJj();
	const cwd = join(root, "pkg", "src");
	await mkdir(cwd, { recursive: true });
	const { prompt, notify, exec, requests } = await start({ cwd, mode });
	await prompt("hello");
	await prompt("/vcs status");
	expect(notify).toHaveBeenLastCalledWith(`VCS mode: jj (${root})`, "info");
	await prompt("again");
	expect(exec).toHaveBeenCalledExactlyOnceWith(jj, ["root", "--ignore-working-copy"], { cwd, timeout: expect.any(Number) });
	const [on] = switches(requests[0]);
	expect(on).toContain(JSON.stringify(root));
	expect(requests.map(switches)).toEqual([[on], [on]]);
});

it("prefers Pi's bin over a competing jj on PATH for automatic and explicit validation", async () => {
	await mkdir(join(root, ".jj"));
	await installJj();
	const jj = await installJj(join(agentDir, "bin"));
	const { prompt, exec, notify } = await start();
	await prompt("hello");
	await prompt("/vcs off");
	await prompt("/vcs jj");
	expect(notify).toHaveBeenLastCalledWith(`VCS mode: jj (${root})`, "info");
	const probe = [jj, ["root", "--ignore-working-copy"], { cwd: root, timeout: expect.any(Number) }];
	expect(exec.mock.calls).toEqual([probe, probe]);
});

it.each(["repository", "linked worktree"])("stops automatic detection and /vcs jj at a nested Git %s", async (kind) => {
	await mkdir(join(root, ".jj"));
	await installJj();
	const nested = join(root, "nested");
	const cwd = join(nested, "src");
	await mkdir(cwd, { recursive: true });
	if (kind === "repository") await mkdir(join(nested, ".git"));
	else {
		await writeFile(join(nested, ".git"), "gitdir: elsewhere");
		await writeFile(join(nested, ".jj"), "file");
	}
	const { prompt, requests, exec, notify, session } = await start({ cwd });
	await prompt("nested Git");
	await prompt("/vcs jj");
	expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("No jj workspace"), "error");
	await prompt("/vcs status");
	expect(notify).toHaveBeenLastCalledWith("VCS mode: off", "info");
	await prompt("still nested");
	expect(exec).not.toHaveBeenCalled();
	expect(session.sessionManager.getBranch().some((e) => e.type === "custom" && e.customType === "vcs")).toBe(false);
	expect(requests.map(switches)).toEqual([[], []]);
});

it("excludes linked sessions regardless of UI mode", async () => {
	await mkdir(join(root, ".jj"));
	await installJj();
	const { session, prompt, requests, exec } = await start();
	session.sessionManager.appendCustomEntry("pi-extensions.session-link", { kind: "subagent" });
	await prompt("delegated work");
	expect(exec).not.toHaveBeenCalled();
	expect(switches(requests[0])).toEqual([]);
});

it.each(["workspace", "executable"])("keeps /vcs jj branch-local when the jj %s was initially missing", async (missing) => {
	const { prompt, exec, notify, requests, session } = await start();
	if (missing === "executable") await mkdir(join(root, ".jj"));
	else await installJj();
	await prompt("first");
	await prompt("second");
	const before = session.sessionManager.getLeafId()!;
	if (missing === "executable") {
		expect(notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("jj is missing from PATH"), "warning");
		await installJj();
	} else await mkdir(join(root, ".jj"));
	expect(exec).not.toHaveBeenCalled();
	await prompt("/vcs jj");
	await prompt("after retry");
	const enabled = session.sessionManager.getLeafId()!;
	const [on] = switches(requests[2]);
	expect(on).toContain("VCS mode: jj");
	await session.navigateTree(before);
	await prompt("/vcs status");
	expect(notify).toHaveBeenLastCalledWith(missing === "executable" ? `VCS mode: jj (${root})` : "VCS mode: off", "info");
	await prompt("before retry");
	await session.navigateTree(enabled);
	await prompt("back on the enabled branch");
	expect(requests.map(switches)).toEqual([[], [], [on], missing === "executable" ? [on] : [], [on]]);
	expect(exec).toHaveBeenCalledTimes(missing === "executable" ? 2 : 1);
});

it.each([
	["prompt", "PATH"],
	["/vcs status", "PATH"],
	["prompt", "Pi bin"],
	["/vcs status", "Pi bin"],
])("retries automatic detection on the next %s once jj appears in %s", async (trigger, location) => {
	await mkdir(join(root, ".jj"));
	const { prompt, exec, notify, requests } = await start();
	await prompt("missing");
	await prompt("still missing");
	await prompt("/vcs status");
	expect(exec).not.toHaveBeenCalled();
	expect(notify.mock.calls).toEqual([
		["jj is missing from PATH. VCS will retry once when jj is available.", "warning"],
		["VCS mode: off", "info"],
	]);
	const jj = await installJj(location === "PATH" ? pathBin : join(agentDir, "bin"));
	if (trigger === "/vcs status") {
		await prompt("/vcs status");
		expect(notify).toHaveBeenLastCalledWith(`VCS mode: jj (${root})`, "info");
	}
	await prompt("installed");
	await prompt("again");
	expect(exec).toHaveBeenCalledExactlyOnceWith(jj, ["root", "--ignore-working-copy"], { cwd: root, timeout: expect.any(Number) });
	const [on] = switches(requests[2]);
	expect(on).toContain(JJ_PRINCIPLES);
	expect(requests.map(switches)).toEqual([[], [], [on], [on]]);
});

it("respects /vcs off when jj appears after an automatic probe", async () => {
	await mkdir(join(root, ".jj"));
	const { prompt, exec, notify, requests, session } = await start();
	await prompt("missing");
	const before = session.sessionManager.getLeafId()!;
	await prompt("/vcs off");
	await installJj();
	await prompt("/vcs status");
	expect(notify).toHaveBeenLastCalledWith("VCS mode: off", "info");
	await prompt("installed");
	expect(exec).not.toHaveBeenCalled();
	expect(requests.map(switches)).toEqual([[], []]);
	await session.navigateTree(before);
	await prompt("automatic branch");
	expect(exec).toHaveBeenCalledTimes(1);
	expect(switches(requests[2])[0]).toContain(JJ_PRINCIPLES);
});

it("reports a missing jj without promising a retry after /vcs off", async () => {
	await mkdir(join(root, ".jj"));
	const { prompt, exec, notify } = await start();
	await prompt("/vcs off");
	await prompt("/vcs jj");
	expect(notify).toHaveBeenLastCalledWith("jj is missing from PATH. Run /vcs jj when jj is available.", "error");
	await installJj();
	await prompt("/vcs status");
	expect(notify).toHaveBeenLastCalledWith("VCS mode: off", "info");
	expect(exec).not.toHaveBeenCalled();
});

it.each([
	["Error: cannot open .jj/repo/store: ENOENT", true],
	["spawn jj ENOENT", false],
] as const)("limits automatic probes after %s", async (stderr, installed) => {
	await mkdir(join(root, ".jj"));
	const { prompt, exec, success, requests, notify } = await start();
	if (installed) await installJj();
	exec.mockResolvedValue({ ...success, stdout: "", code: 1, stderr });
	await prompt("failure");
	if (!installed) await installJj();
	await prompt("installed");
	expect(notify).toHaveBeenLastCalledWith(`Cannot enable jj mode. ${stderr}`, "warning");
	await prompt("again");
	expect(exec).toHaveBeenCalledTimes(1);
	expect(requests.map(switches)).toEqual([[], [], []]);
});

it("does not probe or inject when /vcs off precedes the first prompt", async () => {
	await mkdir(join(root, ".jj"));
	await installJj();
	const { prompt, notify, exec, requests } = await start();
	await prompt("/vcs off");
	await prompt("/vcs");
	expect(notify).toHaveBeenLastCalledWith("VCS mode: off", "info");
	await prompt("off");
	expect(exec).not.toHaveBeenCalled();
	expect(switches(requests[0])).toEqual([]);
	await prompt("/vcs jj");
	await prompt("on again");
	expect(switches(requests[1])[0]).toContain("VCS mode: jj");
});

it("reports probe failures and never enables jj on an invalid workspace", async () => {
	await mkdir(join(root, ".jj"));
	await installJj();
	const { prompt, notify, exec, success, requests } = await start();
	exec.mockResolvedValueOnce({ ...success, code: 1, stderr: "No jj repo here" })
		.mockRejectedValueOnce(new Error("spawn jj ENOENT"))
		.mockResolvedValueOnce({ ...success, killed: true })
		.mockResolvedValueOnce({ ...success, stdout: "" })
		.mockResolvedValue({ ...success, code: 1, stderr: "Still invalid" });
	for (const reason of ["No jj repo here", "spawn jj ENOENT", "timed out", "workspace path"]) {
		await prompt("/vcs jj");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining(reason), "error");
	}
	await prompt("/vcs status");
	expect(notify).toHaveBeenLastCalledWith("VCS mode: off", "info");
	await prompt("still inactive");
	expect(exec).toHaveBeenCalledTimes(5);
	expect(notify).toHaveBeenCalledWith(expect.stringContaining("Still invalid"), "warning");
	expect(switches(requests[0])).toEqual([]);
});

it("appends one hidden workspace instruction per switch and preserves the provider prefix", async () => {
	const jj = await installJj();
	const { prompt, requests, session, notify, exec, success } = await start();
	exec.mockResolvedValueOnce({ ...success, stdout: `${root}\r\n` });
	await prompt("before");
	await mkdir(join(root, ".jj"));
	await prompt("/vcs jj");
	await prompt("/vcs");
	expect(notify).toHaveBeenLastCalledWith(`VCS mode: jj (${root})`, "info");
	expect(requests).toHaveLength(1);
	await prompt("on");
	await prompt("still on");
	await prompt("/vcs off");
	await prompt("off");
	await prompt("still off");
	expect(exec).toHaveBeenCalledExactlyOnceWith(jj, ["root", "--ignore-working-copy"], { cwd: root, timeout: expect.any(Number) });
	const hidden = session.sessionManager.getBranch().filter((e) => e.type === "custom_message" && e.customType === "vcs");
	expect(hidden).toMatchObject([{ display: false }, { display: false }]);
	const [on, off] = switches(requests[4]);
	expect(on).toContain("VCS mode: jj");
	expect(on).toContain(JSON.stringify(root));
	expect(on).toContain(JJ_PRINCIPLES);
	expect(on).toMatch(/continue.*unfinished @.*across turns/i);
	expect(on).toMatch(/requested review.*polish.*existing patch.*clean @/i);
	expect(on).toMatch(/fold only.*original patch.*unverified.*separate/i);
	expect(on).toMatch(/before folding.*checks.*jj squash --into/i);
	expect(off).toContain("VCS mode: off");
	expect(requests.map(switches)).toEqual([[], [on], [on], [on, off], [on, off]]);
	for (const [i, earlier] of requests.slice(0, -1).entries()) {
		expect(requests[i + 1].slice(0, earlier.length)).toEqual(earlier);
		expect(getCurrentSystemPrompt(requests[i + 1])).toBe(getCurrentSystemPrompt(earlier));
	}
});

it("keeps /vcs off through reload and resume, then restores the automatic branch on /tree", async () => {
	await mkdir(join(root, ".jj"));
	await installJj();
	const first = await start();
	await first.prompt("root");
	const [on] = switches(first.requests[0]);
	expect(on).toContain("VCS mode: jj");
	const before = first.session.sessionManager.getLeafId()!;
	await first.prompt("/vcs off");
	await first.session.reload();
	await first.prompt("after reload");
	const [, off] = switches(first.requests[1]);
	expect(off).toContain("VCS mode: off");
	const resumed = await start({ file: first.session.sessionFile! });
	await resumed.prompt("/vcs status");
	expect(resumed.notify).toHaveBeenLastCalledWith("VCS mode: off", "info");
	await resumed.prompt("after resume");
	expect(switches(resumed.requests[0])).toEqual([on, off]);
	expect(resumed.exec).not.toHaveBeenCalled();
	await resumed.session.navigateTree(before);
	await resumed.prompt("earlier branch");
	expect(switches(resumed.requests[1])).toEqual([on]);
	expect(resumed.exec).toHaveBeenCalledTimes(1);
});

it.each(["Git", "jj"])("rechecks an explicit workspace on resume inside a different %s repository", async (kind) => {
	await mkdir(join(root, ".jj"));
	await installJj();
	const first = await start();
	await first.prompt("/vcs jj");
	await first.prompt("enabled");
	const [on] = switches(first.requests[0]);
	expect(on).toContain(JSON.stringify(root));
	const cwd = join(root, "nested");
	await mkdir(join(cwd, ".git"), { recursive: true });
	if (kind === "jj") await mkdir(join(cwd, ".jj"));
	const resumed = await start({ file: first.session.sessionFile!, cwd });
	resumed.exec.mockResolvedValue({ ...resumed.success, stdout: `${cwd}\n` });
	await resumed.prompt("/vcs status");
	expect(resumed.notify).toHaveBeenLastCalledWith(kind === "jj" ? `VCS mode: jj (${cwd})` : "VCS mode: off", "info");
	await resumed.prompt("new workspace");
	const current = kind === "jj" ? JSON.stringify(cwd) : "VCS mode: off";
	expect(switches(resumed.requests[0])).toEqual([on, expect.stringContaining(current)]);
	expect(resumed.exec).toHaveBeenCalledTimes(kind === "jj" ? 1 : 0);
});

it("restores a compacted-away jj instruction once and leaves a compacted off branch alone", async () => {
	await mkdir(join(root, ".jj"));
	await installJj();
	const { prompt, session, requests } = await start();
	await prompt("first");
	expect(getCurrentSystemPrompt(requests[0])).not.toContain(JJ_PRINCIPLES);
	const [on] = switches(requests[0]);
	expect(on).toContain("VCS mode: jj");
	for (const mode of ["jj", "off"]) {
		if (mode === "off") await prompt("/vcs off");
		await prompt("before compaction");
		await prompt("keep this");
		await session.compact();
		expect(session.sessionManager.buildSessionProjection().messages.some((m) => m.role === "custom" && m.customType === "vcs")).toBe(false);
		await prompt("after compaction");
		expect(switches(requests.at(-1)!)).toEqual(mode === "jj" ? [on] : []);
	}
});
