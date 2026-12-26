import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createEventBus, SessionManager, type EventBus } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SANDBOX_EVENT, type SandboxAuthority, type SandboxRequest } from "../../sandbox-contract.ts";
import { runWorkspaceGc } from "../gc.ts";
import { workspacesDir } from "../policy.ts";
import { readRegistry, touchWorkspace, writeRegistry } from "../registry.ts";
import { createWorkspaceSandbox, startWorkspaceSession, type WorkspaceSandbox, type WorkspaceSessionHarness } from "./support/session-harness.ts";

let fixture: WorkspaceSandbox;
let cwd: string;
let bus: EventBus;
const sessions: WorkspaceSessionHarness[] = [];
const root = (name: string) => join(workspacesDir(cwd), name);

beforeEach(async () => {
	fixture = await createWorkspaceSandbox("pi-resume-ownership-");
	cwd = realpathSync.native(fixture.projectCwd);
	bus = createEventBus();
});

afterEach(async () => {
	for (const session of sessions.splice(0).reverse()) await session.dispose();
	await fixture.cleanup();
});

async function start(file?: string, sandbox = true) {
	const { agentDir, sessionDir } = fixture;
	const h = await startWorkspaceSession({ cwd, agentDir, sessionDir, eventBus: bus,
		...(file ? { sessionManager: SessionManager.open(file, sessionDir) } : { sandbox }) });
	sessions.push(h);
	expect(h.errors).toEqual([]);
	return h;
}

function shell(h: WorkspaceSessionHarness) {
	const session = h.session.sessionManager;
	const replies: SandboxAuthority[] = [];
	bus.emit(SANDBOX_EVENT, { target: "workspace", session, reply: (value) => replies.push(value) } satisfies SandboxRequest);
	expect(replies).toHaveLength(1);
	const executor = { probe: async () => {}, running: () => [] };
	bus.on(SANDBOX_EVENT, (data) => {
		const request = data as SandboxRequest;
		if (request.target === "processes" && request.session === session) request.reply(executor);
	});
	return () => replies[0].authorize({ kind: "bash", command: "true", cwd });
}

function direct(h: WorkspaceSessionHarness, toolName: "write" | "edit", name: string) {
	return h.session.extensionRunner.emitToolCall({ type: "tool_call", toolName, toolCallId: "file", input: { path: join(root(name), "result") } });
}

async function workspace(h: WorkspaceSessionHarness, action: "create" | "release", name: string) {
	h.faux.setResponses([fauxAssistantMessage([fauxToolCall("workspace", { action, name })]), fauxAssistantMessage("done")]);
	await h.session.prompt(action);
	return h.toolResults().at(-1)!;
}

it("claims a legacy pin only after confirmation, then restores it and a managed root before any shell or file request", async () => {
	await touchWorkspace(cwd, { name: "legacy", pinned: true, ttlMs: 123 });
	const first = await start();
	const confirm = vi.fn(async () => true).mockResolvedValueOnce(false);
	first.ui.context.confirm = confirm;
	expect(await direct(first, "write", "legacy")).toMatchObject({ block: true });
	expect((await workspace(first, "create", "legacy")).text).toContain("denied");
	expect((await readRegistry(cwd))[0].owner).toBeUndefined();
	expect((await workspace(first, "create", "legacy")).isError).toBe(false);
	expect(confirm).toHaveBeenCalledTimes(2);
	expect((await workspace(first, "create", "normal")).isError).toBe(false);
	const file = first.session.sessionManager.getSessionFile()!;
	const before = await readRegistry(cwd);
	expect(before[0]).toMatchObject({ pinned: true, ttlMs: 123 });
	expect(before[0].managedId).toBeUndefined();
	expect(before[0].disposable).toBeUndefined();
	expect(before[1].managedId).toBe(before[1].directoryId);
	expect(before[1].disposable).toBe(true);
	await first.dispose();
	expect((await readRegistry(cwd)).every((entry) => entry.closedAt && !entry.pid)).toBe(true);

	const resumed = await start(file);
	expect(await readRegistry(cwd)).toEqual(before);
	const prompt = vi.fn(async () => false);
	resumed.ui.context.confirm = prompt;
	const authorize = shell(resumed);
	const permit = await authorize();
	expect(permit.policy.writableDirectories).toEqual(expect.arrayContaining([root("legacy"), root("normal")]));
	await permit.commit((hold) => hold!.finish("not-started"));
	expect(await direct(resumed, "write", "normal")).toBeUndefined();
	expect(await direct(resumed, "edit", "legacy")).toBeUndefined();
	expect((await workspace(resumed, "create", "legacy")).isError).toBe(false);
	expect(prompt).not.toHaveBeenCalled();
	expect(resumed.prompts).toEqual([]);
});

