import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_TIMING } from "../../src/bash.ts";
import { registerProcesses } from "../../src/extension.ts";
import { CHANGED } from "../../src/footer.ts";
import { COALESCE_MS, MESSAGE_TYPE } from "../../src/notify.ts";
import { MANAGER_KEY, sharedState, withUserStop } from "../../src/state.ts";
import type { ManagerOptions, ProcessEvent } from "../../src/types.ts";
import { createBus, createCtx, createPi, FakeManager, info, resetShared } from "./fakes.ts";

let created: FakeManager[];
let exitHooks: (() => void)[];

beforeEach(() => {
	resetShared();
	created = [];
	exitHooks = [];
	vi.spyOn(process, "on").mockImplementation(((event: string, listener: () => void) => {
		if (event === "exit") exitHooks.push(listener);
		return process;
	}) as typeof process.on);
});
afterEach(() => vi.restoreAllMocks());

const create = (options: ManagerOptions) => {
	const manager = new FakeManager(options);
	created.push(manager);
	return manager;
};

/** One extension instance, as Pi creates for each session runtime. */
function instance(bus = createBus()) {
	const pi = createPi(bus);
	registerProcesses(pi.api, create);
	return pi;
}

describe("manager lifecycle", () => {
	it("routes turn and settlement events to the current notifier only", async () => {
		vi.useFakeTimers();
		try {
			let idle = false;
			const ctx = createCtx("session-a", { isIdle: () => idle });
			const pi = instance();
			await pi.fire("session_start", { reason: "startup" }, ctx);
			const exit: ProcessEvent = { type: "exit", requested: false, tail: [], process: info({ status: "exited", exitCode: 1 }) };
			created[0]!.emit(exit);
			await pi.fire("turn_end", { message: { role: "assistant", stopReason: "toolUse" } }, ctx);
			expect(pi.sent).toHaveLength(1);
			created[0]!.emit(exit);
			await pi.fire("turn_end", { message: { role: "assistant", stopReason: "aborted" } }, ctx);
			expect(pi.sent).toHaveLength(1);
			idle = true;
			await pi.fire("agent_settled", {}, ctx);
			expect(pi.sent).toHaveLength(2);
			await pi.fire("session_shutdown", { reason: "quit" }, ctx);
			await pi.fire("agent_settled", {}, ctx);
			expect(pi.sent).toHaveLength(2);
		} finally {
			vi.useRealTimers();
		}
	});
	it("resends a notice Pi dropped from its queue at settlement, and not one it delivered", async () => {
		vi.useFakeTimers();
		try {
			let idle = false;
			const ctx = createCtx("session-a", { isIdle: () => idle });
			const pi = instance();
			await pi.fire("session_start", { reason: "startup" }, ctx);
			const exit: ProcessEvent = { type: "exit", requested: false, tail: [], process: info({ status: "exited", exitCode: 1 }) };
			/** Queues one notice in a running turn. */
			const queue = async () => {
				created[0]!.emit(exit);
				await pi.fire("turn_end", { message: { role: "assistant", stopReason: "toolUse" } }, ctx);
			};
			await queue();
			expect(pi.sent).toHaveLength(1);
			await pi.fire("message_end", { message: { role: "custom", customType: MESSAGE_TYPE, details: pi.sent[0]!.message.details } }, ctx);
			idle = true;
			await pi.fire("agent_settled", {}, ctx);
			expect(pi.sent).toHaveLength(1);

			// Esc cleared the queue: no message_end comes, and another extension's message does not count.
			await queue();
			expect(pi.sent).toHaveLength(2);
			await pi.fire("message_end", { message: { role: "custom", customType: "other-extension", details: pi.sent[1]!.message.details } }, ctx);
			await pi.fire("agent_settled", {}, ctx);
			expect(pi.sent).toHaveLength(3);
			expect(pi.sent[2]!.message.content).toBe(pi.sent[1]!.message.content);
			await pi.fire("session_shutdown", { reason: "quit" }, ctx);
		} finally {
			vi.useRealTimers();
		}
	});

	it("creates one manager on the first session start, with the agent dir and the shell", async () => {
		const pi = instance();
		expect(created).toHaveLength(0);
		await pi.fire("session_start", { reason: "startup" }, createCtx("a"));
		expect(created).toHaveLength(1);
		expect(created[0]!.options!.stateDir).toBe(join(getAgentDir(), "processes"));
		expect(created[0]!.options!.shell.shell).toMatch(/sh$/);
		expect(exitHooks).toHaveLength(1);
		exitHooks[0]!();
		expect(created[0]!.killed).toBe(1);
	});

	it("survives reload, /new, and resume, and stops on the replacing session's quit", async () => {
		let pi = instance();
		await pi.fire("session_start", { reason: "startup" }, createCtx("a"));
		for (const reason of ["reload", "new", "resume", "fork"]) {
			await pi.fire("session_shutdown", { reason }, createCtx("a"));
			pi = instance();
			await pi.fire("session_start", { reason }, createCtx(reason === "reload" ? "a" : `after-${reason}`));
		}
		expect(created).toHaveLength(1);
		expect(created[0]!.shutdowns).toBe(0);
		expect(created[0]!.listeners.size).toBe(1);
		await pi.fire("session_shutdown", { reason: "quit" }, createCtx("after-fork"));
		expect(created[0]!.shutdowns).toBe(1);
		expect(sharedState().manager).toBeUndefined();
		expect(exitHooks).toHaveLength(1);
	});

	it("reuses the pre-1a875da state and attributes requested exits across reload", async () => {
		// State left by the old root's session_shutdown("reload"). Its in-flight stop captured this map.
		const manager = new FakeManager();
		const user = { by: "user" as const, session: "session-a" };
		const requested = new Map<string, { by: "user" | "agent"; session: string }>([["p_1", user]]);
		const waits = new Map([["w_1", "session-a"]]);
		const reportedReady = new Set(["p_1:3100"]);
		const legacy = { manager, root: Symbol("old root"), handoff: true, exitHookInstalled: true, requested, waits, reportedReady };
		(globalThis as Record<symbol, unknown>)[MANAGER_KEY] = legacy;

		vi.useFakeTimers();
		try {
			const pi = instance();
			await pi.fire("session_start", { reason: "reload" }, createCtx("session-a"));
			const exit = () => manager.emit({ type: "exit", requested: true, tail: [], process: info({ status: "stopped" }) });
			exit();
			vi.advanceTimersByTime(COALESCE_MS);
			expect(pi.sent).toHaveLength(1);
			expect(pi.sent[0]).toMatchObject({ message: { content: "[process dev] stopped by the user" }, options: { triggerTurn: false } });

			const state = sharedState();
			expect(state).toBe(legacy);
			expect(state.manager).toBe(manager);
			expect(created).toHaveLength(0);
			expect(exitHooks).toHaveLength(0);
			expect(state.waits).toBe(waits);
			expect(waits.get("w_1")).toBe("session-a");
			expect(state.reportedReady).toBe(reportedReady);
			expect(reportedReady.has("p_1:3100")).toBe(true);

			// The old finally deletes only its own marker. Neither a later unmarked exit nor an agent stop is news.
			expect(requested.get("p_1")).toBe(user);
			requested.delete("p_1");
			exit();
			const agent = { by: "agent" as const, session: "session-a" };
			requested.set("p_1", agent);
			exit();
			vi.advanceTimersByTime(COALESCE_MS);
			expect(pi.sent).toHaveLength(1);

			await withUserStop("p_1", async () => {
				exit(); // The new notifier recognizes /ps even while the legacy agent stop settles.
				expect(requested.get("p_1")).toBe(agent);
				requested.delete("p_1");
				// A still-loaded old owner uses this lookup to recognize the ongoing /ps stop.
				expect(legacy.requested.get("p_1")?.by).toBe("user");
			});
			vi.advanceTimersByTime(COALESCE_MS);
			expect(pi.sent).toHaveLength(2);
			expect(pi.sent[1]!.options.triggerTurn).toBe(false);
			expect(legacy.requested.get("p_1")).toBeUndefined();
			await pi.fire("session_shutdown", { reason: "quit" }, createCtx("session-a"));
			expect(manager.shutdowns).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("a child session's quit neither stops the manager nor the parent's subscription", async () => {
		const parent = instance();
		await parent.fire("session_start", { reason: "startup" }, createCtx("parent"));
		const child = instance();
		await child.fire("session_start", { reason: "startup" }, createCtx("child", { mode: "print", hasUI: false }));
		expect(created).toHaveLength(1);
		expect(created[0]!.listeners.size).toBe(2);
		sharedState().waits.set("w_child", "child");
		sharedState().waits.set("w_parent", "parent");
		await child.fire("session_shutdown", { reason: "quit" }, createCtx("child", { mode: "print", hasUI: false }));
		expect(created[0]!.shutdowns).toBe(0);
		expect(created[0]!.listeners.size).toBe(1);
		expect(created[0]!.cancelled).toEqual(["w_child"]);
		expect([...sharedState().waits.keys()]).toEqual(["w_parent"]);
		await parent.fire("session_shutdown", { reason: "quit" }, createCtx("parent"));
		expect(created[0]!.shutdowns).toBe(1);
	});

	it("a child starting while the root is replaced does not take over", async () => {
		const parent = instance();
		await parent.fire("session_start", { reason: "startup" }, createCtx("parent"));
		await parent.fire("session_shutdown", { reason: "new" }, createCtx("parent"));
		const child = instance();
		await child.fire("session_start", { reason: "startup" }, createCtx("child", { mode: "print" }));
		await child.fire("session_shutdown", { reason: "quit" }, createCtx("child", { mode: "print" }));
		expect(created[0]!.shutdowns).toBe(0);
		const replaced = instance();
		await replaced.fire("session_start", { reason: "new" }, createCtx("next"));
		await replaced.fire("session_shutdown", { reason: "quit" }, createCtx("next"));
		expect(created[0]!.shutdowns).toBe(1);
	});

	it("moves a long bash command to the background in the root and its successor, never in a child", async () => {
		vi.useFakeTimers();
		try {
			const start = async (reason: string, sessionId: string) => {
				const pi = instance();
				const ctx = createCtx(sessionId);
				await pi.fire("session_start", { reason }, ctx);
				return { pi, ctx };
			};
			/** Runs a command that outlasts the limit, then exits with code 3. */
			const bash = async ({ pi, ctx }: Awaited<ReturnType<typeof start>>) => {
				const pending = pi.tools.get("bash")!.execute("call", { command: "npm test" }, undefined, undefined, ctx);
				await vi.advanceTimersByTimeAsync(DEFAULT_TIMING.promoteAfterMs);
				const [running] = created[0]!.processes;
				created[0]!.emit({ type: "exit", process: { ...running!, status: "exited", exitCode: 3 }, requested: false, tail: [] });
				created[0]!.processes = [];
				return (await pending).structuredContent;
			};
			const moved = { background_reason: "it was still running after 120s" };
			const parent = await start("startup", "parent");
			const child = await start("startup", "child");
			expect(await bash(parent)).toMatchObject(moved);
			expect(await bash(child)).toMatchObject({ exit_code: 3 });
			await parent.pi.fire("session_shutdown", { reason: "new" }, parent.ctx);
			expect(await bash(await start("new", "next"))).toMatchObject(moved);
			expect(await bash(child)).toMatchObject({ exit_code: 3 });
		} finally {
			vi.useRealTimers();
		}
	});

	it("routes manager events to the session's notifier and footer while subscribed", async () => {
		vi.useFakeTimers();
		try {
			const bus = createBus();
			const pi = instance(bus);
			await pi.fire("session_start", { reason: "startup" }, createCtx("a"));
			const manager = created[0]!;
			const changes = () => bus.emits.filter((e) => e.channel === CHANGED).length;
			const before = changes();
			manager.emit({ type: "changed", process: info({ owner: "a" }) });
			expect(changes()).toBe(before + 1);
			manager.emit({ type: "exit", requested: false, tail: [], process: info({ owner: "a", status: "exited", exitCode: 2, endedAt: 2_000 }) });
			await vi.advanceTimersByTimeAsync(300);
			expect(pi.sent).toHaveLength(1);
			expect(pi.sent[0]!.options.triggerTurn).toBe(true);
			await pi.fire("session_shutdown", { reason: "reload" }, createCtx("a"));
			manager.emit({ type: "changed", process: info() });
			expect(changes()).toBe(before + 1);
		} finally {
			vi.useRealTimers();
		}
	});

	describe("events a session misses", () => {
		beforeEach(() => void vi.useFakeTimers());
		afterEach(() => void vi.useRealTimers());

		type Session = Awaited<ReturnType<typeof open>>;
		async function open(sessionId: string, reason: string) {
			const pi = instance();
			// RPC, not print: print and JSON keep bash attached, and these cases need a moved command. No UI, as before.
			const ctx = createCtx(sessionId, { mode: "rpc", hasUI: false });
			await pi.fire("session_start", { reason }, ctx);
			return { pi, ctx, close: (why: string) => pi.fire("session_shutdown", { reason: why }, ctx) };
		}
		const flush = () => vi.advanceTimersByTimeAsync(COALESCE_MS);
		const emit = (event: ProcessEvent) => created[0]!.emit(event);

		/** Registers a process_wait of the session on `process`; the result completes it. */
		async function waitOn({ pi, ctx }: Session, process: ReturnType<typeof info>) {
			created[0]!.processes = [process];
			const { waitId } = (await pi.tools.get("process_wait")!.execute("call", { name: process.id, until: "exit" }, undefined, undefined, ctx)).details;
			return () => emit({ type: "wait_done", waitId, until: "exit", outcome: "satisfied", tail: [], process: { ...process, status: "exited", exitCode: 0, endedAt: 3_000 } });
		}
		/** Runs a bash command of the session that a printed URL moves to the background, 5 s before its deadline. */
		async function promote({ pi, ctx }: Session) {
			const controller = new AbortController();
			const timeout = DEFAULT_TIMING.urlSettleMs / 1000 + 5;
			const pending = pi.tools.get("bash")!.execute("call", { command: "npm run dev", timeout }, controller.signal, undefined, ctx);
			await vi.advanceTimersByTimeAsync(0);
			const run = created[0]!.processes[0]!;
			run.urls.push("http://127.0.0.1:9/");
			created[0]!.starts[0]!.onOutput!(Buffer.from("http://127.0.0.1:9/\n"));
			await vi.advanceTimersByTimeAsync(DEFAULT_TIMING.urlSettleMs);
			expect((await pending).structuredContent.process_id).toBe(run.id);
			return { controller, run };
		}

		/** Each prepares something in the session and returns what completes it. */
		const completions = {
			"its wait": (session: Session) => waitOn(session, info({ owner: "a" })),
			"its wait on another session's attached run": (session: Session) => waitOn(session, info({ owner: "b", attached: true })),
			"a moved command's own exit": async (session: Session) => {
				const { run } = await promote(session);
				return () => emit({ type: "exit", requested: false, tail: [], process: { ...run, status: "exited", exitCode: 0, endedAt: run.startedAt + 500 } });
			},
			"a moved command's deadline": async (session: Session) => {
				await promote(session);
				return () => vi.advanceTimersByTimeAsync(5_000);
			},
			"a moved command's abort": async (session: Session) => {
				const { controller } = await promote(session);
				return () => controller.abort();
			},
		};
		/** Each closes session "a" around the completion and returns it bound again. */
		const windows = {
			"the batching window": async (session: Session, complete: () => unknown) => {
				await complete();
				await vi.advanceTimersByTimeAsync(COALESCE_MS - 1);
				await session.close("reload");
				return open("a", "reload");
			},
			"the reload gap": async (session: Session, complete: () => unknown) => {
				await session.close("reload");
				await complete();
				return open("a", "reload");
			},
			"the gap while another session is open": async (session: Session, complete: () => unknown) => {
				await session.close("resume");
				const replacement = await open("c", "resume");
				await complete();
				await flush();
				await replacement.close("resume");
				expect(replacement.pi.sent).toEqual([]);
				return open("a", "resume");
			},
			"the reload gap after a child came and went": async (session: Session, complete: () => unknown) => {
				await session.close("reload");
				await (await open("child", "startup")).close("quit");
				await complete();
				return open("a", "reload");
			},
		};
		const cases = Object.keys(completions).flatMap((completion) => Object.keys(windows).flatMap((window) => [false, true].map((beside) => ({ completion, window, beside }))));

		it.each(cases)("$completion in $window arrives once after the rebind (another session bound: $beside)", async ({ completion, window, beside }) => {
			const first = await open("a", "startup");
			const other = beside ? await open("b", "startup") : undefined;
			const complete = await completions[completion as keyof typeof completions](first);
			const second = await windows[window as keyof typeof windows](first, complete);
			await flush();
			expect(first.pi.sent).toEqual([]);
			expect(second.pi.sent).toHaveLength(1);
			expect(second.pi.sent[0]!.options.triggerTurn).toBe(true);
			expect(second.pi.sent[0]!.message.details.events).toMatchObject([{ type: completion.startsWith("its wait") ? "wait_done" : "exit", id: "p_1" }]);

			// Pi put the message into the conversation; only one it dropped from its queue waits for the next notifier.
			for (const { message } of second.pi.sent) await second.pi.fire("message_end", { message: { role: "custom", customType: MESSAGE_TYPE, details: message.details } }, second.ctx);
			await second.close("reload");
			const third = await open("a", "reload");
			await flush();
			expect(third.pi.sent).toEqual([]);
			expect(other?.pi.sent ?? []).toEqual([]);
			expect(sharedState().undelivered.size).toBe(window.includes("another session") ? 1 : 0);
		});

		it.each(Object.keys(completions).flatMap((completion) => ["root", "child"].map((role) => ({ completion, role }))))("$completion never arrives after the $role session quit", async ({ completion, role }) => {
			const root = role === "child" ? await open("root", "startup") : undefined;
			for (const gap of [false, true]) {
				const session = await open("a", "startup");
				const complete = await completions[completion as keyof typeof completions](session);
				if (gap) await session.close("reload");
				await complete();
				await session.close("quit");
				expect(sharedState().undelivered.size).toBe(0);
				const again = await open("a", "startup");
				await flush();
				expect([...session.pi.sent, ...again.pi.sent, ...(root?.pi.sent ?? [])]).toEqual([]);
				await again.close("quit");
				// The next round starts from a fresh manager or process list.
				if (role === "root") created.length = 0;
				else Object.assign(created[0]!, { processes: [], starts: [] });
			}
		});

		it("a moved command's deadline still stops it after its session quit, and tells nobody", async () => {
			const root = await open("root", "startup");
			const child = await open("a", "startup");
			const { run } = await promote(child);
			await child.close("quit");
			const stop = vi.spyOn(created[0]!, "stop");
			await vi.advanceTimersByTimeAsync(5_000 + COALESCE_MS);
			expect(stop).toHaveBeenCalledExactlyOnceWith(run.id, 1_000, true);
			expect([...root.pi.sent, ...child.pi.sent]).toEqual([]);
		});

		it("does not pile up what needs no report while a session is away", async () => {
			const session = await open("a", "startup");
			await session.close("resume");
			await open("c", "resume");
			const process = info({ owner: "a" });
			emit({ type: "changed", process });
			emit({ type: "error_output", lines: ["ERR"], suppressed: 0, process });
			emit({ type: "exit", requested: true, tail: [], process });
			emit({ type: "exit", requested: false, tail: [], process: { ...process, attached: true } });
			expect(sharedState().undelivered.get("a")).toEqual([]);
		});
	});

	it("tools fail loudly before any session started a manager", async () => {
		const pi = instance();
		await expect(pi.tools.get("process_list")!.execute("call", {}, undefined, undefined, createCtx("a"))).rejects.toThrow(/not running/);
	});

	it("registers the tools, /ps, and the bash guard", () => {
		const pi = instance();
		expect([...pi.tools.keys()].sort()).toEqual(["bash", "process_list", "process_logs", "process_restart", "process_start", "process_stop", "process_wait"]);
		expect([...pi.commands.keys()]).toEqual(["ps"]);
		expect(pi.handlers.has("tool_call")).toBe(true);
	});
});
