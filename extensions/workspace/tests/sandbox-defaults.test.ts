import { mkdir, readFile, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SANDBOX_ENTRY } from "../../sandbox-contract.ts";
import { SESSION_LINK_TYPE } from "../index.ts";
import { sandboxBackend, sandboxDefault } from "../sandbox-config.ts";
import {
	createWorkspaceSandbox, startWorkspaceSession, type StartWorkspaceSessionOptions, type WorkspaceSandbox, type WorkspaceSessionHarness,
} from "./support/session-harness.ts";

const defaultOn = process.platform === "darwin" || process.platform === "linux";
let fixture: WorkspaceSandbox;
let config: string;
const sessions: WorkspaceSessionHarness[] = [];

beforeEach(async () => {
	fixture = await createWorkspaceSandbox("pi-sandbox-defaults-");
	config = join(fixture.agentDir, "sandbox.json");
});

afterEach(async () => {
	for (const session of sessions.splice(0).reverse()) await session.dispose();
	vi.unstubAllEnvs();
	await fixture.cleanup();
});

async function start(options: Partial<StartWorkspaceSessionOptions> = {}) {
	const h = await startWorkspaceSession({
		cwd: fixture.projectCwd, agentDir: fixture.agentDir, sessionDir: fixture.sessionDir, ...options,
	});
	sessions.push(h);
	return h;
}

function switches(h: WorkspaceSessionHarness) {
	return h.runtime.session.sessionManager.getEntries().flatMap((entry) =>
		entry.type === "custom" && entry.customType === SANDBOX_ENTRY ? [entry.data] : []);
}

function check(h: WorkspaceSessionHarness) {
	return h.runtime.session.extensionRunner.emitToolCall({
		type: "tool_call", toolName: "bash", input: { command: "true" }, toolCallId: "guard",
	});
}

