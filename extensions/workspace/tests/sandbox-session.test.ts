import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createEventBus, SessionManager, type EventBus } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SANDBOX_ENTRY, SANDBOX_EVENT, type SandboxAuthority, type SandboxExecutor, type SandboxRequest } from "../../sandbox-contract.ts";
import { CHILD_SESSION_HOOKS, SESSION_LINK_TYPE, TELEMETRY_TYPE, type ChildSessionHook } from "../index.ts";
import { allowProjectPath, readProjectPolicy, workspacesDir } from "../policy.ts";
import { readRegistry, registryFilePath } from "../registry.ts";
import {
	createWorkspaceSandbox, startWorkspaceSession, type StartWorkspaceSessionOptions, type WorkspaceSandbox, type WorkspaceSessionHarness,
} from "./support/session-harness.ts";
import { backdate } from "./support/backdate.ts";

/** Without a saved switch or sandbox.json, the sandbox is on wherever a backend exists. */
const defaultOn = process.platform === "darwin" || process.platform === "linux";
let fixture: WorkspaceSandbox;
let bus: EventBus;
let cwd: string;
let outside: string;
const sessions: WorkspaceSessionHarness[] = [];

beforeEach(async () => {
	fixture = await createWorkspaceSandbox("pi-sandbox-session-");
	bus = createEventBus();
	cwd = realpathSync.native(fixture.projectCwd);
	outside = realpathSync.native(fixture.outsideDir);
});

afterEach(async () => {
	for (const session of sessions.splice(0).reverse()) await session.dispose();
	await fixture.cleanup();
});

async function start(options: Partial<StartWorkspaceSessionOptions> = {}) {
	const h = await startWorkspaceSession({ cwd, agentDir: fixture.agentDir, sessionDir: fixture.sessionDir, eventBus: bus, ...options });
	sessions.push(h);
	return h;
}

function authorities(session: object) {
	const replies: SandboxAuthority[] = [];
	bus.emit(SANDBOX_EVENT, { target: "workspace", session, reply: (value) => replies.push(value) } satisfies SandboxRequest);
	return replies;
}

function authority(h: WorkspaceSessionHarness) {
	const replies = authorities(h.runtime.session.sessionManager);
	expect(replies).toHaveLength(1);
	return replies[0]!;
}

/** Install after Workspace's session_start, just as Processes binds in the collection. */
function serve(session: object, probe: SandboxExecutor["probe"] = async () => {}) {
	const executor: SandboxExecutor = { probe, running: () => ["watch (p1, owner root)"] };
	return bus.on(SANDBOX_EVENT, (data) => {
		const request = data as SandboxRequest;
		if (request.target === "processes" && request.session === session) request.reply(executor);
	});
}

function guard(h: WorkspaceSessionHarness, toolName = "bash", input: Record<string, unknown> = { command: "true" }) {
	return h.runtime.session.extensionRunner.emitToolCall({ type: "tool_call", toolName, input, toolCallId: "guard" });
}

function switches(manager: SessionManager) {
	return manager.getEntries().flatMap((entry) => entry.type === "custom" && entry.customType === SANDBOX_ENTRY ? [entry.data] : []);
}

function linked(...parents: SessionManager[]) {
	const manager = SessionManager.inMemory(cwd);
	for (const parent of parents) {
		manager.appendCustomEntry(SESSION_LINK_TYPE, { parentSessionId: parent.getSessionId(), parentSessionFile: parent.getSessionFile() });
	}
	return manager;
}

