import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SANDBOX_EVENT, type GroupHold, type SandboxAuthority, type SandboxOperation, type SandboxRequest } from "../../../sandbox-contract.ts";
import { groupAlive } from "../../src/core/group.ts";
import { registerProcesses } from "../../src/extension.ts";
import { createProcessManager } from "../../src/manager.ts";
import * as backend from "../../src/sandbox/backend.ts";
import { foregroundFactory } from "../../src/sandbox/foreground.ts";
import { sharedState } from "../../src/state.ts";
import { ACTIONS, processLabel } from "../../src/ui.ts";
import { createCtx, createPi, resetShared } from "../facade/fakes.ts";

const hooks = Symbol.for("pi-extensions.child-session-hooks");
const global = globalThis as { [hooks]?: Set<{ name: string; extensionFactory: ExtensionFactory }> };
const published = () => [...(global[hooks] ?? [])].filter((hook) => hook.name === "processes-sandbox");
let root: string, cwd: string;
const cleanup: Array<() => Promise<unknown>> = [];

beforeEach(() => {
	resetShared();
	root = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-sandbox-adapter-")));
	cwd = join(root, "project");
	mkdirSync(cwd);
	vi.spyOn(backend, "probe").mockResolvedValue(undefined);
	vi.spyOn(backend, "prepare").mockImplementation((_policy, launch) => ({ ...launch, env: { ...launch.env, PREPARED: "yes" } }));
});

afterEach(async () => {
	for (const dispose of cleanup.splice(0).reverse()) await dispose();
	await sharedState().manager?.shutdown();
	resetShared();
	vi.restoreAllMocks();
	rmSync(root, { recursive: true, force: true });
});

async function runtime(factory?: ExtensionFactory) {
	const pi = createPi(), ctx = createCtx("notify-owner", { cwd });
	const calls: SandboxOperation[] = [];
	const started = vi.fn(async (_pid: number) => {});
	const finish = vi.fn<GroupHold["finish"]>(async () => {});
	const authority: SandboxAuthority = {
		owner: "verified-owner", required: () => true,
		async authorize(operation) {
			calls.push(operation);
			return {
				policy: { writableDirectories: [cwd], writableFiles: [], fixed: [cwd], readOnly: [] },
				async commit(spawn) { return spawn({ started, finish }); },
			};
		},
	};
	pi.bus.on(SANDBOX_EVENT, (data) => {
		const request = data as SandboxRequest;
		if (request.target === "workspace" && request.session === ctx.sessionManager) request.reply(authority);
	});
	if (factory) await factory(pi.api);
	else {
		sharedState().manager ??= createProcessManager({ stateDir: join(root, "state"), shell: { shell: "/bin/sh", args: ["-c"] } });
		registerProcesses(pi.api, () => { throw new Error("expected reuse"); });
	}
	await pi.fire("session_start", { reason: "startup" }, ctx);
	const close = async () => pi.fire("session_shutdown", { reason: "reload" }, ctx);
	cleanup.push(close);
	const run = (name: string, params: unknown, signal?: AbortSignal) => pi.tools.get(name)!.execute("call", params, signal, undefined, ctx);
	return { pi, ctx, calls, authority, started, finish, run, close };
}

describe("sandbox tool paths", () => {
	it("publishes exactly one hook while any full Processes is live, across reload and child shutdown", async () => {
		const parent = await runtime();
		const child = await runtime();
		expect(published()).toHaveLength(1);
		const filtered = await runtime(published()[0]!.extensionFactory);
		expect([...filtered.pi.tools.keys()]).toEqual(["bash"]);
		await parent.close();
		expect(published()).toHaveLength(1);
		const replacement = await runtime();
		await child.close();
		expect(published()).toHaveLength(1);
		await replacement.close();
		expect(published()).toHaveLength(0);
	});

	it("authorizes the final command for start and both restart routes, keeping the Pi notification owner", async () => {
		const { pi, ctx, calls, run, started, finish } = await runtime();
		const command = "sleep 30";
		const { process: first } = (await run("process_start", { name: "dev", command })).details;
		expect(first.owner).toBe("notify-owner");
		const { process: second } = (await run("process_restart", { name: "dev" })).details;
		ctx.ui.select.mockResolvedValueOnce(processLabel(second)).mockResolvedValueOnce(ACTIONS.restart);
		await pi.commands.get("ps")!.handler("", ctx);
		expect(calls).toEqual(["start", "restart", "restart"].map((kind) => ({ kind, command, cwd })));
		expect(started).toHaveBeenCalledTimes(3);
		expect(finish.mock.calls).toEqual([["gone"], ["gone"]]);
		await run("process_stop", { name: "dev" });
		expect(finish).toHaveBeenCalledTimes(3);
	});

	it("promotes the originally authorized Bash group without a second spawn or authorization", async () => {
		const { calls, run, started, finish } = await runtime();
		const command = 'echo "$PREPARED http://127.0.0.1:9999/"; sleep 30';
		const result = await run("bash", { command });
		expect(result.structuredContent.output).toContain("yes");
		const managed = sharedState().manager!.get(result.structuredContent.process_id);
		expect(managed).toMatchObject({ owner: "notify-owner", attached: false, pid: started.mock.calls[0]![0] });
		expect(calls).toEqual([{ kind: "bash", command, cwd }]);
		expect(finish).not.toHaveBeenCalled();
		await run("process_stop", { name: managed.id });
		expect(finish.mock.calls).toEqual([["gone"]]);
	}, 10_000);
});

