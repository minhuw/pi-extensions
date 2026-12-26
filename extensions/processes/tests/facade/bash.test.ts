// The bash override against a real process manager: foreground results, timeout and abort, and every promotion path.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getShellConfig } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GroupHold } from "../../../sandbox-contract.ts";
import { registerBash, type BashTiming } from "../../src/bash.ts";
import { registerProcesses } from "../../src/extension.ts";
import { createProcessManager } from "../../src/manager.ts";
import { createNotifier } from "../../src/notify.ts";
import type { ManagerOptions, ProcessEvent, ProcessInfo, ProcessManager } from "../../src/types.ts";
import { createCtx, createPi, FakeManager, resetShared, testGate } from "./fakes.ts";

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
	const sdk = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
	return { ...sdk, getShellConfig: vi.fn(sdk.getShellConfig) };
});

const NODE = JSON.stringify(process.execPath);
const LISTENING = `${NODE} -e 'require("http").createServer((q,r)=>r.end("ok")).listen(0,"127.0.0.1",function(){console.log("Local: http://127.0.0.1:"+this.address().port+"/")})'`;
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function setup(timing: Partial<BashTiming> = {}, child = false, gateFor?: ReturnType<typeof testGate>, mode: "tui" | "rpc" | "print" | "json" = "tui") {
	const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "processes-bash-")));
	cleanups.push(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const manager: ProcessManager = createProcessManager({ stateDir: path.join(cwd, "state"), shell: { shell: "/bin/sh", args: ["-c"] } });
	cleanups.push(() => manager.shutdown());
	const events: ProcessEvent[] = [];
	manager.subscribe((event) => events.push(event));
	const pi = createPi();
	const ctx = createCtx("session-a", { cwd, mode });
	registerBash(pi.api, () => manager, gateFor ?? testGate(pi, ctx, manager), () => child, { promoteAfterMs: 60_000, urlSettleMs: 200, inputMinRunMs: 0, ...timing });
	const bash = (params: { command: string; timeout?: number }, signal?: AbortSignal) => pi.tools.get("bash")!.execute("call-1", params, signal, undefined, ctx);
	return { manager, events, pi, ctx, cwd, bash };
}

const text = (result: { content: { type: string; text?: string }[] }) => result.content.map((part) => part.text ?? "").join("");

