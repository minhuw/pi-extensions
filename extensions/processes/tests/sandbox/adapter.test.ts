import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	SANDBOX_ENTRY, SANDBOX_EVENT, type SandboxAuthority, type SandboxExecutor, type SandboxOperation,
	type SandboxPolicy, type SandboxRequest, type ShellLaunch,
} from "../../../sandbox-contract.ts";
import { registerProcesses } from "../../src/extension.ts";
import { bindSandbox } from "../../src/sandbox/adapter.ts";
import * as backend from "../../src/sandbox/backend.ts";
import { sharedState } from "../../src/state.ts";
import { ACTIONS, processLabel } from "../../src/ui.ts";
import { createBus, createCtx, createPi, FakeManager, info, resetShared, type FakePi } from "../facade/fakes.ts";

const operation: SandboxOperation = { kind: "bash", command: "echo hi", cwd: process.cwd() };
const shell: ShellLaunch = { file: "/bin/sh", args: ["-c", operation.command], env: {} };
const policy: SandboxPolicy = { writableDirectories: ["/a", "/b"], writableFiles: [], fixed: [], readOnly: [] };

function workspace(pi: FakePi, session: object, authority: SandboxAuthority) {
	return pi.bus.on(SANDBOX_EVENT, (data) => {
		const request = data as SandboxRequest;
		if (request.target === "workspace" && request.session === session) request.reply(authority);
	});
}

function executors(pi: FakePi, session: object) {
	const replies: SandboxExecutor[] = [];
	pi.bus.emit(SANDBOX_EVENT, { target: "processes", session, reply: (value) => replies.push(value) } satisfies SandboxRequest);
	return replies;
}

function makeAuthority(): SandboxAuthority {
	return {
		owner: "verified-owner",
		required: () => true,
		async authorize() { return { policy, async commit(spawn) { return spawn(); } }; },
	};
}

function setup() {
	const pi = createPi();
	const ctx = createCtx("pi-session");
	const authority = makeAuthority();
	const remove = workspace(pi, ctx.sessionManager, authority);
	const manager = Object.assign(new FakeManager(), { sandboxVersion: 1 as const });
	const binding = bindSandbox(pi.api.events, ctx.sessionManager, () => manager);
	const prepare = (signal?: AbortSignal) => binding.gate(ctx, signal).prepare(operation, shell);
	return { pi, ctx, authority, remove, manager, binding, prepare };
}

beforeEach(() => {
	resetShared();
	vi.spyOn(backend, "probe").mockResolvedValue(undefined);
	vi.spyOn(backend, "prepare").mockImplementation((_policy, launch) => ({ ...launch, file: "/fake/sandbox" }));
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	resetShared();
});