describe("sandbox defaults", () => {
	it("uses the platform only when the agent file is absent and ignores project and shell hints", async () => {
		vi.stubEnv("PI_SANDBOX", "off");
		await mkdir(join(fixture.projectCwd, ".pi"));
		for (const dir of [fixture.projectCwd, join(fixture.projectCwd, ".pi")]) {
			await writeFile(join(dir, "sandbox.json"), JSON.stringify({ enabled: !defaultOn }));
		}
		expect(sandboxDefault("darwin")).toEqual({ enabled: true, source: "default", platform: "darwin" });
		expect(sandboxDefault("linux")).toEqual({ enabled: true, source: "default", platform: "linux" });
		expect(sandboxDefault("win32")).toEqual({ enabled: false, source: "default", platform: "win32" });
		expect(sandboxBackend("darwin")).toContain("macOS sandbox-exec");
		expect(sandboxBackend("linux")).toBe("Linux Bubblewrap");
		expect(sandboxBackend("win32")).toMatch(/unsupported.*win32/);
		const h = await start();
		expect(switches(h)).toEqual([{ enabled: defaultOn, source: "default", platform: process.platform }]);
		await expect(readFile(config)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("lets sandbox.json and a saved switch override the Linux default", async () => {
		await writeFile(config, '{"enabled":false}');
		expect(sandboxDefault("linux")).toEqual({ enabled: false, source: "default", platform: "linux", configured: true });
		await unlink(config);
		const h = await start({ sandbox: false });
		expect(switches(h)).toEqual([{ enabled: false }]);
		expect(await check(h)).toBeUndefined();
	});

	it.each(["print", "json"] as const)("applies global opt-in to a %s root and rejects slash switches", async (mode) => {
		await writeFile(config, '{"enabled":true}');
		const h = await start({ mode, binding: "headless" });
		await h.session.prompt("/sandbox off");
		expect(switches(h)).toEqual([{ enabled: true, source: "default", platform: process.platform, configured: true }]);
		expect(await check(h)).toMatchObject({ block: true, reason: expect.stringContaining("Processes") });
		expect(h.errors).toEqual([]);
	});

	it("pins the selected global default through reload and resume and reads changes only for new roots", async () => {
		await writeFile(config, '{"enabled":false}');
		const h = await start();
		await h.session.prompt("persist");
		const file = h.session.sessionFile!;
		const original = [{ enabled: false, source: "default", platform: process.platform, configured: true }];
		expect(switches(h)).toEqual(original);
		await writeFile(config, '{"enabled":true}');
		await h.session.reload();
		expect(await check(h)).toBeUndefined();
		expect(switches(h)).toEqual(original);
		await h.dispose();
		const resumed = await start({ sessionManager: SessionManager.open(file, fixture.sessionDir) });
		await resumed.session.prompt("/sandbox status");
		expect(resumed.notes.at(-1)).toMatch(/off.*default.*sandbox\.json/);
		expect(switches(resumed)).toEqual(original);
		await resumed.runtime.newSession();
		expect(switches(resumed)).toEqual([{ enabled: true, source: "default", platform: process.platform, configured: true }]);
		await resumed.runtime.session.prompt("/sandbox off");
		expect(switches(resumed).at(-1)).toEqual({ enabled: false, source: "user", platform: process.platform });
		expect(await readFile(config, "utf8")).toBe('{"enabled":true}');
		expect([...h.errors, ...resumed.errors]).toEqual([]);
	});

	it("retains legacy false without guessing its source and children follow the parent even with invalid global config", async () => {
		await writeFile(config, "invalid");
		const root = await start({ sandbox: false });
		await root.session.prompt("/sandbox status");
		expect(root.notes.at(-1)).toMatch(/off.*legacy.*unknown/);
		expect(switches(root)).toEqual([{ enabled: false }]);
		const manager = SessionManager.inMemory(fixture.projectCwd);
		manager.appendCustomEntry(SESSION_LINK_TYPE, { parentSessionId: root.session.sessionId, parentSessionFile: root.session.sessionFile });
		const child = await start({ sessionManager: manager });
		expect(switches(child)).toEqual([]);
		expect(await check(child)).toBeUndefined();
		await root.session.prompt("/sandbox on");
		expect(await check(child)).toMatchObject({ block: true, reason: expect.stringContaining("Processes") });
		expect([...root.errors, ...child.errors]).toEqual([]);
	});

	it("blocks an invalid global setting without saving a fallback, and permits repair by reload or explicit user switch", async () => {
		await writeFile(config, "private malformed value");
		const h = await start();
		expect(switches(h)).toEqual([]);
		expect(await check(h)).toMatchObject({ block: true, reason: expect.stringMatching(/sandbox\.json.*enabled.*reload/) });
		await h.session.prompt("/sandbox status");
		expect(h.notes.at(-1)).toMatch(/blocked.*sandbox\.json.*\/sandbox on.*\/sandbox off/i);
		expect(h.notes.join()).not.toContain("private malformed value");
		await h.session.prompt("continue");
		expect(h.session.sessionManager.getEntries()).toContainEqual(expect.objectContaining({
			type: "custom_message", customType: SANDBOX_ENTRY, display: false, content: expect.stringContaining("blocked"),
		}));
		const another = await start();
		await another.session.prompt("/sandbox off");
		expect(await check(another)).toBeUndefined();
		expect(switches(another)).toEqual([{ enabled: false, source: "user", platform: process.platform }]);
		expect(await readFile(config, "utf8")).toBe("private malformed value");
		await writeFile(config, '{"enabled":true}');
		await h.session.reload();
		expect(switches(h)).toEqual([{ enabled: true, source: "default", platform: process.platform, configured: true }]);
		expect(await check(h)).toMatchObject({ block: true, reason: expect.stringContaining("Processes") });
		expect([...h.errors, ...another.errors]).toEqual([]);
	});

	it("keeps an unresolved default blocked on fork until the global file is repaired", async () => {
		await writeFile(config, "invalid");
		const h = await start();
		await h.session.prompt("persist");
		await h.runtime.fork(h.session.sessionManager.getLeafId()!, { position: "at" });
		expect(switches(h)).toEqual([]);
		expect(await check(h)).toMatchObject({ block: true, reason: expect.stringContaining("sandbox.json") });
		await writeFile(config, '{"enabled":false}');
		await h.runtime.session.reload();
		expect(await check(h)).toBeUndefined();
		expect(h.errors).toEqual([]);
	});

	it("rejects wrong types and non-file configurations on every platform", async () => {
		for (const value of [null, false, [], {}, { enabled: "false" }, { enabled: 1 }]) {
			await writeFile(config, JSON.stringify(value));
			for (const platform of ["linux", "win32"] as const) {
				expect(sandboxDefault(platform)).toMatchObject({ failure: expect.stringContaining("sandbox.json") });
			}
		}
		await unlink(config);
		await symlink(join(fixture.projectCwd, "missing"), config);
		expect(sandboxDefault("linux")).toMatchObject({ failure: expect.stringContaining("sandbox.json") });
	});
});