describe("bash override", () => {
	it("runs a command in the foreground and leaves no record", async () => {
		const { manager, bash } = setup();
		const result = await bash({ command: "echo hi; echo err >&2" });
		expect(text(result)).toContain("hi");
		expect(text(result)).toContain("err");
		expect(result.structuredContent.exit_code).toBe(0);
		expect(manager.list()).toEqual([]);
	});

	it("reports a nonzero exit as an error, like Pi's bash", async () => {
		const { bash } = setup();
		const result = await bash({ command: "echo out; exit 3" });
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("Command exited with code 3");
	});

	it("kills the command on an explicit timeout", async () => {
		const { manager, bash } = setup({ promoteAfterMs: 100 });
		await expect(bash({ command: "sleep 30", timeout: 1 })).rejects.toThrow("Command timed out after 1 seconds");
		expect(manager.list()).toEqual([]);
	});

	it("rejects a timeout above Node's timer limit without starting a process", async () => {
		const { manager, events, bash } = setup();
		await expect(bash({ command: "sleep 30", timeout: 3_600_000 })).rejects.toThrow("timeout is in seconds and must be at most 2147483.647, got 3600000.");
		expect(events).toEqual([]);
		expect(manager.list()).toEqual([]);
	});

	it("runs a command with the largest allowed timeout", async () => {
		const { bash } = setup();
		// Runs past START_SETTLE_MS so the timeout timer is set while the command is still running.
		const result = await bash({ command: "sleep 0.4; echo done", timeout: 2_147_483.647 });
		expect(text(result)).toContain("done");
		expect(result.structuredContent.exit_code).toBe(0);
	});

	it("kills the process group on abort", async () => {
		const { manager, cwd, bash } = setup();
		const controller = new AbortController();
		const pending = bash({ command: `sleep 30 & echo $! > ${cwd}/child; wait` }, controller.signal);
		await sleep(400);
		const child = Number(fs.readFileSync(path.join(cwd, "child"), "utf8"));
		controller.abort();
		await expect(pending).rejects.toThrow("Command aborted");
		expect(() => process.kill(child, 0)).toThrow();
		expect(manager.list()).toEqual([]);
	});

	it("moves a command without a timeout to the background after promoteAfterMs", async () => {
		const { manager, events, bash } = setup({ promoteAfterMs: 300 });
		const result = await bash({ command: "echo started; sleep 1; echo done" });
		expect(text(result)).toContain("started");
		expect(text(result)).toMatch(/moved to the background as process echo \(p_[0-9a-f]+\) because it was still running after 0s/);
		expect(result.isError).toBe(false);
		expect(result.structuredContent.exit_code).toBeUndefined();
		const [process] = manager.list();
		expect(process).toMatchObject({ attached: false, status: "running", owner: "session-a" });
		expect(result.structuredContent.process_id).toBe(process!.id);
		await sleep(1200);
		const exit = events.find((event) => event.type === "exit");
		expect(exit?.process).toMatchObject({ id: process!.id, attached: false, exitCode: 0 });
	});

	it("keeps a child session's command in the foreground past promoteAfterMs and returns its exit code", async () => {
		const { manager, events, bash } = setup({ promoteAfterMs: 100 }, true);
		const result = await bash({ command: "echo started; sleep 1; echo done; exit 3" });
		expect(text(result)).toContain("done");
		expect(text(result)).not.toContain("moved to the background");
		expect(result.isError).toBe(true);
		expect(result.structuredContent.exit_code).toBe(3);
		expect(events.find((event) => event.type === "exit")?.process).toMatchObject({ attached: true, exitCode: 3 });
		expect(manager.list()).toEqual([]);
	});

	it("kills a child session's command on an explicit timeout", async () => {
		const { manager, bash } = setup({ promoteAfterMs: 100 }, true);
		await expect(bash({ command: "echo started; sleep 30", timeout: 1 })).rejects.toThrow("Command timed out after 1 seconds");
		expect(manager.list()).toEqual([]);
	});

	it("never promotes a command that starts with sleep", async () => {
		const { bash } = setup({ promoteAfterMs: 100 });
		const result = await bash({ command: "sleep 0.5; echo woke" });
		expect(text(result)).toContain("woke");
		expect(result.structuredContent.exit_code).toBe(0);
	});

	it.each([["top-level", false], ["child", true]])("moves a %s session's server to the background once it prints a local URL and stays up", async (_kind, child) => {
		const { manager, bash } = setup({}, child);
		const server = `${NODE} -e 'require("http").createServer((q,r)=>r.end("ok")).listen(0,"127.0.0.1",function(){console.log("Local: http://127.0.0.1:"+this.address().port+"/")})'`;
		const result = await bash({ command: server });
		expect(text(result)).toMatch(/because it printed http:\/\/127\.0\.0\.1:\d+\/ and kept running/);
		const [process] = manager.list();
		expect(process).toMatchObject({ attached: false, status: "running" });
		const response = await fetch(process!.urls[0]!);
		expect(await response.text()).toBe("ok");
	});

	it.each([["top-level", false], ["child", true]])("moves a %s session's running commands to the background when the user sends a message", async (_kind, child) => {
		const { pi, ctx, manager, bash } = setup({}, child);
		const pending = bash({ command: "sleep 30" });
		await sleep(300);
		expect(await pi.fire("input", { type: "input", text: "hi", source: "extension", streamingBehavior: "steer" }, ctx)).toEqual([{ action: "continue" }]);
		await sleep(100);
		expect(manager.list()[0]).toMatchObject({ attached: true });
		await pi.fire("input", { type: "input", text: "hi", source: "interactive", streamingBehavior: "steer" }, ctx);
		const result = await pending;
		expect(text(result)).toContain("because the user sent a new message");
		expect(manager.list()[0]).toMatchObject({ attached: false, status: "running" });
	});

	it.each(["print", "json"] as const)("keeps a %s session's command in the foreground past promoteAfterMs and returns its exit code", async (mode) => {
		const { manager, events, bash } = setup({ promoteAfterMs: 100 }, false, undefined, mode);
		const result = await bash({ command: "echo started; sleep 1; echo done; exit 3" });
		expect(text(result)).toContain("done");
		expect(text(result)).not.toContain("moved to the background");
		expect(result.isError).toBe(true);
		expect(result.structuredContent.exit_code).toBe(3);
		expect(events.find((event) => event.type === "exit")?.process).toMatchObject({ attached: true, exitCode: 3 });
		expect(manager.list()).toEqual([]);
	});

	it.each(["print", "json"] as const)("keeps a %s session's command attached after it prints a local URL and returns its exit code", async (mode) => {
		const { manager, bash } = setup({ urlSettleMs: 50 }, false, undefined, mode);
		const server = `${NODE} -e 'const s=require("http").createServer((q,r)=>r.end("ok")).listen(0,"127.0.0.1",function(){console.log("Local: http://127.0.0.1:"+this.address().port+"/");setTimeout(()=>process.exit(0),400)})'`;
		const result = await bash({ command: server });
		expect(text(result)).toMatch(/http:\/\/127\.0\.0\.1:\d+\//);
		expect(text(result)).not.toContain("moved to the background");
		expect(result.structuredContent.exit_code).toBe(0);
		expect(manager.list()).toEqual([]);
	});

	it.each(["print", "json"] as const)("kills a %s session's command on an explicit timeout even after it prints a local URL", async (mode) => {
		const { manager, bash } = setup({ urlSettleMs: 50 }, false, undefined, mode);
		await expect(bash({ command: LISTENING, timeout: 1 })).rejects.toThrow("Command timed out after 1 seconds");
		expect(manager.list()).toEqual([]);
	});

	it.each(["print", "json"] as const)("keeps a %s session's command attached when the user sends a message", async (mode) => {
		const { pi, ctx, manager, bash } = setup({}, false, undefined, mode);
		const pending = bash({ command: "echo started; sleep 1; echo done; exit 4" });
		await vi.waitFor(() => expect(manager.list()[0]).toMatchObject({ attached: true, status: "running" }));
		await pi.fire("input", { type: "input", text: "hi", source: "interactive", streamingBehavior: "steer" }, ctx);
		expect(manager.list()[0]).toMatchObject({ attached: true, status: "running" });
		const result = await pending;
		expect(text(result)).toContain("done");
		expect(text(result)).not.toContain("moved to the background");
		expect(result.isError).toBe(true);
		expect(result.structuredContent.exit_code).toBe(4);
		expect(manager.list()).toEqual([]);
	});

	it.each(["print", "json"] as const)("still moves a child %s session's server to the background once it prints a local URL", async (mode) => {
		const { manager, bash } = setup({}, true, undefined, mode);
		const result = await bash({ command: LISTENING });
		expect(text(result)).toMatch(/because it printed http:\/\/127\.0\.0\.1:\d+\/ and kept running/);
		expect(manager.list()[0]).toMatchObject({ attached: false, status: "running" });
	});

	/** Fires the deadline of the next bash call by hand; every other timer stays real. */
	function captureDeadline(): { timeout: number; fire(): void } {
		const real = globalThis.setTimeout;
		const deadline = { timeout: 4_321, fire: () => expect.fail("bash set no deadline") as void };
		const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay?: number, ...rest: unknown[]) => {
			if (delay !== deadline.timeout * 1000) return real(callback, delay, ...rest);
			deadline.fire = callback;
			return real(() => {}, 0);
		}) as never);
		cleanups.push(() => spy.mockRestore());
		return deadline;
	}

	/** A gate that records how the workspace hold of each launched group ends. */
	function holdingGate() {
		const finishes: string[] = [];
		const hold: GroupHold = { started: async () => {}, finish: async (outcome) => void finishes.push(outcome) };
		const gate = { owner: "session-a", prepare: async (_operation: unknown, launch: never) => ({ key: "held", launch, commit: async (spawn: (hold: GroupHold) => never) => spawn(hold) }) };
		return { finishes, gate: gate as unknown as ReturnType<ReturnType<typeof testGate>> };
	}

	/** Runs a command that `trigger` moves to the background, and returns ways to end it early. */
	async function promote(trigger: "URL" | "input") {
		const { finishes, gate } = holdingGate();
		const { manager, events, pi, ctx, cwd, bash } = setup({ urlSettleMs: 20 }, false, () => gate);
		const notifier = createNotifier(pi.api, ctx as never, "session-a");
		manager.subscribe((event) => notifier.handle(event));
		const controller = new AbortController();
		const deadline = captureDeadline();
		const pending = bash({ command: `sleep 30 & echo $! > ${cwd}/child; ${trigger === "URL" ? "echo http://127.0.0.1:9/;" : ""} wait`, timeout: deadline.timeout }, controller.signal);
		await vi.waitFor(async () => {
			if (trigger === "input") await pi.fire("input", { type: "input", text: "hi", source: "interactive", streamingBehavior: "steer" }, ctx);
			expect(manager.list()[0]).toMatchObject({ attached: false });
		}, 5_000);
		expect(text(await pending)).toContain(trigger === "URL" ? "because it printed" : "because the user sent a new message");
		const child = await vi.waitFor(() => {
			const pid = Number(fs.readFileSync(path.join(cwd, "child"), "utf8"));
			expect(pid).toBeGreaterThan(0);
			return pid;
		}, 5_000);
		const exits = () => events.filter((event) => event.type === "exit");
		const end = { timeout: () => deadline.fire(), abort: () => controller.abort() };
		return { manager, pi, gate, finishes, child, exits, end, run: manager.list()[0]! };
	}

	it.each([
		["URL", "timeout"],
		["URL", "abort"],
		["input", "timeout"],
		["input", "abort"],
	] as const)("a command moved by %s is still ended by its %s, which stops its group, releases the hold, and reports the exit", async (trigger, reason) => {
		const { manager, pi, finishes, child, exits, end, run } = await promote(trigger);
		expect(finishes).toEqual([]);
		end[reason]();
		await vi.waitFor(() => expect(pi.sent).toHaveLength(1), 5_000);
		expect(() => process.kill(child, 0)).toThrow();
		expect(finishes).toEqual(["gone"]);
		expect(pi.sent[0]!.options.triggerTurn).toBe(true);
		expect(pi.sent[0]!.message.details.events).toMatchObject([{ type: "exit", id: run.id, startedAt: run.startedAt }]);

		// The other way to end it comes too late, and the record stays for process_logs.
		end[reason === "timeout" ? "abort" : "timeout"]();
		expect(exits()).toMatchObject([{ requested: true, report: true }]);
		expect(manager.get(run.id).status).toBe("stopped");
	});

	it.each(["after", "before"])("a moved command's timeout and abort leave the replacement alone when they fire %s the restart", async (order) => {
		const { manager, pi, gate, exits, end, run } = await promote("URL");
		if (order === "before") {
			end.timeout();
			await vi.waitFor(() => expect(pi.sent).toHaveLength(1), 5_000);
		}
		const replacement = await manager.restart(run.id, gate);
		expect(replacement.pid).not.toBe(run.pid);
		end.timeout();
		end.abort();
		expect(manager.get(run.id)).toMatchObject({ pid: replacement.pid, status: "running" });
		// Only the exit the deadline caused is reported, not the restart's or a later stop of the replacement.
		await manager.stop(run.id);
		expect(exits().map((exit) => "report" in exit)).toEqual([order === "before", false]);
	});

	it.each([
		["survives SIGKILL", async (process: ProcessInfo) => ({ process, outcome: "stuck" as const })],
		["fails", () => Promise.reject(new Error("EPERM"))],
	])("warns when stopping a moved command %s, since its call has returned", async (_how, stop) => {
		const fake = new FakeManager();
		const pi = createPi();
		const ctx = createCtx("session-a");
		registerBash(pi.api, () => fake, testGate(pi, ctx, fake), () => false, { promoteAfterMs: 0, urlSettleMs: 0, inputMinRunMs: 0 });
		const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
		cleanups.push(() => warn.mockRestore());
		const controller = new AbortController();
		await pi.tools.get("bash")!.execute("call-1", { command: "npm test" }, controller.signal, undefined, ctx);
		fake.stop = () => stop(fake.processes[0]!) as never;
		controller.abort();
		await vi.waitFor(() => expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^Stopping background process p_1 failed: Error: (aborted; process group 4242 survived SIGKILL|EPERM)$/)));
	});

	it("settles cleanly when processes.clear() removes a fast-exiting record before finished() discards it", async () => {
		const { manager, bash } = setup();
		let cleared = 0;
		manager.subscribe((event) => {
			if (event.type === "exit") cleared += manager.clear();
		});

		const ok = await bash({ command: "echo fast-ok" });
		expect(text(ok)).toContain("fast-ok");
		expect(ok.structuredContent.exit_code).toBe(0);
		expect(cleared).toBe(1);

		const failed = await bash({ command: "echo fast-fail; exit 4" });
		expect(failed.isError).toBe(true);
		expect(text(failed)).toContain("fast-fail");
		expect(text(failed)).toContain("Command exited with code 4");
		expect(cleared).toBe(2);
		expect(manager.list()).toEqual([]);
	});

	it("settles cleanly when processes.discard() removes a record on exit before bash's listener runs", async () => {
		const { manager, bash } = setup();
		const discarded: string[] = [];
		// Subscribed before bash() subscribes, so this runs ahead of bash's exit listener.
		manager.subscribe((event) => {
			if (event.type !== "exit") return;
			manager.discard(event.process.id);
			discarded.push(event.process.id);
		});

		// Runs past START_SETTLE_MS so bash() enters its live exit-listener path rather than early-exit.
		const result = await bash({ command: "sleep 0.25; echo late-exit; exit 5" });
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("late-exit");
		expect(text(result)).toContain("Command exited with code 5");
		expect(discarded).toHaveLength(1);
		expect(manager.list()).toEqual([]);
	});

	it("rejects with the abort error when processes.clear() races with stopWith() cleanup", async () => {
		const { manager, bash } = setup();
		let cleared = 0;
		manager.subscribe((event) => {
			if (event.type === "exit") cleared += manager.clear();
		});

		const controller = new AbortController();
		const pending = bash({ command: "sleep 30" }, controller.signal);
		while (manager.list().length === 0) await sleep(20);
		controller.abort();

		await expect(pending).rejects.toThrow("Command aborted");
		expect(cleared).toBe(1);
		expect(manager.list()).toEqual([]);
	});

	it("rejects with the timeout error when processes.discard() races with stopWith() cleanup", async () => {
		const { manager, bash } = setup({ promoteAfterMs: 100 });
		const discarded: string[] = [];
		manager.subscribe((event) => {
			if (event.type !== "exit") return;
			manager.discard(event.process.id);
			discarded.push(event.process.id);
		});

		await expect(bash({ command: "sleep 30", timeout: 1 })).rejects.toThrow("Command timed out after 1 seconds");
		expect(discarded).toHaveLength(1);
		expect(manager.list()).toEqual([]);
	});

	it("handles an already-discarded record in checkUrl(), promote(), and stopWith() without throwing or hanging", async () => {
		const fake = new FakeManager();
		const pi = createPi();
		const ctx = createCtx("session-a");
		registerBash(pi.api, () => fake, testGate(pi, ctx, fake), () => false, { promoteAfterMs: 60_000, urlSettleMs: 50, inputMinRunMs: 0 });
		const bash = (params: { command: string; timeout?: number }, signal?: AbortSignal) => pi.tools.get("bash")!.execute("call-1", params, signal, undefined, ctx);

		// 1. Record is already gone when checkUrl() runs on output after start() resolved.
		let getCalls = 0;
		const origGet = fake.get.bind(fake);
		fake.get = (idOrName) => {
			getCalls++;
			return origGet(idOrName);
		};
		const pending = bash({ command: "echo hi" });
		await sleep(0);
		const [started] = fake.processes;
		expect(started).toBeDefined();
		fake.discard(started!.id);
		const beforeOutputGets = getCalls;
		fake.starts[0]!.onOutput?.(Buffer.from("http://127.0.0.1:8080/\n"));
		expect(getCalls).toBeGreaterThan(beforeOutputGets);
		fake.emit({ type: "exit", process: { ...started!, status: "exited", exitCode: 0 }, requested: false, tail: [] });
		const result = await pending;
		expect(result.structuredContent.exit_code).toBe(0);

		// 2. Record is cleared before bash's exit listener while input triggers promote().
		let detachCalls = 0;
		const origDetach = fake.detach.bind(fake);
		fake.detach = (idOrName) => {
			detachCalls++;
			return origDetach(idOrName);
		};
		const unsubRace = fake.subscribe((event) => {
			if (event.type !== "exit") return;
			fake.discard(event.process.id);
			void pi.fire("input", { type: "input", text: "steer", source: "interactive", streamingBehavior: "steer" }, ctx);
		});
		const racingPromote = bash({ command: "echo race" });
		await sleep(0);
		const [second] = fake.processes;
		expect(second).toBeDefined();
		fake.emit({ type: "exit", process: { ...second!, status: "exited", exitCode: 6 }, requested: false, tail: [] });
		unsubRace();
		const racedResult = await racingPromote;
		expect(detachCalls).toBe(1);
		expect(racedResult.isError).toBe(true);
		expect(text(racedResult)).toContain("Command exited with code 6");

		// 3. Record is already gone when stopWith() invokes processes.stop() (sync Unknown process throw).
		const controller = new AbortController();
		const aborting = bash({ command: "sleep 30" }, controller.signal);
		await sleep(0);
		const [third] = fake.processes;
		expect(third).toBeDefined();
		fake.discard(third!.id);
		let stopCalls = 0;
		fake.stop = (idOrName) => {
			stopCalls++;
			throw new Error(`Unknown process "${idOrName}".`);
		};
		controller.abort();
		await expect(aborting).rejects.toThrow("Command aborted");
		expect(stopCalls).toBe(1);

		// 4. Record is already gone when processes.stop() rejects asynchronously with Unknown process.
		const controller2 = new AbortController();
		const abortingAsync = bash({ command: "sleep 30" }, controller2.signal);
		await sleep(0);
		const [fourth] = fake.processes;
		expect(fourth).toBeDefined();
		fake.discard(fourth!.id);
		fake.stop = async (idOrName) => {
			stopCalls++;
			throw new Error(`Unknown process "${idOrName}".`);
		};
		controller2.abort();
		await expect(abortingAsync).rejects.toThrow("Command aborted");
		expect(stopCalls).toBe(2);
	});

	it("propagates unexpected discard() errors instead of swallowing them or hanging", async () => {
		const makeBash = (failDiscard: () => never) => {
			const fake = new FakeManager();
			fake.discard = failDiscard;
			const pi = createPi();
			const ctx = createCtx("session-a");
			registerBash(pi.api, () => fake, testGate(pi, ctx, fake), () => false, { promoteAfterMs: 60_000, urlSettleMs: 50, inputMinRunMs: 0 });
			const bash = (params: { command: string; timeout?: number }, signal?: AbortSignal) => pi.tools.get("bash")!.execute("call-1", params, signal, undefined, ctx);
			return { fake, bash };
		};

		// Unexpected error in finished()
		{
			const { fake, bash } = makeBash(() => {
				throw new Error("EACCES: unlink failed");
			});
			const pending = bash({ command: "echo boom" });
			await sleep(0);
			const [started] = fake.processes;
			fake.emit({ type: "exit", process: { ...started!, status: "exited", exitCode: 0 }, requested: false, tail: [] });
			await expect(pending).rejects.toThrow("EACCES: unlink failed");
		}

		// Unexpected error in stopWith()
		{
			const { bash } = makeBash(() => {
				throw new Error("EIO: disk error");
			});
			const controller = new AbortController();
			const pending = bash({ command: "sleep 30" }, controller.signal);
			await sleep(0);
			controller.abort();
			await expect(pending).rejects.toThrow("EIO: disk error");
		}
	});

	it("runs shellCommandPrefix before the command", async () => {
		const { pi, bash } = setup();
		pi.api.getSettings = () => ({ shellCommandPrefix: "export MARKER=from-prefix" });
		const result = await bash({ command: 'echo "$MARKER"' });
		expect(text(result)).toContain("from-prefix");
		expect(result.structuredContent.exit_code).toBe(0);
	});

	it("does not promote a prefixed sleep command by elapsed time", async () => {
		const { pi, bash } = setup({ promoteAfterMs: 100 });
		pi.api.getSettings = () => ({ shellCommandPrefix: "export MARKER=from-prefix" });
		const result = await bash({ command: 'sleep 0.5; echo "$MARKER woke"' });
		expect(text(result)).toContain("from-prefix woke");
		expect(text(result)).not.toContain("moved to the background");
		expect(result.structuredContent.exit_code).toBe(0);
	});

	it("names a moved command from the model command, not the prefix", async () => {
		const { pi, manager, bash } = setup({ promoteAfterMs: 200 });
		const prefix = "export MARKER=from-prefix";
		pi.api.getSettings = () => ({ shellCommandPrefix: prefix });
		const command = 'echo "$MARKER"; sleep 1';
		const result = await bash({ command });
		expect(text(result)).toContain("from-prefix");
		expect(text(result)).toMatch(/moved to the background as process echo \(p_[0-9a-f]+\)/);
		expect(manager.list()[0]).toMatchObject({ name: "echo", command: `${prefix}\n${command}` });
	});

	it("runs parallel prefixed commands that start with the same word", async () => {
		const { pi, manager, bash } = setup({ promoteAfterMs: 200 });
		pi.api.getSettings = () => ({ shellCommandPrefix: "export MARKER=from-prefix" });
		const results = await Promise.all([1, 2, 3].map((n) => bash({ command: `echo "$MARKER ${n}"; sleep 1` })));
		results.forEach((result, index) => expect(text(result)).toContain(`from-prefix ${index + 1}`));
		expect(manager.list().map((process) => process.name).sort()).toEqual(["echo", "echo-2", "echo-3"]);
	});

	it("keeps the model command and its name when shell settings are unset", async () => {
		const { manager, bash } = setup({ promoteAfterMs: 200 });
		const command = "echo plain; sleep 1";
		const result = await bash({ command });
		expect(text(result)).toContain("plain");
		expect(text(result)).toMatch(/moved to the background as process echo /);
		expect(result.structuredContent.exit_code).toBeUndefined();
		expect(manager.list()[0]).toMatchObject({ name: "echo", command });
	});
});