describe("unmanaged child Bash", () => {
	it("preserves shell settings, output and status, and holds through the entire group", async () => {
		const { pi, run, started, finish, calls } = await runtime(foregroundFactory);
		pi.api.getSettings = () => ({ shellCommandPrefix: "export CHILD_SETTING=kept" });
		finish.mockImplementation(async () => { expect(groupAlive(started.mock.calls[0]![0])).toBe(false); });
		const command = 'echo "$PREPARED $PI_SESSION_ID $CHILD_SETTING"; echo err >&2; sleep 30 >/dev/null 2>&1 & exit 7';
		const result = await run("bash", { command, timeout: 3 });
		expect(result.isError).toBe(true);
		expect(result.structuredContent).toMatchObject({ exit_code: 7, output: expect.stringContaining("yes notify-owner kept") });
		expect(result.structuredContent.output).toContain("err");
		expect(calls).toEqual([{ kind: "bash", command: `export CHILD_SETTING=kept\n${command}`, cwd }]);
		expect(started).toHaveBeenCalledTimes(1);
		expect(finish.mock.calls).toEqual([["gone"]]);
		expect(sharedState().manager).toBeUndefined();
	});

	it("uses Pi's built-in local operations when off", async () => {
		const { authority, run, calls, started } = await runtime(foregroundFactory);
		authority.required = () => false;
		const result = await run("bash", { command: 'echo "$PI_SESSION_ID"; exit 6' });
		expect(result.structuredContent).toMatchObject({ exit_code: 6, output: expect.stringContaining("notify-owner") });
		expect(calls).toEqual([]);
		expect(started).not.toHaveBeenCalled();
		expect(backend.probe).not.toHaveBeenCalled();
	});

	it.each(["abort", "timeout", "shutdown"])("ends the group on %s and settles its hold", async (reason) => {
		const { run, started, finish, close } = await runtime(foregroundFactory);
		const controller = new AbortController();
		const pending = run("bash", { command: "sleep 30", timeout: reason === "timeout" ? 0.2 : 5 }, controller.signal);
		const rejected = expect(pending).rejects.toThrow(reason === "timeout" ? /timed out/ : /aborted/);
		await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(1));
		if (reason === "abort") controller.abort();
		if (reason === "shutdown") await close();
		await rejected;
		expect(finish.mock.calls).toEqual([["gone"]]);
		expect(groupAlive(started.mock.calls[0]![0])).toBe(false);
	});

	it.each([true, false])("runs a command with timeout 0 to its end, sandbox on: %s", async (on) => {
		const { authority, run, calls } = await runtime(foregroundFactory);
		authority.required = () => on;
		const result = await run("bash", { command: "sleep 0.2; echo finished", timeout: 0 });
		expect(result.structuredContent).toMatchObject({ exit_code: 0, output: expect.stringContaining("finished") });
		expect(calls).toHaveLength(on ? 1 : 0);
	});

	it.each([
		[-1, "expected a positive number of seconds"],
		[3_600_000, "timeout is in seconds and must be at most 2147483.647, got 3600000."],
	])("rejects a timeout of %s before asking for authorization", async (timeout, message) => {
		const { run, calls, started } = await runtime(foregroundFactory);
		await expect(run("bash", { command: "sleep 30", timeout })).rejects.toThrow(message);
		expect(calls).toEqual([]);
		expect(started).not.toHaveBeenCalled();
	});

	it("rolls back a failed spawn and never tries the local shell outside protection", async () => {
		const { run, started, finish } = await runtime(foregroundFactory);
		vi.mocked(backend.prepare).mockImplementation((_policy, launch) => ({ ...launch, file: join(root, "missing") }));
		await expect(run("bash", { command: "exit 0" })).rejects.toThrow(/ENOENT/);
		expect(started).not.toHaveBeenCalled();
		expect(finish.mock.calls).toEqual([["not-started"]]);
	});
});

it.runIf(process.platform === "darwin" && process.env.PI_SANDBOX !== "seatbelt")("enforces the native profile through both Bash paths", async () => {
	vi.restoreAllMocks();
	writeFileSync(join(root, "outside"), "untouched");
	for (const factory of [foregroundFactory, undefined]) {
		const { run } = await runtime(factory);
		const result = await run("bash", { command: "echo inside > ok; /bin/sh -c 'echo bad > ../outside'", timeout: 5 });
		expect(result.isError).toBe(true);
		expect(result.structuredContent.exit_code).not.toBe(0);
		expect(readFileSync(join(cwd, "ok"), "utf8")).toBe("inside\n");
		expect(readFileSync(join(root, "outside"), "utf8")).toBe("untouched");
	}
});