describe("Processes sandbox activation", () => {
	it("answers only for the actual session object on a shared bus and probes lazily once per activation", async () => {
		const bus = createBus();
		const a = createPi(bus), b = createPi(bus);
		const first = createCtx("same-id"), second = createCtx("same-id");
		const manager = Object.assign(new FakeManager(), { sandboxVersion: 1 as const });
		manager.processes = [info({ name: "live" }), info({ name: "already-finished", status: "stopped" })];
		const getManager = vi.fn(() => manager);
		const managed = bindSandbox(a.api.events, first.sessionManager, getManager);
		const child = bindSandbox(b.api.events, second.sessionManager);
		expect(getManager).not.toHaveBeenCalled();
		expect(executors(a, createCtx("same-id").sessionManager)).toEqual([]);
		const replies = executors(b, first.sessionManager);
		expect(replies).toHaveLength(1);
		const executor = replies[0]!;
		expect(executors(a, first.sessionManager)[0]).toBe(executor);
		expect(executor.running()).toEqual([expect.stringMatching(/live.*session-a/)]);
		expect(backend.probe).not.toHaveBeenCalled();
		await Promise.all([executor.probe(), executor.probe()]);
		expect(backend.probe).toHaveBeenCalledTimes(1);
		managed.close();
		expect(executors(a, first.sessionManager)).toEqual([]);
		await expect(executor.probe()).rejects.toThrow(/no longer active/);
		const foreground = executors(a, second.sessionManager)[0]!;
		expect(foreground.running()).toEqual([]);
		await foreground.probe();
		expect(backend.probe).toHaveBeenCalledTimes(2);
		child.close();
	});

	it("accepts standalone installations, but never loses a paired session on reload", async () => {
		const pi = createPi(), ctx = createCtx("same-id");
		const standalone = bindSandbox(pi.api.events, ctx.sessionManager);
		const direct = await standalone.gate(ctx).prepare(operation, shell);
		expect(direct.launch).toBe(shell);
		await expect(direct.commit(() => "ran")).resolves.toBe("ran");
		expect(backend.probe).not.toHaveBeenCalled();
		const authority = makeAuthority();
		authority.required = () => false;
		const remove = workspace(pi, ctx.sessionManager, authority);
		expect(standalone.gate(ctx).owner).toBe(authority.owner);
		standalone.close();
		remove();
		const after = bindSandbox(pi.api.events, ctx.sessionManager);
		expect(() => after.gate(ctx)).toThrow(/unavailable/);
	});

	it.each([{ enabled: true }, {}, { enabled: "false" }])("blocks missing or asynchronous replies with persisted state %o", (data) => {
		const pi = createPi();
		const ctx = createCtx("protected", { sessionManager: {
			getSessionId: () => "protected", getEntries: () => [{ type: "custom", customType: SANDBOX_ENTRY, data }],
		} });
		const authority = makeAuthority();
		pi.bus.on(SANDBOX_EVENT, (value) => {
			const request = value as SandboxRequest;
			if (request.target === "workspace") queueMicrotask(() => request.reply(authority));
		});
		const binding = bindSandbox(pi.api.events, ctx.sessionManager);
		expect(() => binding.gate(ctx)).toThrow(/unavailable/);
	});

	it("prepares the final operation independently and keys reuse on effective mode and policy", async () => {
		const { authority, prepare, binding, ctx } = setup();
		const authorize = vi.spyOn(authority, "authorize");
		expect(binding.gate(ctx).owner).toBe("verified-owner");
		const first = await prepare();
		expect(first.launch.file).toBe("/fake/sandbox");
		expect(backend.prepare).toHaveBeenCalledWith(policy, shell);
		expect(authorize).toHaveBeenCalledWith(operation);
		const permit = await authority.authorize(operation);
		authority.authorize = async () => ({ ...permit, policy: { ...policy, writableDirectories: ["/b", "/a"] } });
		expect((await prepare()).key).toBe(first.key);
		authority.authorize = async () => ({ ...permit, policy: { ...policy, fixed: ["/a"] } });
		expect((await prepare()).key).not.toBe(first.key);
		authority.required = () => false;
		const off = await prepare();
		expect(off.key).not.toBe(first.key);
		expect(off.launch).toBe(shell);
		expect(backend.probe).toHaveBeenCalledTimes(1);
	});

	it("rejects duplicate answers, unchanged ids with different objects, and an authority replaced mid-activation", async () => {
		const { pi, ctx, authority, remove, binding, prepare } = setup();
		const prepared = await prepare();
		const spawn = vi.fn();
		const duplicate = workspace(pi, ctx.sessionManager, authority);
		await expect(prepared.commit(spawn)).rejects.toThrow(/Multiple/);
		duplicate();
		expect(() => binding.gate(createCtx("pi-session"))).toThrow(/does not match/);
		remove();
		workspace(pi, ctx.sessionManager, { ...authority });
		expect(() => binding.gate(ctx)).toThrow(/changed/);
		expect(spawn).not.toHaveBeenCalled();
	});

	it("blocks a duplicate Processes executor that appears while a restart waits to commit", async () => {
		const { pi, ctx, prepare } = setup();
		const pending = await prepare();
		const duplicate = bindSandbox(pi.api.events, ctx.sessionManager);
		const spawn = vi.fn();
		await expect(pending.commit(spawn)).rejects.toThrow(/ambiguous Processes/);
		expect(spawn).not.toHaveBeenCalled();
		duplicate.close();
	});

	it("rechecks the off mode at commit, including the closure of the original binding", async () => {
		const { authority, prepare, binding } = setup();
		const spawn = vi.fn();
		authority.required = () => false;
		const direct = await prepare();
		authority.required = () => true;
		await expect(direct.commit(spawn)).rejects.toThrow(/mode/);
		authority.required = () => false;
		binding.close();
		await expect(direct.commit(spawn)).rejects.toThrow(/no longer active/);
		expect(spawn).not.toHaveBeenCalled();
	});

	it("fails before stopping on preflight errors or cancellation, and rechecks under the commit lock", async () => {
		const { prepare, authority, manager } = setup();
		vi.mocked(backend.probe).mockRejectedValueOnce(new Error("probe failed"));
		await expect(prepare()).rejects.toThrow(/probe failed/);
		expect(backend.prepare).not.toHaveBeenCalled();
		const controller = new AbortController();
		authority.authorize = async () => {
			controller.abort();
			return { policy, async commit(spawn) { return spawn(); } };
		};
		await expect(prepare(controller.signal)).rejects.toThrow(/aborted/);
		const spawn = vi.fn();
		authority.authorize = async () => ({ policy, async commit(run) {
			Reflect.deleteProperty(manager, "sandboxVersion");
			return run();
		} });
		const prepared = await prepare();
		await expect(prepared.commit(spawn)).rejects.toThrow(/Restart Pi/);
		expect(spawn).not.toHaveBeenCalled();
	});

	it("blocks without a fallback when the backend is unavailable, naming the cause and both ways out", async () => {
		const { pi, ctx, prepare } = setup();
		vi.stubEnv("PI_CODING_AGENT_DIR", "/agent-dir");
		vi.mocked(backend.probe).mockRejectedValue(new Error("Linux Bubblewrap requires an executable /usr/bin/bwrap."));
		const reason = /^Linux Bubblewrap requires an executable \/usr\/bin\/bwrap\.\n.*\/sandbox off .*\{"enabled": false\} in \/agent-dir\/sandbox\.json .*headless and child sessions/;
		await expect(prepare()).rejects.toThrow(reason);
		await expect(executors(pi, ctx.sessionManager)[0]!.probe()).rejects.toThrow(reason);
		expect(backend.prepare).not.toHaveBeenCalled();
	});

	it("keeps an old manager's list available and blocks all four protected launch paths before dispatch", async () => {
		const { pi, ctx, binding } = setup();
		binding.close();
		const manager = new FakeManager();
		manager.processes = [info()];
		const restart = vi.spyOn(manager, "restart");
		sharedState().manager = manager;
		registerProcesses(pi.api, () => { throw new Error("must reuse live manager"); });
		await pi.fire("session_start", { reason: "reload" }, ctx);
		try {
			const tool = (name: string) => pi.tools.get(name)!.execute("call", { name: "dev", command: "echo hi" }, undefined, undefined, ctx);
			expect((await tool("process_list")).details.processes).toHaveLength(1);
			await expect(executors(pi, ctx.sessionManager)[0]!.probe()).rejects.toThrow(/Restart Pi/);
			for (const name of ["bash", "process_start", "process_restart"]) await expect(tool(name)).rejects.toThrow(/Restart Pi/);
			ctx.ui.select.mockResolvedValueOnce(processLabel(manager.processes[0]!)).mockResolvedValueOnce(ACTIONS.restart);
			await expect(pi.commands.get("ps")!.handler("", ctx)).rejects.toThrow(/Restart Pi/);
			expect(manager.starts).toHaveLength(0);
			expect(restart).not.toHaveBeenCalled();
		} finally {
			await pi.fire("session_shutdown", { reason: "quit" }, ctx);
		}
	});
});