describe("root command sandbox lifecycle", () => {
	it("persists the platform default, probes lazily and remains controllable when Processes is missing, ambiguous or unavailable", async () => {
		const h = await start();
		const manager = h.session.sessionManager;
		expect(switches(manager)).toEqual([{ enabled: defaultOn, source: "default", platform: process.platform }]);
		const current = authority(h);
		expect(authority(h)).toBe(current);
		expect(current.required()).toBe(defaultOn);
		await h.session.prompt("/sandbox on");
		expect(h.notes.at(-1)).toMatch(/on \(required\).*\n.*\nBlocked.*Processes/);
		for (const tool of ["bash", "process_start", "process_restart"]) {
			expect(await guard(h, tool)).toMatchObject({ block: true, reason: expect.stringContaining("Processes") });
		}
		const probe = vi.fn(async () => {}).mockRejectedValueOnce(new Error("unsupported backend"));
		serve(manager, probe);
		await h.session.prompt("/sandbox status");
		expect(h.notes.at(-1)).toContain(cwd);
		expect(h.notes.at(-1)).toContain("watch (p1, owner root)");
		expect(h.notes.at(-1)).toContain("Blocked. unsupported backend");
		expect(current.required()).toBe(true);
		expect(await guard(h)).toBeUndefined();
		expect(probe).toHaveBeenCalledTimes(2);
		const stopDuplicate = serve(manager);
		expect(await guard(h)).toMatchObject({ block: true, reason: expect.stringMatching(/Ambiguous/) });
		await expect(current.authorize({ kind: "bash", command: "true", cwd })).rejects.toThrow(/Ambiguous/);
		await h.session.prompt("/sandbox off");
		expect(current.required()).toBe(false);
		expect(await guard(h)).toBeUndefined();
		stopDuplicate();
		await h.session.reload();
		expect(() => current.required()).toThrow(/no longer active/);
		expect(authority(h).required()).toBe(false);
		expect(authority(h).owner).toBe(current.owner);
		expect(switches(manager).at(-1)).toEqual({ enabled: false, source: "user", platform: process.platform });
		expect(h.errors).toEqual([]);
	});

	it("reports the executor's capability while off and keeps explicit on across a failed probe and reload", async () => {
		const h = await start({ sandbox: false });
		const manager = h.session.sessionManager;
		const probe = vi.fn(async () => {}).mockRejectedValueOnce(new Error("unsupported backend"))
			.mockRejectedValueOnce(new Error("backend unavailable"));
		serve(manager, probe);
		await h.session.prompt("/sandbox status");
		expect(h.notes.at(-1)).toContain("Probe unavailable. unsupported backend");
		expect(h.notes.at(-1)).toContain(process.platform === "darwin" ? "macOS sandbox-exec"
			: process.platform === "linux" ? "Linux Bubblewrap" : `unsupported on ${process.platform}`);
		expect(authority(h).required()).toBe(false);
		expect(switches(manager)).toEqual([{ enabled: false }]);
		await h.session.prompt("/sandbox on");
		expect(h.notes.at(-1)).toMatch(/on \(required\).*user[\s\S]*Blocked. backend unavailable/);
		expect(switches(manager).at(-1)).toEqual({ enabled: true, source: "user", platform: process.platform });
		await h.session.reload();
		expect(authority(h).required()).toBe(true);
		await h.session.prompt("/sandbox status");
		expect(h.notes.at(-1)).toContain("Probe passed.");
		expect(probe).toHaveBeenCalledTimes(3);
		expect(h.errors).toEqual([]);
	});

	it("warns only interactive protected roots about ignored legacy paths, once per activation", async () => {
		await allowProjectPath(cwd, outside);
		const root = await start({ sandbox: true });
		const warnings = (h: WorkspaceSessionHarness) => h.ui.notes.filter((note) => note.type === "warning");
		expect(warnings(root)).toEqual([{ type: "warning", message: expect.stringMatching(/legacy.*\/workspace allow/) }]);
		const child = await start({ sessionManager: linked(root.session.sessionManager) });
		const print = await start({ binding: "headless", sandbox: true });
		const off = await start({ sandbox: false });
		for (const h of [child, print, off]) expect(h.notes).toEqual([]);
		for (const h of [root, child, print]) {
			serve(h.session.sessionManager);
			expect(await guard(h)).toBeUndefined();
			await authority(h).authorize({ kind: "bash", command: "true", cwd });
		}
		expect([...child.notes, ...print.notes]).toEqual([]);
		await root.session.prompt("/sandbox status");
		expect(root.notes.at(-1)).toContain(outside);
		await root.session.prompt("/sandbox off");
		await root.session.prompt("/sandbox on");
		expect(warnings(root)).toHaveLength(1);
		await off.session.prompt("/sandbox on");
		expect(warnings(off)).toHaveLength(1);
		await root.session.prompt(`/workspace allow ${outside}`);
		expect((await readProjectPolicy(cwd)).allowedPaths).toEqual([]);
		const migrated = await start({ sandbox: true });
		expect(migrated.notes).toEqual([]);
		serve(migrated.session.sessionManager);
		await allowProjectPath(cwd, join(outside, "later"));
		expect(await guard(migrated)).toBeUndefined();
		expect(warnings(migrated)).toHaveLength(1);
		expect(sessions.flatMap((h) => h.errors)).toEqual([]);
	});

	it("rejects every protected entry point on bad config even with a working executor until explicit on", async () => {
		await writeFile(join(fixture.agentDir, "sandbox.json"), '{"enabled":"false"}');
		const h = await start();
		const probe = vi.fn(async () => {});
		serve(h.session.sessionManager, probe);
		for (const tool of ["bash", "process_start", "process_restart"]) {
			expect(await guard(h, tool)).toMatchObject({ block: true, reason: expect.stringContaining("sandbox.json") });
		}
		expect(() => authority(h).required()).toThrow(/sandbox\.json/);
		await expect(authority(h).authorize({ kind: "bash", command: "true", cwd })).rejects.toThrow(/sandbox\.json/);
		expect(probe).not.toHaveBeenCalled();
		await h.session.prompt("/sandbox on");
		expect(authority(h).required()).toBe(true);
		expect(await guard(h)).toBeUndefined();
		expect(h.errors).toEqual([]);
	});

	it("does not accept late replies or a lost executor between authorization and commit", async () => {
		const h = await start({ sandbox: true });
		const manager = h.session.sessionManager;
		const late = bus.on(SANDBOX_EVENT, (value) => {
			const request = value as SandboxRequest;
			if (request.target === "processes") queueMicrotask(() => request.reply({ probe: async () => {}, running: () => [] }));
		});
		expect(await guard(h)).toMatchObject({ block: true, reason: expect.stringContaining("Missing") });
		late();
		const failed = serve(manager, async () => { throw new Error("unsupported platform"); });
		expect(await guard(h)).toMatchObject({ block: true, reason: "unsupported platform" });
		failed();
		const stop = serve(manager);
		const permit = await authority(h).authorize({ kind: "bash", command: "true", cwd });
		const spawn = vi.fn();
		stop();
		await expect(permit.commit(spawn)).rejects.toThrow(/Missing.*Processes/);
		expect(spawn).not.toHaveBeenCalled();
		await h.session.prompt("/sandbox off");
		expect(await guard(h)).toBeUndefined();
	});

	it("carries explicit off across a fork from an earlier on branch, then uses the platform default for a new root", async () => {
		const h = await start({ sandbox: true });
		await h.session.prompt("first turn");
		const leaf = h.session.sessionManager.getLeafId()!;
		await h.session.prompt("/sandbox off");
		await h.runtime.fork(leaf, { position: "at" });
		expect(switches(h.runtime.session.sessionManager).at(-1)).toEqual({ enabled: false, source: "fork", platform: process.platform });
		expect(authority(h).required()).toBe(false);
		await h.runtime.session.reload();
		expect(authority(h).required()).toBe(false);
		await h.runtime.newSession();
		expect(authority(h).required()).toBe(defaultOn);
		expect(h.errors).toEqual([]);
	});

	it("fails closed for a malformed switch and accepts an explicit off after failure", async () => {
		const manager = SessionManager.inMemory(cwd);
		manager.appendCustomEntry(SANDBOX_ENTRY, { enabled: "no" });
		const h = await start({ sessionManager: manager });
		expect(await guard(h)).toMatchObject({ block: true, reason: expect.stringMatching(/Invalid sandbox switch/) });
		await h.session.prompt("/sandbox off");
		expect(await guard(h)).toBeUndefined();
		expect(switches(manager).at(-1)).toEqual({ enabled: false, source: "user", platform: process.platform });
	});

	it.each([true, false])("forks from history before on and pins the source's current switch, persisted=%s", async (persisted) => {
		const manager = persisted ? SessionManager.create(cwd, fixture.sessionDir) : SessionManager.inMemory(cwd);
		const h = await start({ sessionManager: manager, sandbox: false, choices: ["Allow for this session"] });
		await h.session.prompt("first turn");
		const user = manager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "user")!;
		const old = authority(h);
		serve(manager);
		await h.session.prompt("/sandbox on");
		const file = join(outside, "grant");
		await writeFile(file, "value");
		expect(await guard(h, "write", { path: file })).toBeUndefined();
		expect((await old.authorize({ kind: "bash", command: "true", cwd })).policy.writableFiles).toContain(file);
		await h.runtime.fork(user.id);
		const fork = h.runtime.session;
		expect(switches(fork.sessionManager).at(-1)).toEqual({ enabled: true, source: "fork", platform: process.platform });
		expect(authority(h).required()).toBe(true);
		expect(authority(h).owner).not.toBe(old.owner);
		expect(() => old.required()).toThrow(/no longer active/);
		if (persisted) serve(fork.sessionManager);
		expect((await authority(h).authorize({ kind: "bash", command: "true", cwd })).policy.writableFiles).not.toContain(file);
		await fork.reload();
		expect(authority(h).required()).toBe(true);
		expect(h.errors).toEqual([]);
	});

	it("keeps the system prompt fixed, tells the model once per switch, and restores a compacted switch", async () => {
		const h = await start({ sandbox: false });
		const manager = h.session.sessionManager;
		serve(manager);
		const prompts: string[] = [];
		const turn = async () => {
			h.faux.setResponses([({ messages }) => {
				prompts.push(getCurrentSystemPrompt(messages));
				return fauxAssistantMessage("ok");
			}]);
			await h.session.prompt("continue");
		};
		const messages = () => manager.getEntries().flatMap((entry) => entry.type === "custom_message" && entry.customType === SANDBOX_ENTRY ? [entry] : []);
		await turn();
		await h.session.prompt("/sandbox on");
		await turn();
		await turn();
		expect(new Set(prompts).size).toBe(1);
		expect(messages().filter((entry) => String(entry.content).includes("sandbox is on"))).toHaveLength(1);
		manager.appendCompaction("summary", manager.getLeafId()!, 10);
		await turn();
		expect(messages().filter((entry) => String(entry.content).includes("sandbox is on"))).toHaveLength(2);
		await h.session.prompt("/sandbox off");
		await turn();
		expect(messages().at(-1)?.content).toContain("sandbox is off");
		expect(messages().every((entry) => entry.display === false)).toBe(true);
		expect(h.errors).toEqual([]);
	});

	it("keeps the guard bound and skips collection if lease restoration cannot verify the registry", async () => {
		await mkdir(workspacesDir(cwd), { recursive: true });
		const registry = registryFilePath(cwd);
		await writeFile(registry, "{}");
		const h = await start({ sandbox: true });
		expect(h.ui.notes).toEqual([{ type: "error", message: expect.stringMatching(/restore workspace leases.*registry/) }]);
		serve(h.session.sessionManager);
		expect(await guard(h, "write", { path: registry })).toMatchObject({ block: true, reason: expect.stringContaining("managed") });
		await expect(authority(h).authorize({ kind: "bash", command: "true", cwd })).rejects.toThrow(/registry/);
		expect(await readFile(registry, "utf8")).toBe("{}");
		await writeFile(registry, '{"workspaces":[]}');
		await authority(h).authorize({ kind: "bash", command: "true", cwd });
		expect(h.errors).toEqual([]);
	});

	it.each([true, false])("restores only unreleased leases before GC after quit and resume, saved sandbox=%s", async (enabled) => {
		const h = await start({ sandbox: true, binding: enabled ? "headless" : "ui" });
		const owner = authority(h).owner;
		const file = h.session.sessionManager.getSessionFile()!;
		const dir = (name: string) => join(workspacesDir(cwd), name);
		const target = (name: string) => ({ path: join(dir(name), "result") });
		for (const name of ["open", "pinned", "released"]) expect(await guard(h, "write", target(name))).toBeUndefined();
		// An unmanaged workspace containing local files stays on disk after explicit release.
		await writeFile(target("released").path, "keep");
		h.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("workspace", { action: "pin", name: "pinned" })]),
			fauxAssistantMessage([fauxToolCall("workspace", { action: "release", name: "released" })]),
			fauxAssistantMessage("done"),
		]);
		await h.session.prompt("pin and release");
		expect(h.toolResults().map(({ isError }) => isError)).toEqual([false, false]);
		if (!enabled) await h.session.prompt("/sandbox off");
		await h.dispose();
		const closed = await readRegistry(cwd);
		expect(closed).toHaveLength(3);
		expect(closed.every((entry) => entry.owner === owner && entry.closedAt && !entry.pid)).toBe(true);
		const releasedAt = closed.find((entry) => entry.name === "released")!.releasedAt;
		expect(releasedAt).toBeTruthy();

		const resumed = await start({ sessionManager: SessionManager.open(file, fixture.sessionDir) });
		expect(authority(resumed).owner).toBe(owner);
		expect(authority(resumed).required()).toBe(enabled);
		const entries = await readRegistry(cwd);
		for (const name of ["open", "pinned"]) {
			const entry = entries.find((item) => item.name === name)!;
			expect(entry).toMatchObject({ owner, pid: process.pid, pinned: name === "pinned" });
			expect(entry.closedAt).toBeUndefined();
		}
		expect(entries.find((item) => item.name === "released")).toMatchObject({ releasedAt, closedAt: releasedAt });
		serve(resumed.session.sessionManager);
		if (!enabled) await resumed.session.prompt("/sandbox on");
		const confirm = vi.spyOn(resumed.ui.context, "confirm");
		for (const name of ["open", "pinned"]) expect(await guard(resumed, "write", target(name))).toBeUndefined();
		expect(await guard(resumed, "edit", target("released"))).toMatchObject({ block: true, reason: expect.stringMatching(/claim/) });
		const { policy } = await authority(resumed).authorize({ kind: "bash", command: "true", cwd });
		expect(policy.writableDirectories).toEqual(expect.arrayContaining([dir("open"), dir("pinned")]));
		expect(policy.writableDirectories).not.toContain(dir("released"));
		expect(resumed.prompts).toEqual([]);
		expect(confirm).not.toHaveBeenCalled();
		expect([...h.errors, ...resumed.errors]).toEqual([]);
	});

	it("keeps the project and its leases across reload when a copy moves the root birthtime back, but not a replacement", async () => {
		const h = await start({ sandbox: true });
		const manager = h.session.sessionManager;
		serve(manager);
		const lease = { path: join(workspacesDir(cwd), "side", "result") };
		expect(await guard(h, "write", lease)).toBeUndefined();
		const { owner } = authority(h);
		backdate(cwd);
		expect(await guard(h)).toBeUndefined();
		expect(await guard(h, "write", lease)).toBeUndefined();
		await h.session.reload();
		expect(authority(h).owner).toBe(owner);
		expect(await guard(h, "write", lease)).toBeUndefined();
		const { policy } = await authority(h).authorize({ kind: "bash", command: "true", cwd });
		expect(policy.writableDirectories).toContain(join(workspacesDir(cwd), "side"));
		await rename(cwd, `${cwd}-old`);
		await mkdir(cwd);
		backdate(cwd, 2019);
		expect(await guard(h)).toMatchObject({ block: true, reason: expect.stringContaining("project identity changed") });
		expect(h.prompts).toEqual([]);
		expect(h.errors).toEqual([]);
	});

	it("distinguishes a copied id and project override from genuine resume, rejects duplicate bindings and rechecks the file header", async () => {
		const h = await start({ sandbox: true });
		await h.session.prompt("persist");
		const old = authority(h);
		const manager = h.session.sessionManager;
		const file = manager.getSessionFile()!;
		const copy = join(fixture.sessionDir, "copy.jsonl");
		await copyFile(file, copy);
		const imported = await start({ sessionManager: SessionManager.open(copy, fixture.sessionDir) });
		expect(imported.session.sessionId).toBe(manager.getSessionId());
		expect(authority(imported).owner).not.toBe(old.owner);
		expect(authorities({ ...manager })).toEqual([]);
		const duplicate = await start({ sessionManager: SessionManager.open(file, fixture.sessionDir) });
		expect(() => old.required()).toThrow(/Ambiguous/);
		expect(() => authority(duplicate).required()).toThrow(/Ambiguous/);
		await duplicate.dispose();
		await h.dispose();
		expect(authorities(manager)).toEqual([]);
		const reopened = await start({ sessionManager: SessionManager.open(file, fixture.sessionDir) });
		expect(authority(reopened).owner).toBe(old.owner);
		expect(authority(reopened)).not.toBe(old);
		await reopened.dispose();
		const other = await start({ cwd: outside, sessionManager: SessionManager.open(file, fixture.sessionDir, outside) });
		expect(authority(other).owner).not.toBe(old.owner);
		expect(authority(other).required()).toBe(true);
		const contents = await readFile(copy, "utf8");
		await writeFile(copy, contents.replace(manager.getSessionId(), "changed-id"));
		expect(() => authority(imported).required()).toThrow(/header changed/);
	});
});