/** A real manager started the way the extension starts it, so shellPath is the one from settings. */
function shellSession(settings: { shellPath?: string; shellCommandPrefix?: string } = {}) {
	resetShared();
	const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "processes-shell-")));
	const pi = createPi();
	pi.api.getSettings = () => settings;
	let options: ManagerOptions | undefined;
	let manager: ProcessManager;
	const ctx = createCtx("session-a", { cwd });
	cleanups.push(async () => {
		try {
			await pi.fire("session_shutdown", { reason: "quit" }, ctx);
		} finally {
			resetShared();
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});
	registerProcesses(pi.api, (given) => {
		options = given;
		return manager = createProcessManager({ ...given, stateDir: path.join(cwd, "state") });
	});
	const start = () => pi.fire("session_start", { reason: "startup" }, ctx);
	const bash = (params: { command: string; timeout?: number }, signal?: AbortSignal) => pi.tools.get("bash")!.execute("call-1", params, signal, undefined, ctx);
	const processStart = (command: string) => pi.tools.get("process_start")!.execute("call-2", { command, kind: "task" }, undefined, undefined, ctx);
	return { cwd, pi, start, bash, processStart, options: () => options, manager: () => manager, gate: () => testGate(pi, ctx, manager)(ctx) };
}

describe("shell settings on the main bash tool", () => {
	it("uses the current shell and returns to Pi's default after the setting is removed", async () => {
		const session = shellSession();
		const marker = path.join(session.cwd, "marker");
		const initial = path.join(session.cwd, "initial-shell");
		const changed = path.join(session.cwd, "changed-shell");
		for (const [file, label] of [[initial, "initial"], [changed, "changed"]]) {
			fs.writeFileSync(file!, `#!/bin/sh\nprintf '%s\\n' ${label} >> '${marker}'\nexec /bin/sh "$@"\n`, { mode: 0o755 });
		}
		session.pi.api.getSettings = () => ({ shellPath: initial });
		await session.start();
		expect(text(await session.bash({ command: "echo first" }))).toContain("first");
		session.pi.api.getSettings = () => ({ shellPath: changed, shellCommandPrefix: "export MARKER=prefix" });
		expect(text(await session.bash({ command: 'echo "$MARKER"' }))).toContain("prefix");
		session.pi.api.getSettings = () => ({});
		expect(text(await session.bash({ command: "echo default" }))).toContain("default");
		expect(fs.readFileSync(marker, "utf8")).toBe("initial\nchanged\n");
		await session.processStart("echo managed");
		expect(fs.readFileSync(marker, "utf8")).toBe("initial\nchanged\ninitial\n");
		expect(session.options()?.shell.shell).toBe(initial);
	});

	it("rejects a missing shell only for that call", async () => {
		const session = shellSession();
		await session.start();
		const missing = path.join(session.cwd, "missing-shell");
		session.pi.api.getSettings = () => ({ shellPath: missing });
		await expect(session.bash({ command: "echo rejected" })).rejects.toThrow(`Custom shell path not found: ${missing}`);
		session.pi.api.getSettings = () => ({});
		expect(text(await session.bash({ command: "echo recovered" }))).toContain("recovered");
	});

	it("rejects a shell that takes commands on stdin", async () => {
		const session = shellSession();
		await session.start();
		vi.mocked(getShellConfig).mockReturnValueOnce({ shell: "stdin-shell", args: ["-s"], commandTransport: "stdin" });
		await expect(session.bash({ command: "echo rejected" })).rejects.toThrow("processes: shell stdin-shell takes commands on stdin, which process_start does not support.");
		expect(text(await session.bash({ command: "echo recovered" }))).toContain("recovered");
	});

	it("restarts a backgrounded bash run with its original shell", async () => {
		const session = shellSession();
		await session.start();
		const marker = path.join(session.cwd, "marker");
		const wrapper = path.join(session.cwd, "shell");
		fs.writeFileSync(wrapper, `#!/bin/sh\nprintf 'ran\\n' >> '${marker}'\nexec /bin/sh "$@"\n`, { mode: 0o755 });
		session.pi.api.getSettings = () => ({ shellPath: wrapper });
		const result = await session.bash({ command: "echo http://127.0.0.1:9/; sleep 30" });
		const id = result.structuredContent.process_id as string;
		expect(id).toMatch(/^p_/);
		session.pi.api.getSettings = () => ({});
		await session.manager().restart(id, session.gate());
		expect(fs.readFileSync(marker, "utf8")).toBe("ran\nran\n");
	});
	it("runs commands with the configured shellPath", async () => {
		const session = shellSession();
		const marker = path.join(session.cwd, "marker");
		const wrapper = path.join(session.cwd, "shell");
		const quoted = `'${marker.replace(/'/g, "'\\''")}'`;
		fs.writeFileSync(wrapper, `#!/bin/sh\nprintf '%s\\n' ran >> ${quoted}\nexec /bin/sh "$@"\n`);
		fs.chmodSync(wrapper, 0o755);
		session.pi.api.getSettings = () => ({ shellPath: wrapper });
		await session.start();
		const result = await session.bash({ command: "echo from-command" });
		expect(text(result)).toContain("from-command");
		expect(result.structuredContent.exit_code).toBe(0);
		expect(fs.readFileSync(marker, "utf8")).toBe("ran\n");
		expect(session.options()?.shell).toEqual({ shell: wrapper, args: ["-c"] });
	});

	it("rejects a missing shellPath with Pi's own error and does not start a manager", async () => {
		const session = shellSession();
		const missing = path.join(session.cwd, "missing-shell");
		session.pi.api.getSettings = () => ({ shellPath: missing });
		await expect(session.start()).rejects.toThrow(`Custom shell path not found: ${missing}`);
		expect(session.options()).toBeUndefined();
	});

	it("changes nothing when shellPath and shellCommandPrefix are unset", async () => {
		const { start, bash, options } = shellSession();
		await start();
		const result = await bash({ command: "echo unchanged" });
		expect(text(result)).toContain("unchanged");
		expect(result.structuredContent.exit_code).toBe(0);
		expect(text(result)).not.toContain("moved to the background");
		const shell = getShellConfig();
		expect(options()?.shell).toEqual({ shell: shell.shell, args: shell.args });
	});
});