it("retains an ownerless workspace after an off-sandbox session resumes, runs Bash, and crashes", async () => {
	const first = await start(undefined, false);
	expect((await workspace(first, "create", "bash")).isError).toBe(false);
	const file = first.session.sessionManager.getSessionFile()!;
	await first.dispose();
	const ttlMs = 60_000;
	const old = new Date(Date.now() - 2 * ttlMs).toISOString();
	await writeRegistry(cwd, (await readRegistry(cwd)).map((entry) => ({ ...entry, ttlMs, closedAt: old, lastAccessedAt: old })));

	const resumed = await start(file);
	const reopened = (await readRegistry(cwd))[0];
	expect(reopened).toMatchObject({ pid: process.pid });
	expect(reopened.closedAt).toBeUndefined();
	expect(reopened.owner).toBeUndefined();
	resumed.faux.setResponses([
		fauxAssistantMessage([fauxToolCall("bash", { command: `printf work > ${JSON.stringify(join(root("bash"), "result"))}` })]),
		fauxAssistantMessage("done"),
	]);
	await resumed.session.prompt("work");
	expect(resumed.toolResults().at(-1)!.isError).toBe(false);
	expect(await readFile(join(root("bash"), "result"), "utf8")).toBe("work");
	const pid = spawnSync(process.execPath, ["-e", ""]).pid!;
	await writeRegistry(cwd, (await readRegistry(cwd)).map((entry) => ({ ...entry, pid, pidStart: { pid, start: "1" } })));
	const noticed = Date.now();
	expect((await runWorkspaceGc({ cwd, now: noticed })).removed).toEqual([]);
	expect((await readRegistry(cwd))[0].closedAt).toBe(new Date(noticed).toISOString());
	expect((await runWorkspaceGc({ cwd, now: noticed + ttlMs - 1 })).removed).toEqual([]);
	expect((await runWorkspaceGc({ cwd, now: noticed + ttlMs })).removed.map(({ entry }) => entry.name)).toEqual(["bash"]);
});

it("denies a same-ID session copy and keeps released or replaced roots out of both authorization paths on genuine resume", async () => {
	const first = await start();
	for (const name of ["keep", "released", "changed"]) expect(await direct(first, "write", name)).toBeUndefined();
	await writeFile(join(root("released"), "result"), "preserve");
	expect((await workspace(first, "release", "released")).isError).toBe(false);
	const file = first.session.sessionManager.getSessionFile()!;
	await first.dispose();
	const copy = join(fixture.sessionDir, "copy.jsonl");
	await copyFile(file, copy);
	const imported = await start(copy);
	expect(imported.session.sessionId).toBe(first.session.sessionId);
	expect(await direct(imported, "write", "keep")).toMatchObject({ block: true });
	expect((await shell(imported)()).policy.writableDirectories).not.toContain(root("keep"));
	await imported.dispose();

	await rename(root("changed"), root("moved"));
	await mkdir(root("changed"));
	const resumed = await start(file);
	const authorize = shell(resumed);
	const { policy } = await authorize();
	expect(policy.writableDirectories).toContain(root("keep"));
	for (const name of ["released", "changed", "moved"]) {
		expect(policy.writableDirectories).not.toContain(root(name));
		expect(await direct(resumed, "edit", name)).toMatchObject({ block: true });
	}
	expect(await readFile(join(root("released"), "result"), "utf8")).toBe("preserve");
	expect(resumed.prompts).toEqual([]);
});