describe("sandbox parent chain and approvals", () => {
	it("uses the latest verified parent only, follows switches through grandchildren, and invalidates the chain on reload", async () => {
		const a = await start({ sandbox: false, choices: ["Allow for this session"] });
		const b = await start({ sandbox: true, choices: ["Allow for this session"] });
		const pathA = join(outside, "only-a");
		const pathB = join(outside, "only-b");
		await Promise.all([writeFile(pathA, "a"), writeFile(pathB, "b")]);
		expect(await guard(a, "write", { path: pathA })).toBeUndefined();
		expect(await guard(b, "write", { path: pathB })).toBeUndefined();
		const child = await start({ sessionManager: linked(a.session.sessionManager, b.session.sessionManager) });
		const grandchild = await start({ sessionManager: linked(child.session.sessionManager), binding: "child" });
		expect(authority(child).required()).toBe(true);
		expect(authority(grandchild).required()).toBe(true);
		expect(await guard(grandchild)).toMatchObject({ block: true, reason: expect.stringContaining("Processes") });
		serve(grandchild.session.sessionManager);
		const permit = await authority(grandchild).authorize({ kind: "bash", command: "true", cwd });
		expect(permit.policy.writableFiles).toEqual([pathB]);
		await child.session.prompt("/sandbox off");
		expect(child.notes.at(-1)).toContain("interactive root");
		expect(switches(child.session.sessionManager)).toEqual([]);
		expect(await guard(child, "write", { path: pathB })).toBeUndefined();
		await b.session.prompt("/sandbox off");
		expect(authority(grandchild).required()).toBe(false);
		await expect(permit.commit(() => "launched")).rejects.toThrow(/mode changed/);
		expect(await guard(grandchild, "write", { path: pathA })).toMatchObject({ block: true });
		expect(await guard(grandchild, "write", { path: pathB })).toBeUndefined();
		await b.session.reload();
		expect(() => authority(grandchild).required()).toThrow(/parent session link/);
		expect(await guard(grandchild)).toMatchObject({ block: true });
	});

	it("allows genuine memory roots and rejects missing, contradictory, or ambiguous child links", async () => {
		const parent = await start({ sessionManager: SessionManager.inMemory(cwd), sandbox: false });
		const sdk = await start({ binding: "child", sessionManager: SessionManager.inMemory(cwd), sandbox: false });
		expect(authority(sdk).required()).toBe(false);
		expect(authority(sdk).owner).not.toBe(authority(parent).owner);
		const hooks = (globalThis as Record<symbol, Set<ChildSessionHook>>)[CHILD_SESSION_HOOKS];
		const workspaceFactory = [...hooks].find((hook) => hook.name === "workspace")!.extensionFactory;
		const unlinked = await start({ workspaceFactory, sessionManager: SessionManager.inMemory(cwd), binding: "child" });
		expect(await guard(unlinked)).toMatchObject({ block: true, reason: expect.stringMatching(/parent session link/) });
		expect(unlinked.errors).toEqual([]);
		const wrong = linked(parent.session.sessionManager);
		wrong.appendCustomEntry(SESSION_LINK_TYPE, { parentSessionId: parent.session.sessionId, parentSessionFile: join(outside, "wrong") });
		const bad = await start({ sessionManager: wrong });
		expect(() => authority(bad).required()).toThrow(/parent session link/);
		const child = await start({ workspaceFactory, sessionManager: linked(parent.session.sessionManager) });
		expect(authority(child).required()).toBe(false);
		const other = await start({ sessionManager: SessionManager.inMemory(cwd, { id: parent.session.sessionId }), sandbox: true });
		expect(authority(other).owner).not.toBe(authority(parent).owner);
		expect(() => authority(child).required()).toThrow(/parent session link/);
	});

	it.each([true, false])("neither prompts for, blocks nor registers what a command names, sandbox=%s", async (sandbox) => {
		const h = await start({ sandbox });
		serve(h.session.sessionManager);
		for (const command of [
			'cd /; D=/tmp/x; rm -rf "$D"', "cd /tmp && cd - >/dev/null && rm -rf build", "find . -path ./.git -prune -o -type f -print",
			`touch '${join(outside, "file")}' /etc/hosts`, "git worktree add .pi/workspaces/x", "echo '{}' > .pi/workspaces/policy.json",
		]) {
			for (const tool of ["bash", "process_start"]) expect(await guard(h, tool, { command }), `${tool} ${command}`).toBeUndefined();
		}
		expect(await guard(h, "process_start", { command: "true", cwd: "../outside" })).toBeUndefined();
		expect(h.prompts).toEqual([]);
		expect(await readRegistry(cwd)).toEqual([]);
		expect(h.errors).toEqual([]);
	});

	it("hints at a denied write only when a command fails with the sandbox on", async () => {
		const denial = process.platform === "darwin" ? "Operation not permitted" : "Read-only file system";
		const h = await start({ sandbox: true });
		serve(h.session.sessionManager);
		const run = async (command: string) => {
			h.faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command })]), fauxAssistantMessage("done")]);
			await h.session.prompt("run");
			return h.toolResults().at(-1)!;
		};
		const failed = await run(`echo 'touch: /x: ${denial}' >&2; exit 3`);
		expect(failed).toMatchObject({ isError: true, text: expect.stringMatching(/code 3\n\nThe command sandbox may have blocked .*\/workspace allow <path>.*workspace tool\.$/) });
		expect((await run(`echo '${denial}'`)).text).not.toContain("sandbox");
		expect((await run("echo other; exit 1")).text).not.toContain("sandbox");
		const structuredContent = { exit_code: 1 };
		expect(await h.session.extensionRunner.emitToolResult({
			type: "tool_result", toolName: "bash", toolCallId: "denied", input: {}, details: undefined, isError: true, structuredContent,
			content: [{ type: "text", text: denial }],
		})).toMatchObject({ structuredContent, content: [{ text: expect.stringContaining("/workspace allow") }] });
		await h.session.prompt("/sandbox off");
		expect((await run(`echo '${denial}'; exit 1`)).text).not.toContain("sandbox");
		expect(h.errors).toEqual([]);
	});

	it("preserves direct Allow once, never claims an existing root on touch, and checks explicit ownership", async () => {
		const h = await start({ sandbox: true, choices: ["Allow once", "Deny"] });
		const file = join(outside, "missing", "file");
		expect(await guard(h, "write", { path: file })).toBeUndefined();
		expect(await guard(h, "edit", { path: file })).toMatchObject({ block: true });
		expect(h.ui.prompts[0]?.options).toContain("Allow once");
		const root = join(workspacesDir(cwd), "old");
		await mkdir(root);
		const target = join(root, "file");
		expect(await guard(h, "write", { path: target })).toMatchObject({ block: true, reason: expect.stringMatching(/claim/) });
		expect(await readRegistry(cwd)).toEqual([]);
		const confirm = vi.fn(async () => true).mockResolvedValueOnce(false);
		h.ui.context.confirm = confirm;
		const claim = async () => {
			h.faux.setResponses([fauxAssistantMessage([fauxToolCall("workspace", { action: "create", name: "old" })]), fauxAssistantMessage("done")]);
			await h.session.prompt("create");
			return h.toolResults().at(-1)!;
		};
		expect((await claim()).text).toContain("denied");
		expect(await readRegistry(cwd)).toEqual([]);
		expect((await claim()).isError).toBe(false);
		expect(confirm).toHaveBeenCalledTimes(2);
		expect(await guard(h, "write", { path: target })).toBeUndefined();
		const other = await start({ sandbox: true });
		expect(await guard(other, "edit", { path: target })).toMatchObject({ block: true });
		expect(await readRegistry(cwd)).toMatchObject([{ name: "old", owner: authority(h).owner }]);
	});

	it("rechecks a pending direct-file grant and keeps literal filenames exact", async () => {
		const file = join(outside, "$HOME ");
		await writeFile(file, "seed");
		const h = await start({ sandbox: true, choices: ["Allow for this project"] });
		expect(await guard(h, "write", { path: file })).toBeUndefined();
		expect((await readProjectPolicy(cwd)).grants).toMatchObject([{ path: file, kind: "file" }]);
		expect(await guard(h, "edit", { path: file })).toBeUndefined();
		const other = join(outside, "other");
		await writeFile(other, "seed");
		h.ui.context.select = async () => {
			await h.session.prompt("/sandbox off");
			return "Allow for this project";
		};
		expect(await guard(h, "edit", { path: other })).toMatchObject({ block: true, reason: expect.stringMatching(/mode changed/) });
		expect((await readProjectPolicy(cwd)).grants).toMatchObject([{ path: file }]);
	});

	it("combines typed project and session grants for a verified worktree child and notices revocation on the next direct write", async () => {
		const worktree = join(realpathSync.native(fixture.sandboxRoot), "linked");
		const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, stdio: "pipe" });
		git("init", "-q");
		git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "--no-gpg-sign", "-m", "init");
		git("worktree", "add", "--detach", worktree);
		const project = join(outside, "project");
		const session = join(outside, "session");
		const legacy = join(outside, "legacy");
		await Promise.all([project, session, legacy].map((path) => writeFile(path, "value")));
		const parent = await start({ sandbox: true, choices: ["Allow for this session"] });
		await parent.session.prompt(`/workspace allow ${project}`);
		expect(await guard(parent, "write", { path: session })).toBeUndefined();
		await allowProjectPath(worktree, legacy);
		const manager = SessionManager.inMemory(worktree);
		manager.appendCustomEntry(SESSION_LINK_TYPE, { parentSessionId: parent.session.sessionId, parentSessionFile: parent.session.sessionFile });
		const child = await start({ cwd: worktree, sessionManager: manager });
		expect(await guard(child, "edit", { path: project })).toBeUndefined();
		expect(await guard(child, "write", { path: session })).toBeUndefined();
		expect(await guard(child, "write", { path: legacy })).toMatchObject({ block: true });
		const independent = await start({ cwd: worktree, sandbox: true, binding: "headless" });
		expect(await guard(independent, "write", { path: project })).toMatchObject({ block: true });
		await parent.session.prompt(`/workspace deny ${project}`);
		expect(await guard(child, "write", { path: project })).toMatchObject({ block: true });
		expect(await guard(child, "edit", { path: session })).toBeUndefined();
		expect(child.prompts).toEqual([]);
		expect([...parent.errors, ...child.errors, ...independent.errors]).toEqual([]);
	});

	it.each(["before", "after"])("revokes approvals in every session from one started %s the project birthtime moved back", async (from) => {
		const file = join(outside, "report");
		await writeFile(file, "seed");
		const before = await start({ sandbox: true, choices: ["Allow for this session"] });
		expect(await guard(before, "write", { path: file })).toBeUndefined();
		backdate(cwd);
		const after = await start({ sandbox: true, choices: ["Allow for this session"] });
		expect(await guard(after, "write", { path: file })).toBeUndefined();
		await (from === "before" ? before : after).session.prompt(`/workspace deny ${file}`);
		for (const session of [before, after]) expect(await guard(session, "write", { path: file })).toMatchObject({ block: true });
	});

	it("revokes project and descendant session grants across modes without affecting an unrelated project", async () => {
		const otherDir = join(fixture.sandboxRoot, "another-project");
		await mkdir(otherDir);
		const file = join(outside, "report");
		await writeFile(file, "seed");
		const a = await start({ sandbox: false, choices: ["Allow for this session"] });
		const b = await start({ sandbox: true, choices: ["Allow for this session"] });
		const other = await start({ sandbox: true, cwd: otherDir, choices: ["Allow for this session"] });
		for (const session of [a, b, other]) expect(await guard(session, "write", { path: file })).toBeUndefined();
		await b.session.prompt(`/workspace allow ${outside}`);
		expect((await readProjectPolicy(cwd)).grants).toMatchObject([{ path: outside, kind: "directory" }]);
		await a.session.prompt(`/workspace deny ${outside}`);
		expect(await guard(b, "write", { path: file })).toMatchObject({ block: true });
		expect(await guard(a, "write", { path: file })).toMatchObject({ block: true });
		expect(await guard(other, "write", { path: file })).toBeUndefined();
		await a.session.prompt(`/workspace allow ${outside}`);
		expect(await guard(b, "write", { path: file })).toMatchObject({ block: true });
		await b.session.prompt(`/workspace deny ${outside}`);
		expect(await guard(a, "write", { path: file })).toMatchObject({ block: true });
	});
});
