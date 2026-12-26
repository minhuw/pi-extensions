import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COALESCE_MS, createNotifier, describeEvent, MESSAGE_TYPE, OTHER_SESSION_ENTRY, QUIET_EVENTS, readyKey } from "../../src/notify.ts";
import { sharedState, withUserStop } from "../../src/state.ts";
import type { ProcessEvent } from "../../src/types.ts";
import { createCtx, createPi, info, resetShared } from "./fakes.ts";

beforeEach(() => {
	resetShared();
	vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

function setup(sessionId = "session-a", overrides: Record<string, unknown> = {}) {
	const pi = createPi();
	const ctx = createCtx(sessionId, overrides);
	const notifier = createNotifier(pi.api, ctx as never, sessionId);
	return { pi, ctx, notifier };
}

const ready: ProcessEvent = { type: "ready", via: "auto-url", process: info({ status: "ready", readyAt: 3_100, urls: ["http://127.0.0.1:5173"] }) };
const crash: ProcessEvent = { type: "exit", requested: false, tail: ["building", "Error: boom"], process: info({ name: "build", status: "exited", exitCode: 1, endedAt: 35_000 }) };

describe("describeEvent", () => {
	it("words each event concisely", () => {
		expect(describeEvent(ready)).toBe("[process dev] ready (auto-url) http://127.0.0.1:5173 after 2.1s");
		expect(describeEvent(crash)).toBe("[process build] exited with code 1 after 34s; last lines:\n  building\n  Error: boom");
		expect(describeEvent({ type: "error_output", lines: ["ERR x"], suppressed: 3, process: info() })).toBe("[process dev] error output (3 more suppressed):\n  ERR x");
		expect(describeEvent({ type: "wait_done", waitId: "w_1", until: "match", outcome: "satisfied", line: "compiled", tail: [], process: info() })).toBe("[process dev] wait w_1 (match) matched: compiled");
		expect(describeEvent({ type: "ready_timeout", tail: [], process: info() }, 121_000)).toBe("[process dev] not ready after 2m 00s; still starting");
		expect(describeEvent({ type: "changed", process: info() })).toBeUndefined();
	});

	it("quotes at most 20 tail lines", () => {
		const tail = Array.from({ length: 30 }, (_, i) => `line ${i}`);
		const text = describeEvent({ ...crash, tail } as ProcessEvent)!;
		expect(text.split("\n")).toHaveLength(21);
		expect(text).toContain("line 10");
		expect(text).not.toContain("line 9\n");
	});
});

describe("createNotifier", () => {
	it("steers exits at the end of a running turn and keeps a held batch across disposal", () => {
		let idle = false;
		const { pi, notifier } = setup("session-a", { isIdle: () => idle });
		notifier.handle(crash);
		vi.advanceTimersByTime(COALESCE_MS);
		expect(pi.sent).toHaveLength(0);
		notifier.turnEnd("toolUse");
		expect(pi.sent).toHaveLength(1);
		expect(pi.sent[0]!.options).toEqual({ deliverAs: "steer", triggerTurn: true });
		notifier.handle(crash);
		notifier.dispose(true);
		idle = true;
		const next = setup();
		vi.advanceTimersByTime(COALESCE_MS);
		expect(next.pi.sent).toHaveLength(1);
	});

	it.each(["aborted", "error"])("holds exits through an %s turn until agent_settled", (reason) => {
		let idle = false;
		const { pi, notifier } = setup("session-a", { isIdle: () => idle });
		notifier.handle(crash);
		notifier.turnEnd(reason);
		vi.advanceTimersByTime(COALESCE_MS);
		expect(pi.sent).toHaveLength(0);
		idle = true;
		notifier.settled();
		expect(pi.sent).toHaveLength(1);
		vi.advanceTimersByTime(COALESCE_MS);
		expect(pi.sent).toHaveLength(1);
	});

	it("holds an exit when Esc aborts the run during a tool, whose turn still ends normally", () => {
		let idle = false;
		const { pi, notifier } = setup("session-a", { isIdle: () => idle, signal: AbortSignal.abort() });
		notifier.handle(crash);
		notifier.turnEnd("toolUse");
		expect(pi.sent).toHaveLength(0);
		idle = true;
		notifier.settled();
		expect(pi.sent).toHaveLength(1);
	});

	it("reports quiet stops to Goal during a run but holds them during compaction", () => {
		const controller = new AbortController();
		let signal: AbortSignal | undefined = controller.signal;
		const { pi, ctx, notifier } = setup("session-a", { isIdle: () => false });
		Object.defineProperty(ctx, "signal", { get: () => signal });
		const quiet = () => notifier.handle({ type: "exit", requested: true, tail: [], process: info({ status: "stopped" }) });
		sharedState().userStops.set("p_1", 1);
		quiet();
		vi.advanceTimersByTime(COALESCE_MS);
		expect(pi.sent).toHaveLength(1);
		expect(pi.busEmits.filter(event => event.channel === QUIET_EVENTS)).toHaveLength(1);
		signal = undefined;
		quiet();
		vi.advanceTimersByTime(COALESCE_MS);
		expect(pi.sent).toHaveLength(1);
		notifier.dispose();
	});

	it("waits for compaction to finish without an agent_settled event", () => {
		let idle = false;
		const { pi, notifier } = setup("session-a", { isIdle: () => idle });
		notifier.handle(crash);
		vi.advanceTimersByTime(COALESCE_MS * 2);
		expect(pi.sent).toHaveLength(0);
		idle = true;
		vi.advanceTimersByTime(COALESCE_MS);
		expect(pi.sent).toHaveLength(1);
	});
	it("coalesces the owner's events within the window into one triggering steer", () => {
		const { pi, notifier } = setup();
		notifier.handle(ready);
		vi.advanceTimersByTime(COALESCE_MS - 1);
		notifier.handle({ type: "error_output", lines: ["ERR"], suppressed: 0, process: info() });
		expect(pi.sent).toHaveLength(0);
		vi.advanceTimersByTime(1);
		expect(pi.sent).toHaveLength(1);
		const { message, options } = pi.sent[0]!;
		expect(options).toEqual({ deliverAs: "steer", triggerTurn: true });
		expect(message).toMatchObject({ customType: MESSAGE_TYPE, display: true });
		expect(message.content).toBe("[process dev] ready (auto-url) http://127.0.0.1:5173 after 2.1s\n\n[process dev] error output:\n  ERR");
		expect(message.details.events.map((e: { type: string }) => e.type)).toEqual(["ready", "error_output"]);
		notifier.handle(crash);
		vi.advanceTimersByTime(COALESCE_MS);
		expect(pi.sent).toHaveLength(2);
	});

	const success: ProcessEvent = { ...crash, process: { ...crash.process, exitCode: 0 } } as ProcessEvent;
	const othersEvents: ProcessEvent[] = [
		ready,
		{ type: "error_output", lines: ["ERR"], suppressed: 0, process: info() },
		{ ...crash, requested: true } as ProcessEvent,
		crash,
		success,
	];

	it("only appends an entry for other sessions' processes, without errors or requested exits", () => {
		const { pi, ctx, notifier } = setup("session-b");
		for (const event of othersEvents) notifier.handle(event);
		vi.advanceTimersByTime(COALESCE_MS);
		expect(pi.sent).toEqual([]);
		expect(ctx.ui.notify).not.toHaveBeenCalled();
		expect(vi.mocked(pi.api.appendEntry).mock.calls).toEqual([
			[OTHER_SESSION_ENTRY, { type: "ready", process: "dev", id: "p_1", startedAt: 1_000, text: describeEvent(ready), failed: false }],
			[OTHER_SESSION_ENTRY, { type: "exit", process: "build", id: "p_1", startedAt: 1_000, text: describeEvent(crash), failed: true }],
			[OTHER_SESSION_ENTRY, { type: "exit", process: "build", id: "p_1", startedAt: 1_000, text: describeEvent(success), failed: false }],
		]);
	});

	it("notifies a UI without a transcript instead, warning only about failures", () => {
		const { pi, ctx, notifier } = setup("session-b", { mode: "rpc" });
		for (const event of othersEvents) notifier.handle(event);
		expect(pi.api.appendEntry).not.toHaveBeenCalled();
		expect(ctx.ui.notify.mock.calls).toEqual([
			[describeEvent(ready), "info"],
			[describeEvent(crash), "warning"],
			[describeEvent(success), "info"],
		]);

		const silent = setup("session-b", { mode: "print", hasUI: false });
		silent.notifier.handle(crash);
		expect(silent.pi.api.appendEntry).not.toHaveBeenCalled();
		expect(silent.ctx.ui.notify).not.toHaveBeenCalled();
	});

	it("tells failures from successes, and requested stops from both", () => {
		const { pi, notifier } = setup();
		const outcome = (event: ProcessEvent) => {
			if (event.type === "wait_done") sharedState().waits.set(event.waitId, "session-a");
			notifier.handle(event);
			vi.advanceTimersByTime(COALESCE_MS);
			return pi.sent.at(-1)!.message.details.events[0].failed;
		};
		const wait = { type: "wait_done" as const, waitId: "w_1", tail: [] };
		const stopped = info({ status: "stopped", signal: "SIGTERM" });
		expect(outcome(ready)).toBe(false);
		expect(outcome(success)).toBe(false);
		expect(outcome(crash)).toBe(true);
		expect(outcome({ type: "exit", requested: false, tail: [], process: info({ status: "exited", exitCode: null, signal: "SIGKILL" }) })).toBe(true);
		expect(outcome({ type: "ready_timeout", tail: [], process: info() })).toBe(true);
		expect(outcome({ type: "error_output", lines: ["ERR"], suppressed: 0, process: info() })).toBe(true);
		expect(outcome({ ...wait, until: "match", outcome: "satisfied", line: "ok", process: info() })).toBe(false);
		expect(outcome({ ...wait, until: "match", outcome: "timeout", process: info() })).toBe(true);
		expect(outcome({ ...wait, until: "ready", outcome: "exited", process: success.process })).toBe(true);
		expect(outcome({ ...wait, until: "exit", outcome: "satisfied", process: success.process })).toBe(false);
		expect(outcome({ ...wait, until: "exit", outcome: "satisfied", process: crash.process })).toBe(true);
		expect(outcome({ ...wait, until: "exit", outcome: "satisfied", process: stopped })).toBeUndefined();
	});

	it("skips unattributed requested exits and reports /ps user stops without a turn", async () => {
		const { pi, notifier } = setup();
		const stopped = info({ status: "stopped", signal: "SIGTERM", endedAt: 6_000 });
		// Agent stops/restarts, shutdown, and other-session stops leave userStops empty and stay silent.
		notifier.handle({ type: "exit", requested: true, tail: [], process: stopped });
		vi.advanceTimersByTime(COALESCE_MS);
		expect(pi.sent).toEqual([]);

		await withUserStop("p_1", async () => {
			notifier.handle({ type: "exit", requested: true, tail: [], process: stopped });
		});
		vi.advanceTimersByTime(COALESCE_MS);
		expect(pi.sent).toHaveLength(1);
		expect(pi.sent[0]!.message.content).toBe("[process dev] stopped by the user (signal SIGTERM)");
		expect(pi.sent[0]!.options).toEqual({ deliverAs: "steer", triggerTurn: false });
		expect(sharedState().userStops.size).toBe(0);

		// Once withUserStop settles, subsequent requested exits stay silent.
		notifier.handle({ type: "exit", requested: true, tail: [], process: stopped });
		vi.advanceTimersByTime(COALESCE_MS);
		expect(pi.sent).toHaveLength(1);
	});

	it("reports a requested exit whose stop asked for it, to the owner only", () => {
		const event: ProcessEvent = { type: "exit", requested: true, report: true, tail: [], process: info({ status: "stopped", signal: "SIGTERM", endedAt: 6_000 }) };
		const owner = setup();
		const other = setup("session-b");
		for (const { notifier } of [owner, other]) notifier.handle(event);
		vi.advanceTimersByTime(COALESCE_MS);
		expect(owner.pi.sent).toHaveLength(1);
		expect(owner.pi.sent[0]).toMatchObject({ message: { content: "[process dev] exited with signal SIGTERM after 5s" }, options: { triggerTurn: true } });
		expect(other.pi.sent).toEqual([]);
		expect(other.pi.api.appendEntry).not.toHaveBeenCalled();
	});

	it("counts overlapping withUserStop calls safely and cleans up on error", async () => {
		const { pi, notifier } = setup();
		const stopped = info({ status: "stopped", signal: "SIGTERM", endedAt: 6_000 });
		let releaseOuter!: () => void;
		const outer = withUserStop(
			"p_1",
			() =>
				new Promise<void>((_resolve, reject) => {
					releaseOuter = () => reject(new Error("boom"));
				}),
		);
		await withUserStop("p_1", async () => {
			expect(sharedState().userStops.get("p_1")).toBe(2);
		});
		expect(sharedState().userStops.get("p_1")).toBe(1);
		notifier.handle({ type: "exit", requested: true, tail: [], process: stopped });
		vi.advanceTimersByTime(COALESCE_MS);
		expect(pi.sent).toHaveLength(1);
		expect(pi.sent[0]!.message.content).toBe("[process dev] stopped by the user (signal SIGTERM)");
		expect(pi.sent[0]!.options).toEqual({ deliverAs: "steer", triggerTurn: false });

		releaseOuter();
		await expect(outer).rejects.toThrow("boom");
		expect(sharedState().userStops.size).toBe(0);
	});

	it("tells the runs of a restarted process apart by startedAt", () => {
		const { pi, notifier } = setup();
		notifier.handle(crash);
		notifier.handle({ ...crash, process: { ...crash.process, startedAt: 40_000, endedAt: 41_000, restarts: 1 } } as ProcessEvent);
		vi.advanceTimersByTime(COALESCE_MS);
		expect(pi.sent[0]!.message.details.events).toMatchObject([
			{ type: "exit", id: "p_1", startedAt: 1_000 },
			{ type: "exit", id: "p_1", startedAt: 40_000 },
		]);
	});

	it("a batch with any unrequested event triggers a turn", () => {
		const { pi, notifier } = setup();
		sharedState().userStops.set("p_1", 1);
		notifier.handle({ type: "exit", requested: true, tail: [], process: info({ status: "stopped" }) });
		notifier.handle(crash);
		vi.advanceTimersByTime(COALESCE_MS);
		expect(pi.sent).toHaveLength(1);
		expect(pi.sent[0]!.options.triggerTurn).toBe(true);
	});

	it("emits the details of a batch on the bus only when nothing in it triggers a turn", () => {
		const { pi, notifier } = setup();
		const stop = () => notifier.handle({ type: "exit", requested: true, tail: [], process: info({ status: "stopped" }) });
		const seen: { data: unknown; sent: number }[] = [];
		pi.bus.on(QUIET_EVENTS, (data) => seen.push({ data, sent: pi.sent.length }));
		sharedState().userStops.set("p_1", 1);
		stop();
		notifier.handle(crash);
		vi.advanceTimersByTime(COALESCE_MS);
		expect(pi.sent[0]!.options.triggerTurn).toBe(true);
		expect(seen).toEqual([]);

		stop();
		vi.advanceTimersByTime(COALESCE_MS);
		expect(pi.sent[1]!.options.triggerTurn).toBe(false);
		// The message is out before a listener can start a turn on it.
		expect(seen).toEqual([{ data: { events: [expect.objectContaining({ type: "exit", id: "p_1", startedAt: 1_000 })] }, sent: 2 }]);
		expect(seen[0]!.data).toBe(pi.sent[1]!.message.details);
	});

	it("delivers only the waits this session registered, once", () => {
		const { pi, notifier } = setup();
		const done = (waitId: string): ProcessEvent => ({ type: "wait_done", waitId, until: "exit", outcome: "satisfied", tail: [], process: info({ owner: "session-b", status: "exited", exitCode: 0, endedAt: 3_000 }) });
		sharedState().waits.set("w_mine", "session-a");
		sharedState().waits.set("w_theirs", "session-b");
		notifier.handle(done("w_theirs"));
		notifier.handle(done("w_mine"));
		notifier.handle(done("w_mine"));
		vi.advanceTimersByTime(COALESCE_MS);
		expect(pi.sent).toHaveLength(1);
		expect(pi.sent[0]!.message.content).toBe("[process dev] wait w_mine (exit) done: exited with code 0 after 2s");
		expect(sharedState().waits.has("w_mine")).toBe(false);
		expect(sharedState().waits.has("w_theirs")).toBe(true);
	});

	it("delivers a wait on another session's attached run, whose own events stay with its bash call", () => {
		const { pi, notifier } = setup();
		const process = info({ owner: "session-b", attached: true, status: "exited", exitCode: 0, endedAt: 3_000 });
		sharedState().waits.set("w_1", "session-a");
		notifier.handle({ type: "exit", requested: false, tail: [], process });
		notifier.handle({ type: "wait_done", waitId: "w_1", until: "exit", outcome: "satisfied", tail: [], process });
		vi.advanceTimersByTime(COALESCE_MS);
		expect(pi.sent).toHaveLength(1);
		expect(pi.sent[0]!.message.content).toBe("[process dev] wait w_1 (exit) done: exited with code 0 after 2s");
		expect(pi.api.appendEntry).not.toHaveBeenCalled();
	});

	it("drops a ready event that a start or restart result already reported", () => {
		const { pi, notifier } = setup();
		notifier.handle(ready);
		sharedState().reportedReady.add(readyKey(ready.process));
		vi.advanceTimersByTime(COALESCE_MS);
		expect(pi.sent).toHaveLength(0);
		expect(sharedState().reportedReady.size).toBe(0);
	});

	it("keeps the pending events that would have triggered a turn for the next notifier when disposed with keep", () => {
		const { pi, notifier } = setup();
		sharedState().userStops.set("p_1", 1);
		notifier.handle({ type: "exit", requested: true, tail: [], process: info({ status: "stopped" }) });
		notifier.handle(crash);
		notifier.dispose(true);
		const next = setup();
		expect(sharedState().undelivered.size).toBe(0);
		vi.advanceTimersByTime(COALESCE_MS);
		expect(pi.sent).toEqual([]);
		expect(next.pi.sent).toHaveLength(1);
		expect(next.pi.sent[0]!.message.content).toBe(describeEvent(crash));
	});

	it("drops pending events on dispose", () => {
		const { pi, notifier } = setup();
		notifier.handle(ready);
		notifier.dispose();
		vi.advanceTimersByTime(COALESCE_MS);
		expect(pi.sent).toEqual([]);
	});

	it("resends a batch Pi dropped from its queue once the session settles, again after a second Esc", () => {
		let idle = false;
		const { pi, notifier } = setup("session-a", { isIdle: () => idle });
		notifier.handle(crash);
		notifier.turnEnd("toolUse");
		expect(pi.sent).toHaveLength(1);
		// Esc: Pi clears its steering queue, so the message never reaches the conversation.
		idle = true;
		notifier.settled();
		expect(pi.sent).toHaveLength(2);
		expect(pi.sent[1]!.message).toMatchObject({ customType: MESSAGE_TYPE, content: pi.sent[0]!.message.content });
		expect(pi.sent[1]!.options).toEqual({ deliverAs: "steer", triggerTurn: true });
		notifier.settled();
		expect(pi.sent).toHaveLength(3);
		// Nothing resends on a timer: a notice comes back only after a run ended.
		vi.advanceTimersByTime(COALESCE_MS * 4);
		expect(pi.sent).toHaveLength(3);
	});

	it("sends each batch once when Pi reports it, also several in one run and from idle", () => {
		let idle = false;
		const { pi, notifier } = setup("session-a", { isIdle: () => idle });
		notifier.handle(crash);
		notifier.turnEnd("toolUse");
		notifier.handle(ready);
		notifier.turnEnd("toolUse");
		expect(pi.sent).toHaveLength(2);
		for (const { message } of pi.sent) notifier.delivered(message.details);
		idle = true;
		notifier.settled();
		expect(pi.sent).toHaveLength(2);

		const { pi: fromIdle, notifier: idleNotifier } = setup();
		idleNotifier.handle(crash);
		vi.advanceTimersByTime(COALESCE_MS);
		expect(fromIdle.sent).toHaveLength(1);
		idleNotifier.delivered(fromIdle.sent[0]!.message.details);
		idleNotifier.settled();
		expect(fromIdle.sent).toHaveLength(1);
	});

	it("never tracks a batch that triggers no turn, and its arrival leaves a sent one pending", () => {
		const stop = (): ProcessEvent => ({ type: "exit", requested: true, tail: [], process: info({ status: "stopped" }) });
		sharedState().userStops.set("p_1", 1);
		const quiet = setup();
		quiet.notifier.handle(stop());
		vi.advanceTimersByTime(COALESCE_MS);
		expect(quiet.pi.sent[0]!.options).toEqual({ deliverAs: "steer", triggerTurn: false });
		quiet.notifier.settled();
		expect(quiet.pi.sent).toHaveLength(1);

		let idle = false;
		const { pi, notifier } = setup("session-a", { isIdle: () => idle });
		notifier.handle(crash);
		notifier.turnEnd("toolUse");
		idle = true;
		notifier.handle(stop());
		vi.advanceTimersByTime(COALESCE_MS);
		expect(pi.sent).toHaveLength(2);
		// Pi appends the quiet message at the end of a turn; that is not the sent batch arriving.
		notifier.delivered(pi.sent[1]!.message.details);
		notifier.settled();
		expect(pi.sent).toHaveLength(3);
		expect(pi.sent[2]!.message.content).toBe(pi.sent[0]!.message.content);
	});

	it("keeps a batch Pi never delivered for the next notifier when disposed with keep", () => {
		const { pi, notifier } = setup("session-a", { isIdle: () => false });
		notifier.handle(crash);
		notifier.turnEnd("toolUse");
		expect(pi.sent).toHaveLength(1);
		notifier.dispose(true);
		const next = setup();
		vi.advanceTimersByTime(COALESCE_MS);
		expect(next.pi.sent).toHaveLength(1);
		expect(next.pi.sent[0]!.message.content).toBe(describeEvent(crash));
	});
});
