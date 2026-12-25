import { createEventBus, SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { claimDelegationMode, sessionModes, type ArenaCandidate, type ArenaMatch, type ArenaOutcome, type ForemanPool } from "../../session-modes.ts";
import { arenaHistory } from "../arena-history.ts";
import type { ArenaQuota } from "../arena-pairs.ts";
import { registerArena, type ArenaRunner } from "../arena.ts";
import { CONCURRENCY } from "../foreman.ts";

const shared = globalThis as Record<symbol, unknown>;
const HOOK = Symbol.for("pi-extensions.subagent-model-overrides");
const SESSION = Symbol.for("pi-extensions.session-modes");
const pool: ForemanPool = {
	workers: [{ provider: "magpie", modelId: "north/alpha" }, { provider: "south", modelId: "beta" }],
	thinking: "high", arena: true,
};
const task = { description: "Fix bounds", category: "bugfix", prompt: "Private instructions with acceptance checks" };
const base = "a".repeat(40);
const commit = (slot: number) => String(slot).repeat(40);
const tree = (slot: number) => String(slot + 4).repeat(40);
const unrelated = "f".repeat(40);
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
type Result = Awaited<ReturnType<ArenaRunner["runArenaWorker"]>>;
const worker = (slot: number): Result => ({
	status: "completed", sessionId: `child-${slot}`, durationMs: 91234, tokens: 56789,
	branch: `private-branch-${slot}`, commit: commit(slot),
	output: `Implementation ${slot}. magpie/north/alpha south/beta alias-name child-1 child-2 private-branch-1 private-branch-2`,
});

const herderSide = (index: 0 | 1): ArenaCandidate => ({
	output: `Gate unit passed\nEdited /repo/.git/herder/worktrees/run-7/rw-${index}/a.ts for impl-0-arena-${index} as ${pool.workers[index].modelId} in step-session-${index}`,
	commit: commit(index + 1), sessionId: `step-session-${index}`, durationMs: 5, tokens: 7,
});

interface Tool {
	name: string;
	parameters: { properties: object; additionalProperties: boolean };
	prepareArguments?: (raw: unknown) => unknown;
	execute(id: string, args: unknown, signal: AbortSignal | undefined, update: undefined, ctx: ExtensionContext):
		Promise<{ content: { text: string }[]; details: { match_id: string } }>;
}

/** Real in-memory Pi branch and event bus, no Git checkout or live models. */
function start(manager = SessionManager.inMemory(), initial = pool, signal?: AbortSignal) {
	const id = manager.getSessionId();
	const mode = claimDelegationMode(id);
	mode.publish(initial);
	const notify = vi.fn();
	const aliases = new Map<string, string>();
	const ctx = {
		mode: "rpc", sessionManager: manager, cwd: "/private/project", thinkingLevel: "medium", signal, ui: { notify }, isIdle: () => true,
		model: { id: "judge", provider: "parent", apiKey: "private-key" },
		modelRegistry: {
			getAvailable: () => initial.workers.map(({ provider, modelId }) => ({ provider, id: modelId })),
			find: (provider: string, id: string) => ({ provider, id, magpieAliasTarget: aliases.get(id) }),
		},
	} as unknown as ExtensionContext;
	const events = createEventBus();
	const tools = new Map<string, Tool>();
	const handlers = new Map<string, (event: { type: string }, ctx: ExtensionContext) => void>();
	const emit = (type: string) => handlers.get(type)!({ type }, ctx);
	let active = ["read", "foreman_verdict", "other"];
	const sendMessage = vi.fn<ExtensionAPI["sendMessage"]>();
	const exec = vi.fn<ExtensionAPI["exec"]>(async (_command, args) => {
		const ref = args.at(-1)!;
		const stdout = args.includes("status") ? `# branch.oid ${base}\n# branch.head private-main\n`
			: args.includes("show-ref") ? commit(Number(ref.at(-1)))
			: args.includes("rev-list") ? `${ref} ${base}\n`
			: ref.endsWith("^{commit}") ? ref.slice(0, -"^{commit}".length)
			: args.includes("rev-parse") ? tree(ref.startsWith(base) ? 0 : Number(ref[0]))
			: args.includes("diff") ? "+fixed the boundary" : "";
		return { stdout, stderr: "", code: args.includes("merge-base") && ref === unrelated ? 1 : 0, killed: false, truncated: false };
	});
	const pi = {
		events, exec, sendMessage,
		registerTool: (tool: Tool) => tools.set(tool.name, tool),
		on: handlers.set.bind(handlers),
		appendEntry: manager.appendCustomEntry.bind(manager),
		getActiveTools: () => [...active], setActiveTools: (next: string[]) => { active = next; },
	} as unknown as ExtensionAPI;
	const run = vi.fn<ArenaRunner["runArenaWorker"]>(async (_id, { slot }) => worker(slot));
	shared[HOOK] = { runArenaWorker: run };
	const activity = registerArena(pi);
	emit("session_start");
	const call = (name: string, raw: unknown, signal?: AbortSignal) => {
		const tool = tools.get(name)!;
		return tool.execute("call", tool.prepareArguments ? tool.prepareArguments(raw) : raw, signal, undefined, ctx);
	};
	return {
		ctx, aliases, manager, id, mode, emit, tools, exec, run, sendMessage, notify, active: () => active,
		history: () => arenaHistory(ctx), activity: () => activity(ctx),
		quota: (rows: Promise<readonly ArenaQuota[]>, onAbort?: () => void) => events.on("pi-extensions.foreman-quota", raw => {
			const { signal, respond } = raw as { signal: AbortSignal; respond: (value: typeof rows) => void };
			if (onAbort) signal.addEventListener("abort", onAbort, { once: true });
			respond(rows);
		}),
		launch: (signal?: AbortSignal, description = task.description) => call("foreman_arena", { ...task, description }, signal),
		/** A Herder step's match. `settled` holds its outcome once the step may go on. */
		herder(run: ArenaMatch["run"] = async index => herderSide(index), description = "T1 · marker") {
			const controller = new AbortController();
			const match = { controller, settled: undefined as ArenaOutcome | undefined };
			void sessionModes().arenaHosts!.get(id)!({
				description, category: "herder", baseSha: base, identities: ["run-7", "impl-0", "impl-0-arena-0", "impl-0-arena-1"], signal: controller.signal, run,
			}).then(outcome => { match.settled = outcome; });
			return match;
		},
		vote: (match_id: string, fields: object, signal?: AbortSignal) => call("foreman_verdict", { match_id, ...fields }, signal),
	};
}

function attachTui(ctx: ExtensionContext) {
	type View = { render(width: number): string[]; dispose(): void };
	let view: View | undefined;
	const setWidget = vi.fn((key: string, factory?: (tui: unknown, theme: unknown) => View, options?: unknown) => {
		expect(key).toBe("foreman-arena");
		expect(options).toEqual({ placement: "aboveEditor" });
		view?.dispose();
		view = factory?.({ requestRender: vi.fn() }, { fg: (_: string, text: string) => text });
	});
	Object.assign(ctx, { mode: "tui", hasUI: true, ui: { ...ctx.ui, setWidget } });
	return {
		setWidget,
		lines: () => view?.render(120) ?? [],
		replace() {
			view?.dispose();
			view = { render: () => ["Replacement widget"], dispose: vi.fn() };
		},
	};
}

function holdWorkers(h: ReturnType<typeof start>) {
	const pending = new Map<string, (() => void)[]>();
	h.run.mockImplementation((_id, req) => new Promise<Result>(resolve => {
		req.onProgress?.({ activity: "editing", tokens: 12 });
		const sides = pending.get(req.matchId) ?? [];
		sides.push(() => resolve(worker(req.slot)));
		pending.set(req.matchId, sides);
	}));
	return async (id: string) => {
		const sides = pending.get(id)!;
		expect(sides).toHaveLength(2);
		for (const complete of sides) complete();
		await flush();
	};
}

afterEach(() => {
	vi.useRealTimers();
	delete shared[HOOK];
	delete shared[SESSION];
});

it("accepts five simultaneous tasks by default and rejects the sixth before launching workers", async () => {
	const h = start();
	const batch = Promise.all(Array.from({ length: 5 }, () => h.launch()));
	await expect(h.launch()).rejects.toThrow(/limit reached \(5\)/);
	await batch;
	await flush();
	expect(h.run).toHaveBeenCalledTimes(10);
	expect(h.activity()).toBe("0 in progress, 4 queued for review, 1 awaiting verdict.");
	await expect(h.launch()).rejects.toThrow(/limit reached \(5\)/);
	h.emit("session_shutdown");
});

it("runs three matches, reserves before preflight and delivers one ballot at a time in completion order", async () => {
	const h = start();
	h.manager.appendCustomEntry(CONCURRENCY, 3);
	const ui = attachTui(h.ctx);
	const complete = holdWorkers(h);
	const batch = Promise.all(["First", "Second", "Third"].map(name => h.launch(undefined, name)));
	await expect(h.launch()).rejects.toThrow(/limit reached \(3\)/);
	const [first, second, third] = (await batch).map(r => r.details.match_id);
	expect(h.run).toHaveBeenCalledTimes(6);
	const taskRows = () => ui.lines().slice(1);
	expect(ui.lines()[0]).toBe("Foreman · 3 in progress");
	expect(taskRows().map(line => line.split(" │ ")[0].trim())).toEqual(["First", "Second", "Third"]);
	expect(taskRows().every(line => /A . editing.*B . editing/.test(line))).toBe(true);
	expect(ui.setWidget).toHaveBeenCalledTimes(1);
	await complete(second);
	await complete(third);
	expect(h.activity()).toBe("1 in progress, 1 queued for review, 1 awaiting verdict.");
	await complete(first);
	expect(taskRows().filter(line => line.endsWith("queued for review"))).toHaveLength(2);
	expect(taskRows().filter(line => line.endsWith("awaiting verdict"))).toHaveLength(1);
	expect(ui.lines().join(" ")).not.toMatch(/north|beta|child-|private-/);
	expect(h.history().pending).toBe(second);
	expect(h.history().matches.get(third)?.last.phase).toBe("dispatch");
	const vote = { verdict: "tie", reason: "Same results" };
	await expect(h.vote(first, vote)).rejects.toThrow(/phase/);
	await expect(h.launch()).rejects.toThrow(/awaiting a verdict/);
	for (const [index, id] of [second, third, first].entries()) {
		expect(h.sendMessage).toHaveBeenCalledTimes(index + 1);
		expect(h.sendMessage.mock.calls[index][0].content).toContain(id);
		expect(h.history().pending).toBe(id);
		await h.vote(id, vote);
	}
	expect(h.history().pending).toBeUndefined();
	const phases = h.manager.getBranch().flatMap(e => e.type === "custom" && e.customType === "foreman-arena" ? [(e.data as { phase: string }).phase] : []);
	expect(phases).toEqual(["dispatch", "dispatch", "dispatch", "ready", "verdict", "ready", "verdict", "ready", "verdict"]);
	expect(JSON.stringify(h.manager.getBranch())).not.toMatch(/Private instructions|Implementation|fixed the boundary/);
	expect(ui.setWidget).toHaveBeenCalledTimes(1);
	h.emit("session_shutdown");
	expect(ui.lines()).toEqual([]);
	expect(ui.setWidget).toHaveBeenCalledTimes(2);
});

it("holds ballots until settled and drops a cancelled held match", async () => {
	const h = start();
	let idle = false;
	Object.assign(h.ctx, { isIdle: () => idle });
	const complete = holdWorkers(h);
	const controller = new AbortController();
	const [first, cancelled] = (await Promise.all([h.launch(), h.launch(controller.signal)])).map(r => r.details.match_id);
	await complete(first);
	await complete(cancelled);
	expect(h.sendMessage).not.toHaveBeenCalled();
	expect(h.history().pending).toBeUndefined();
	controller.abort();
	idle = true;
	h.emit("agent_settled");
	expect(h.sendMessage).toHaveBeenCalledTimes(1);
	expect(h.sendMessage.mock.calls[0][0].content).toContain(first);
	await h.vote(first, { verdict: "tie", reason: "Same" });
	expect(h.history().matches.get(cancelled)?.last.phase).toBe("failed");
	h.emit("session_shutdown");
});

it("stops a timed-out match's workers at once but holds its notice until the session is idle", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const h = start();
	let idle = false;
	Object.assign(h.ctx, { isIdle: () => idle });
	h.run.mockImplementation((_id, req) => new Promise<Result>((_resolve, reject) => {
		req.signal!.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
	}));
	const { match_id } = (await h.launch()).details;
	await flush();
	await vi.advanceTimersByTimeAsync(30 * 60_000);
	expect(h.run.mock.calls.map(([, req]) => req.signal!.aborted)).toEqual([true, true]);
	expect(h.sendMessage).not.toHaveBeenCalled();
	idle = true;
	h.emit("agent_settled");
	expect(h.sendMessage).toHaveBeenCalledTimes(1);
	expect(h.sendMessage.mock.calls[0][0].content).toContain("Operational failure (timeout)");
	expect(h.history().matches.get(match_id)?.last).toMatchObject({ phase: "failed", failure: "timeout" });
	h.emit("agent_settled");
	expect(h.sendMessage).toHaveBeenCalledTimes(1);
	h.emit("session_shutdown");
});

it("retries a held ballot after compaction without an agent_settled event", async () => {
	const h = start();
	let idle = false;
	Object.assign(h.ctx, { isIdle: () => idle });
	await h.launch();
	await flush();
	expect(h.sendMessage).not.toHaveBeenCalled();
	idle = true;
	await vi.waitFor(() => expect(h.sendMessage).toHaveBeenCalledTimes(1));
	h.emit("session_shutdown");
});

it("draws from current history after simultaneous Git checks and favors idle workers", async () => {
	const h = start(undefined, { ...pool, workers: [...pool.workers, { provider: "other", modelId: "gamma" }, { provider: "other", modelId: "delta" }] });
	holdWorkers(h);
	const calls = await Promise.all([h.launch(), h.launch(), h.launch()]);
	const ids = calls.map(r => r.details.match_id);
	expect(new Set(ids.map(id => h.history().matches.get(id)!.dispatch.pairKey)).size).toBe(3);
	expect(new Set(h.run.mock.calls.slice(0, 4).map(([, req]) => req.slot)).size).toBe(4);
	h.emit("session_shutdown");
});

it("does not lose the next queued report if delivery fails or an earlier vote is retried", async () => {
	const h = start();
	const [first, second, third] = (await Promise.all([h.launch(), h.launch(), h.launch()])).map(r => r.details.match_id);
	await flush();
	expect(h.history().pending).toBe(first);
	h.sendMessage.mockImplementationOnce(() => { throw new Error("private details"); });
	const vote = { verdict: "neither", reason: "Failed edge case" };
	await h.vote(first, vote);
	expect(h.history().matches.get(second)?.last).toMatchObject({ phase: "failed", failure: "error" });
	expect(h.history().pending).toBe(third);
	await expect(h.vote(first, vote)).rejects.toThrow(/phase/);
	expect(h.sendMessage).toHaveBeenCalledTimes(3);
	expect(h.notify).toHaveBeenCalledTimes(1);
});

it("cancels a queued task without dropping the pending ballot or stopping its live peer", async () => {
	const h = start();
	const complete = holdWorkers(h);
	const controller = new AbortController();
	const [first, queued, live] = (await Promise.all([h.launch(), h.launch(controller.signal), h.launch()])).map(r => r.details.match_id);
	await complete(first);
	await complete(queued);
	controller.abort();
	expect(h.history().matches.get(queued)?.last).toMatchObject({ phase: "failed", failure: "cancelled" });
	expect(h.history().pending).toBe(first);
	expect(h.run.mock.calls.filter(([, req]) => req.matchId === live).every(([, req]) => !req.signal.aborted)).toBe(true);
	await complete(live);
	h.emit("session_shutdown");
	const restored = start(h.manager);
	expect(restored.history().pending).toBe(first);
	expect(restored.activity()).toBe("0 in progress, 0 queued for review, 1 awaiting verdict.");
	expect(restored.history().matches.get(live)?.last).toMatchObject({ phase: "failed", failure: "cancelled" });
	await restored.vote(first, { verdict: "A", reason: "Verified" });
	expect(restored.sendMessage).not.toHaveBeenCalled();
	expect(h.sendMessage).toHaveBeenCalledTimes(1);
});

it("reserves before quota, launches together and produces exactly one anonymous, independently testable report", async () => {
	const h = start();
	h.manager.appendCustomEntry(CONCURRENCY, 1);
	h.quota(Promise.resolve([{ slot: 1, status: "available", canonicalId: "alias-name" }]));
	let complete!: (result: Result) => void;
	h.run.mockImplementationOnce(() => new Promise<Result>(resolve => { complete = resolve; }));
	const first = h.launch();
	await expect(h.launch()).rejects.toThrow(/limit reached/);
	const receipt = await first;
	const matchId = receipt.details.match_id;
	expect(receipt.content[0].text).toContain(`match_id ${matchId}`);
	expect(receipt.content[0].text).toContain("End your turn");
	expect(h.run).toHaveBeenCalledTimes(2);
	for (const [index, [id, request]] of h.run.mock.calls.entries()) {
		expect(id).toBe(h.id);
		expect(request).toEqual({ slot: index + 1, prompt: task.prompt, baseSha: base, matchId, parentToolCallId: "call", signal: expect.any(AbortSignal) });
	}
	await expect(h.vote(matchId, { verdict: "A", reason: "premature" })).rejects.toThrow(/phase/);
	expect(h.sendMessage).not.toHaveBeenCalled();
	complete(worker(1));
	await flush();
	expect(h.sendMessage).toHaveBeenCalledTimes(1);
	const [message, options] = h.sendMessage.mock.calls[0];
	expect(message).toMatchObject({ customType: "foreman-arena-ready", display: false });
	expect(options).toEqual({ triggerTurn: true, deliverAs: "followUp" });
	for (const expected of [matchId, base, tree(1), tree(2), "Independently", "Candidate A", "Candidate B", "fixed the boundary"]) {
		expect(message.content).toContain(expected);
	}
	const blind = JSON.stringify([receipt, message]).replaceAll(matchId, "");
	expect(blind).not.toMatch(/magpie|north|alpha|south|beta|alias-name|child-|private-|91234|56789|worker_slot/i);
	const match = h.history().matches.get(matchId)!;
	expect(match.dispatch).toMatchObject({
		category: task.category, description: task.description, baseSha: base, reset: false,
		judge: { provider: "parent", modelId: "judge", thinking: "medium" },
	});
	expect(match.last.phase).toBe("ready");
	for (const side of ["A", "B"] as const) {
		const slot = match.dispatch.mapping[side].modelId === "beta" ? 2 : 1;
		expect(match.dispatch.mapping[side]).toEqual({ ...pool.workers[slot - 1], thinking: "high" });
		expect(match.last).toMatchObject({ workers: { [side]: { sessionId: `child-${slot}`, durationMs: 91234, tokens: 56789, tree: tree(slot) } } });
		expect(message.content).toContain(`Candidate ${side} (tree ${tree(slot)})`);
	}
	expect(JSON.stringify(h.manager.getBranch())).not.toMatch(/private-key|Private instructions|Implementation|fixed the boundary/);
	await expect(h.launch()).rejects.toThrow(/awaiting a verdict/);
});

it("shows private progress on the assigned side, then reveals only after the verdict is saved", async () => {
	const h = start();
	const ui = attachTui(h.ctx);
	const finish = new Map<number, (result: Result) => void>();
	h.run.mockImplementation((_id, req) => new Promise<Result>(resolve => {
		req.onProgress!({ activity: req.slot === 1 ? "editing" : "reading", tokens: req.slot * 111 });
		finish.set(req.slot, resolve);
	}));
	const { match_id } = (await h.launch()).details;
	const { mapping } = h.history().matches.get(match_id)!.dispatch;
	const editing = mapping.A.modelId === pool.workers[0].modelId ? 1 : 2;
	const reading = 3 - editing;
	const cells = () => ui.lines()[0].split(" │ ");
	expect(ui.lines()).toHaveLength(1);
	expect(cells()[0]).toContain(`Foreman · ${task.description}`);
	expect(cells()[1]).toMatch(/^A /);
	expect(cells()[2]).toMatch(/^B /);
	expect(cells()[editing]).toMatch(/editing.*111 tok/);
	expect(cells()[reading]).toMatch(/reading.*222 tok/);
	finish.get(2)!(worker(2));
	await flush();
	expect(cells()[reading]).toContain("done");
	expect(cells()[editing]).toContain("editing");
	expect(h.sendMessage).not.toHaveBeenCalled();
	finish.get(1)!(worker(1));
	await flush();
	expect(cells().at(-1)).toBe("awaiting verdict");
	expect(ui.lines().join(" ")).not.toMatch(/north|beta|child-|private-/);
	expect(JSON.stringify(h.sendMessage.mock.calls)).not.toMatch(/111 tok|editing|awaiting verdict/);
	await expect(h.vote(match_id, { verdict: "tie" })).rejects.toThrow(/phase/);
	expect(ui.lines().join(" ")).not.toContain("beta");
	await h.vote(match_id, { verdict: "tie", reason: "Equivalent changes" });
	expect(cells()[1]).toContain(mapping.A.modelId);
	expect(cells()[2]).toContain(mapping.B.modelId);
	expect(cells()[3]).toContain("tie");
	h.emit("session_shutdown");
	expect(ui.lines()).toEqual([]);
});

it("shows a side that settled before its peer first emitted progress", async () => {
	const h = start();
	const ui = attachTui(h.ctx);
	let finish!: (result: Result) => void;
	h.run.mockImplementation(async (_id, req) => {
		if (req.slot === 1) return worker(1);
		return new Promise<Result>(resolve => { finish = resolve; });
	});
	const { match_id } = (await h.launch()).details;
	await flush();
	expect(ui.lines()).toEqual([]);
	h.run.mock.calls.find(([, req]) => req.slot === 2)![1].onProgress!({ activity: "editing" });
	const { mapping } = h.history().matches.get(match_id)!.dispatch;
	const done = mapping.A.modelId === pool.workers[0].modelId ? 1 : 2;
	const cells = ui.lines()[0].split(" │ ");
	expect(cells[done]).toMatch(/✓ done\s+1:31\s+57k tok/);
	expect(cells[3 - done]).toContain("editing");
	finish(worker(2));
	await flush();
	h.emit("session_shutdown");
});

it("keeps a TUI silent when workers emit no widget progress", async () => {
	const h = start();
	const ui = attachTui(h.ctx);
	const { match_id } = (await h.launch()).details;
	await flush();
	expect(h.history().pending).toBe(match_id);
	await h.vote(match_id, { verdict: "tie", reason: "Equivalent changes" });
	h.emit("session_shutdown");
	expect(ui.setWidget).not.toHaveBeenCalled();
});

it("does not remount a replaced widget when the live workers report again", async () => {
	const h = start();
	const ui = attachTui(h.ctx);
	const complete = holdWorkers(h);
	const { match_id } = (await h.launch()).details;
	expect(ui.setWidget).toHaveBeenCalledTimes(1);
	ui.replace();
	for (const [, req] of h.run.mock.calls) req.onProgress!({ activity: "reading" });
	await complete(match_id);
	expect(h.history().pending).toBe(match_id);
	await h.vote(match_id, { verdict: "tie", reason: "Equivalent changes" });
	h.emit("session_shutdown");
	expect(ui.setWidget).toHaveBeenCalledTimes(1);
	expect(ui.lines()).toEqual(["Replacement widget"]);
});

it("closes an undelivered ballot once and remembers its spent pair after reload", async () => {
	const three = { ...pool, workers: [...pool.workers, { provider: "third", modelId: "gamma" }] };
	const h = start(undefined, three);
	let pendingAtSend: string | undefined;
	h.sendMessage.mockImplementationOnce(() => {
		pendingAtSend = h.history().pending;
		throw new Error("private delivery exception from magpie/north/alpha");
	});
	const { match_id } = (await h.launch()).details;
	await flush();
	expect(pendingAtSend).toBe(match_id);
	expect(h.sendMessage).toHaveBeenCalledTimes(1);
	expect(h.notify).toHaveBeenCalledExactlyOnceWith("Arena could not deliver the match report. No verdict is due. Start a new match to retry.", "error");
	const failed = h.history().matches.get(match_id)!;
	expect(failed.last).toMatchObject({ phase: "failed", failure: "error" });
	expect(JSON.stringify(h.manager.getBranch())).not.toContain("private delivery exception");
	expect(h.history().pending).toBeUndefined();
	h.emit("session_shutdown");
	const again = start(h.manager, three);
	expect(again.history().pending).toBeUndefined();
	expect(again.history().used).toEqual([failed.dispatch.pairKey]);
	await expect(again.vote(match_id, { verdict: "A", reason: "missing report" })).rejects.toThrow(/phase/);
	expect(again.sendMessage).not.toHaveBeenCalled();
	const next = (await again.launch()).details.match_id;
	await flush();
	expect(again.history().matches.get(next)?.dispatch.pairKey).not.toBe(failed.dispatch.pairKey);
	expect(again.history().pending).toBe(next);
	expect(again.sendMessage).toHaveBeenCalledTimes(1);
});

it("keeps a verdict recorded synchronously during a send that then throws", async () => {
	const h = start();
	let vote: Promise<unknown> | undefined;
	h.sendMessage.mockImplementationOnce(() => {
		vote = h.vote(h.history().pending!, { verdict: "tie", reason: "Equivalent fixes" });
		throw new Error("late delivery exception");
	});
	const { match_id } = (await h.launch()).details;
	await flush();
	await vote;
	expect(h.history().matches.get(match_id)?.last).toMatchObject({ phase: "verdict", verdict: "tie" });
	expect(h.sendMessage).toHaveBeenCalledTimes(1);
	expect(h.notify).not.toHaveBeenCalled();
});

it("restores the exact ballot phase on reload, rejects duplicate or mixed ballots, and records actual use separately", async () => {
	const h = start();
	h.manager.appendCustomEntry(CONCURRENCY, 1);
	const { match_id } = (await h.launch()).details;
	await flush();
	h.emit("session_shutdown");
	const again = start(h.manager);
	await expect(again.launch()).rejects.toThrow(/awaiting/);
	const vote = { verdict: "A", reason: "Passes edge cases" };
	const adoption = { adopted: "B", repaired: false };
	for (const invalid of [adoption, { ...vote, ...adoption }, { ...vote, reason: " " }, { ...vote, verdict: "C" }]) {
		await expect(again.vote(match_id, invalid)).rejects.toThrow(/phase/);
	}
	await expect(again.vote(match_id, vote, AbortSignal.abort())).rejects.toThrow(/cancelled/);
	const raw = { ...vote, adopted: " ", repaired: 0 };
	const result = await again.vote(match_id, raw);
	expect(raw).toEqual({ ...vote, adopted: " ", repaired: 0 });
	for (const slot of [1, 2]) {
		const model = pool.workers[slot - 1];
		expect(result.content[0].text).toContain(`${model.provider}/${model.modelId} (branch private-branch-${slot}, commit ${commit(slot)})`);
	}
	await expect(again.vote(match_id, vote)).rejects.toThrow(/phase/);
	expect(again.history().matches.get(match_id)?.last).toMatchObject({ phase: "verdict", ...vote });
	again.emit("session_shutdown");
	const latest = start(h.manager);
	await expect(latest.vote(match_id, { adopted: "both", repaired: 0 })).rejects.toThrow(/phase/);
	const next = await latest.launch(); // Adoption can follow a later dispatch.
	expect(latest.history().matches.get(next.details.match_id)?.dispatch.reset).toBe(true);
	expect(latest.history().used).toHaveLength(1);
	await latest.vote(match_id, { ...adoption, verdict: " ", reason: 0 });
	expect(latest.history().matches.get(match_id)?.last).toMatchObject({ phase: "adoption", ...adoption });
	await expect(latest.vote(match_id, adoption)).rejects.toThrow(/phase/);
	await flush();
	expect(latest.history().pending).toBe(next.details.match_id);
});

it.each([
	{ changed: [1, 2], reload: false },
	{ changed: [1], reload: false },
	{ changed: [2], reload: false },
	{ changed: [], reload: false },
	{ changed: [1, 2], reload: true },
])("names candidate branches after adoption for changed slots $changed (reload: $reload)", async ({ changed, reload }) => {
	const h = start();
	h.run.mockImplementation(async (_id, { slot }) => changed.includes(slot)
		? worker(slot) : { ...worker(slot), branch: undefined, commit: undefined });
	const { match_id } = (await h.launch()).details;
	await flush();
	const ready = h.history().matches.get(match_id)!.last;
	if (ready.phase !== "ready") throw new Error("Expected ready match");
	const branches = [ready.workers.A.branch, ready.workers.B.branch].filter((branch): branch is string => !!branch);
	expect([...branches].sort()).toEqual(changed.map(slot => `private-branch-${slot}`).sort());
	const blind = JSON.stringify(h.sendMessage.mock.calls);
	for (const branch of branches) expect(blind).not.toContain(branch);
	await h.vote(match_id, { verdict: "tie", reason: "Checked" });
	if (reload) h.emit("session_shutdown");
	const current = reload ? start(h.manager) : h;
	current.exec.mockClear();
	const adoption = await current.vote(match_id, { adopted: "neither", repaired: false });
	expect(adoption.content[0].text).toBe(`Arena adoption recorded.${branches.length ? ` Delete the candidate branches once you no longer need them: git branch -D ${branches.join(" ")}.` : ""}`);
	expect(current.exec).not.toHaveBeenCalled();
	current.emit("session_shutdown");
});

it("uses only the current branch for the pair cycle, pending ballot and adoption", async () => {
	const h = start();
	const origin = h.manager.appendSessionInfo("origin");
	const { match_id } = (await h.launch()).details;
	await flush();
	const ready = h.manager.getLeafId()!;
	await h.vote(match_id, { verdict: "tie", reason: "Both satisfy the tests" });
	const use = { adopted: "both", repaired: true };
	h.manager.branch(ready);
	h.emit("session_tree");
	expect(h.history().pending).toBe(match_id);
	await expect(h.vote(match_id, use)).rejects.toThrow(/phase/);
	h.manager.branch(origin);
	h.emit("session_tree");
	expect(h.history().used).toEqual([]);
	await expect(h.vote(match_id, { verdict: "B", reason: "stale" })).rejects.toThrow(/phase/);
	const next = (await h.launch()).details.match_id;
	await flush();
	expect(h.history().matches.get(next)?.dispatch.reset).toBe(false);
	expect(h.history().matches.has(match_id)).toBe(false);
});

it.each(["quota", "timeout", "cancelled", "error"] as const)("makes a %s failure non-scoring and suppresses both outputs", async failure => {
	const h = start();
	if (failure === "error") h.run.mockRejectedValueOnce(new Error("secret error from magpie"));
	else h.run.mockResolvedValueOnce({ ...worker(1), status: failure === "cancelled" ? "stopped" : "error", failure });
	const { match_id } = (await h.launch()).details;
	await flush();
	expect(h.sendMessage).toHaveBeenCalledTimes(1);
	const messages = JSON.stringify(h.sendMessage.mock.calls);
	expect(messages).toContain(failure);
	expect(messages).toContain("No score");
	expect(messages).not.toMatch(/secret|magpie|beta|private|child-|Implementation/);
	expect(h.history().matches.get(match_id)?.last).toMatchObject({ phase: "failed", failure });
	expect(h.history().pending).toBeUndefined();
	await expect(h.vote(match_id, { verdict: "B", reason: "other failed" })).rejects.toThrow(/phase/);
});

it.each(["session_tree", "session_shutdown", "abort", "off", "replace"])("cancels and ignores late completions on %s", async change => {
	const h = start();
	const before = h.manager.appendSessionInfo("before");
	const ui = attachTui(h.ctx);
	let finish!: (result: Result) => void;
	h.run.mockImplementationOnce((_id, req) => new Promise<Result>(resolve => {
		req.onProgress!({ activity: "working" });
		finish = resolve;
	}));
	const controller = new AbortController();
	await h.launch(controller.signal);
	expect(ui.lines()).toHaveLength(1);
	if (change === "session_tree") { h.manager.branch(before); h.emit(change); }
	else if (change === "off") h.mode.publish("off");
	else if (change === "replace") start(h.manager, { ...pool });
	else if (change === "abort") controller.abort("raw reason");
	else h.emit(change);
	expect(h.run.mock.calls.every(([, request]) => request.signal.aborted)).toBe(true);
	h.run.mock.calls[0][1].onProgress!({ activity: "reading" });
	expect(ui.lines()).toEqual([]);
	expect(ui.setWidget).toHaveBeenCalledTimes(2);
	finish(worker(1));
	await flush();
	expect(h.sendMessage).not.toHaveBeenCalled();
	if (change === "session_tree") expect(h.history().used).toEqual([]);
	else if (change !== "replace") expect([...h.history().matches.values()][0].last).toMatchObject({ phase: "failed", failure: "cancelled" });
	if (change === "session_shutdown") expect(sessionModes().listeners.size).toBe(0);
	if (["session_shutdown", "off", "replace"].includes(change)) await expect(h.launch()).rejects.toThrow(/top-level/);
});

it("aborts a hung quota lookup without spending a pair and releases the reservation for a retry", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const h = start();
	const aborted = vi.fn();
	const off = h.quota(new Promise(() => {}), aborted);
	const expired = expect(h.launch()).rejects.toThrow(/^Arena preflight timed out\. Check worker quota and Git status, then retry\.$/);
	vi.advanceTimersByTime(25_000);
	h.manager.appendCustomEntry(CONCURRENCY, 1);
	await expect(h.launch()).rejects.toThrow(/limit reached/);
	vi.advanceTimersByTime(5_000);
	await expired;
	expect(aborted).toHaveBeenCalledTimes(1);
	expect(h.exec).not.toHaveBeenCalled();
	expect(h.run).not.toHaveBeenCalled();
	expect(h.sendMessage).not.toHaveBeenCalled();
	expect(h.history().used).toEqual([]);
	expect(vi.getTimerCount()).toBe(0);

	off();
	const { match_id } = (await h.launch()).details;
	expect(h.run).toHaveBeenCalledTimes(2);
	await flush();
	expect(h.history().pending).toBe(match_id);
	expect(vi.getTimerCount()).toBe(0);
});

it("expires a stuck worker once even if the runner ignores cancellation", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const h = start();
	h.run.mockImplementationOnce(() => new Promise<Result>(() => {}));
	const { match_id } = (await h.launch()).details;
	vi.advanceTimersByTime(30 * 60_000 - 1);
	expect(h.run.mock.calls[0][1].signal.aborted).toBe(false);
	vi.advanceTimersByTime(1);
	expect(h.run.mock.calls[0][1].signal.aborted).toBe(true);
	expect(h.history().matches.get(match_id)?.last).toMatchObject({ phase: "failed", failure: "timeout" });
	expect(h.sendMessage).toHaveBeenCalledTimes(1);
	expect(vi.getTimerCount()).toBe(0);
});

it("activates tools only when Arena is on, preserves unrelated tools and refuses a linked child", async () => {
	const h = start(undefined, { workers: pool.workers });
	expect(h.active()).toEqual(["read", "other"]);
	for (const tool of h.tools.values()) {
		expect(tool).toMatchObject({ defaultActive: false, exposure: "model-only" });
		expect(tool.parameters.additionalProperties).toBe(false);
		expect(Object.keys(tool.parameters.properties)).toEqual(tool.name === "foreman_arena"
			? ["description", "prompt", "category"] : ["match_id", "verdict", "reason", "adopted", "repaired", "commit"]);
	}
	await expect(h.launch()).rejects.toThrow(/top-level/);
	h.mode.publish(pool);
	expect(h.active()).toEqual(["read", "other", "foreman_arena", "foreman_verdict"]);
	h.mode.publish("off");
	expect(h.active()).toEqual(["read", "other"]);
	const manager = SessionManager.inMemory();
	manager.appendCustomEntry("pi-extensions.session-link", { kind: "subagent" });
	const child = start(manager);
	expect(child.active()).toEqual(["read", "other"]);
	await expect(child.launch()).rejects.toThrow(/top-level/);
	await expect(child.vote("id", { verdict: "tie", reason: "same" })).rejects.toThrow(/top-level/);
});

it("does not spend a pair on a preflight error or expose Git diagnostics", async () => {
	const h = start();
	h.exec.mockRejectedValueOnce(new Error("private path and credentials"));
	await expect(h.launch()).rejects.toThrow(/^Arena could not start\..*clean, committed Git checkout\.$/);
	expect(h.run).not.toHaveBeenCalled();
	expect(h.manager.getBranch()).toEqual([]);
	delete shared[HOOK];
	expect((await h.launch()).content[0].text).toContain("unavailable");
	expect(h.manager.getBranch()).toEqual([]);
});

it("skips Git and workers when quota leaves only a single ordinary Agent slot or none", async () => {
	const h = start();
	const off = h.quota(Promise.resolve([{ slot: 1, status: "exhausted" }]));
	expect((await h.launch()).content[0].text).toMatch(/ordinary Agent.*worker_slot: 2/);
	off();
	h.quota(Promise.resolve([{ slot: 1, status: "exhausted" }, { slot: 2, status: "exhausted" }]));
	expect((await h.launch()).content[0].text).toContain("unavailable");
	expect(h.exec).not.toHaveBeenCalled();
	expect(h.run).not.toHaveBeenCalled();
	expect(h.manager.getBranch()).toEqual([]);
});

it.each(["quota lookup", "Git preflight"])("neither records nor dispatches a pair whose alias was repointed during the %s", async stage => {
	const h = start();
	const id = pool.workers[0].modelId;
	h.aliases.set(id, "north/alpha");
	const repoint = () => { h.aliases.set(id, "west/alpha"); };
	h.quota(new Promise(resolve => setImmediate(() => {
		if (stage === "quota lookup") repoint();
		resolve([{ slot: 1, status: "available", canonicalId: "north/alpha" }]);
	})));
	h.exec.mockImplementationOnce(async () => {
		if (stage === "Git preflight") repoint();
		return { stdout: `# branch.oid ${base}\n# branch.head main\n`, stderr: "", code: 0, killed: false, truncated: false };
	});
	await expect(h.launch()).rejects.toThrow(/^Arena could not start\./);
	expect(h.run).not.toHaveBeenCalled();
	expect(h.manager.getBranch()).toEqual([]);
});

it.each(["pool", "signal"])("stops on a preflight %s change without dispatching on unknown quota", async change => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const controller = new AbortController();
	const h = start(undefined, pool, controller.signal);
	h.quota(new Promise(() => {}));
	const pending = h.launch(new AbortController().signal);
	if (change === "signal") controller.abort("raw reason");
	else h.mode.publish({ ...pool, thinking: "low" });
	await expect(pending).rejects.toThrow(/cancelled/);
	expect(vi.getTimerCount()).toBe(0);
	expect(h.exec).not.toHaveBeenCalled();
	expect(h.manager.getBranch()).toEqual([]);
});

it("holds a Herder step from its blind ballot through the verdict to the adoption", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const h = start();
	const run = vi.fn<ArenaMatch["run"]>(async index => herderSide(index));
	const step = h.herder(run);
	await flush();
	expect(vi.getTimerCount()).toBe(0); // Herder's steps have their own time limits.
	expect(run.mock.calls.map(([index, worker, thinking]) => [index, worker, thinking])).toEqual([[0, pool.workers[0], "high"], [1, pool.workers[1], "high"]]);
	expect(h.run).not.toHaveBeenCalled();
	expect(h.exec.mock.calls.some(([, args]) => args.includes("status") || args.includes("show-ref"))).toBe(false);
	const id = h.history().pending!;
	const { mapping, ...dispatch } = h.history().matches.get(id)!.dispatch;
	expect(dispatch).toMatchObject({ baseSha: base, category: "herder", description: "T1 · marker" });
	const report = h.sendMessage.mock.calls[0][0].content as string;
	for (const visible of ["T1 · marker", "Gate unit passed", tree(1), tree(2)]) expect(report).toContain(visible);
	expect(report).not.toMatch(/north|alpha|south|beta|run-7|rw-\d|impl-0|step-session|\/repo/);

	const a = mapping.A.modelId === pool.workers[0].modelId ? 0 : 1;
	const { text } = (await h.vote(id, { verdict: "A", reason: "Handles the edge case" })).content[0];
	for (const expected of [base, commit(1), commit(2), "beta", "workspace", "herder_check", "neither"]) expect(text).toContain(expected);
	await flush();
	expect(step.settled).toBeUndefined();
	expect(h.history().pending).toBeUndefined();
	expect(h.activity()).toBe("0 in progress, 0 queued for review, 0 awaiting verdict, 1 awaiting adoption.");
	const adoption = await h.vote(id, { adopted: "A", repaired: false });
	expect(adoption.content[0].text).toBe("Arena adoption recorded. Herder continues the step with it. Release your workspace if you made one, then end your turn.");
	await flush();
	expect(step.settled).toEqual({ kind: "decided", verdict: "A", reason: "Handles the edge case", adopted: a, commit: undefined });
	expect(h.activity()).toBe("0 in progress, 0 queued for review, 0 awaiting verdict.");
});

it("shows a Herder match in the shared widget from its start to the vote", async () => {
	const h = start();
	const ui = attachTui(h.ctx);
	let finish!: () => void;
	const done = new Promise<void>(resolve => { finish = resolve; });
	h.herder(async index => { await done; return herderSide(index); });
	await flush();
	expect(ui.lines()[0]).toMatch(/Foreman · T1 · marker.*A . working.*B . working/);
	finish();
	await flush();
	expect(ui.lines()[0]).toMatch(/done.*awaiting verdict/);
	expect(ui.lines()[0]).not.toMatch(/alpha|beta/);
	await h.vote(h.history().pending!, { verdict: "B", reason: "Better" });
	expect(ui.lines()[0]).toMatch(/alpha.*beta|beta.*alpha/);
	h.emit("session_shutdown");
	expect(ui.lines()).toEqual([]);
});

it.each([
	["B", true, commit(9)], ["both", true, commit(9)], ["neither", false, commit(9)], ["neither", false, undefined],
] as const)("keeps verdict A when the main session adopts %s (repaired %s, commit %s)", async (adopted, repaired, own) => {
	const h = start();
	const step = h.herder();
	await flush();
	const id = h.history().pending!;
	const b = h.history().matches.get(id)!.dispatch.mapping.B.modelId === pool.workers[0].modelId ? 0 : 1;
	await h.vote(id, { verdict: "A", reason: "Better" });
	await h.vote(id, { adopted, repaired, commit: own });
	await flush();
	expect(step.settled).toEqual({ kind: "decided", verdict: "A", reason: "Better", adopted: adopted === "B" ? b : undefined, commit: own });
	const entries = h.manager.getBranch().flatMap(entry => entry.type === "custom" && entry.customType === "foreman-arena" ? [entry.data] : []);
	expect(entries.slice(-2)).toEqual([
		expect.objectContaining({ phase: "verdict", verdict: "A" }), { version: 1, matchId: id, phase: "adoption", adopted, repaired },
	]);
});

it("names what is wrong with a Herder adoption and keeps the match open for a corrected call", async () => {
	const h = start();
	const step = h.herder();
	await flush();
	const id = h.history().pending!;
	await h.vote(id, { verdict: "tie", reason: "Equal" });
	for (const [fields, problem] of [
		[{ repaired: false }, /adopted is missing/], [{ adopted: "A" }, /repaired is missing/],
		[{ adopted: "A", repaired: true }, /commit is missing/], [{ adopted: "A", repaired: false, commit: commit(9) }, /commit conflicts/],
		[{ adopted: "neither", repaired: true }, /commit is missing/],
		[{ adopted: "both", repaired: false }, /repaired must be true/], [{ verdict: "B", reason: "Changed my mind", adopted: "B", repaired: false }, /already recorded/],
		[{ adopted: "neither", repaired: false, commit: "HEAD~1" }, /descends from the pinned base/],
		[{ adopted: "neither", repaired: false, commit: base }, /descends from the pinned base/],
		[{ adopted: "neither", repaired: false, commit: unrelated }, /descends from the pinned base/],
	] as const) await expect(h.vote(id, fields)).rejects.toThrow(problem);
	expect(h.history().matches.get(id)?.last.phase).toBe("verdict");
	expect(step.settled).toBeUndefined();
	await h.vote(id, { adopted: "neither", repaired: false, commit: commit(9) });
	await flush();
	expect(step.settled).toMatchObject({ kind: "decided", commit: commit(9) });
	const ordinary = (await h.launch()).details.match_id;
	await flush();
	await h.vote(ordinary, { verdict: "A", reason: "Better" });
	await expect(h.vote(ordinary, { adopted: "A", repaired: true, commit: commit(9) })).rejects.toThrow(/only for .* a Herder match/);
	await h.vote(ordinary, { adopted: "A", repaired: true });
});

it("delivers one ballot at a time across Herder steps and foreman_arena, whatever a stopped launch leaves behind", async () => {
	const h = start();
	h.manager.appendCustomEntry(CONCURRENCY, 2);
	const [first, second, third] = [h.herder(), h.herder(), h.herder()];
	await flush();
	expect(h.sendMessage).toHaveBeenCalledTimes(1);
	expect(h.activity()).toBe("0 in progress, 2 queued for review, 1 awaiting verdict.");
	const ids = [h.history().pending!];
	await h.vote(ids[0], { verdict: "A", reason: "Better" });
	ids.push(h.history().pending!); // Delivered while the first step waits for its adoption.
	expect(ids[1]).not.toBe(ids[0]);

	second.controller.abort(); // Its ballot is out, but nobody has voted.
	await flush();
	expect(second.settled).toEqual({ kind: "failed", failure: "cancelled" });
	expect(h.history().matches.get(ids[1])?.last).toMatchObject({ phase: "failed", failure: "cancelled" });
	expect(h.sendMessage).toHaveBeenCalledTimes(3);
	ids.push(h.history().pending!);
	await expect(h.vote(ids[1], { verdict: "A", reason: "Late" })).rejects.toThrow(/phase/);

	first.controller.abort(); // Voted, not adopted.
	await flush();
	expect(first.settled).toEqual({ kind: "failed", failure: "cancelled" });
	expect(h.history().matches.get(ids[0])?.last).toMatchObject({ phase: "verdict", verdict: "A" });
	await expect(h.vote(ids[0], { adopted: "A", repaired: false })).rejects.toThrow(/no longer waits/);

	const ordinary = (await h.launch()).details.match_id; // The limit counts only the ballot still awaiting a verdict.
	await flush();
	expect(h.history().pending).toBe(ids[2]);
	await h.vote(ids[2], { verdict: "tie", reason: "Equal" });
	expect(h.history().pending).toBe(ordinary);
	h.emit("session_shutdown");
	await flush();
	expect(third.settled).toEqual({ kind: "failed", failure: "cancelled" });
});

it("tells Herder, not the main session, why a match held no vote", async () => {
	const h = start();
	const failed = h.herder(async index => index ? herderSide(index) : { output: "", failure: "timeout" });
	await flush();
	expect(failed.settled).toEqual({ kind: "failed", failure: "timeout" });
	expect([...h.history().matches.values()].map(match => match.last)).toMatchObject([{ phase: "failed", failure: "timeout" }]);
	expect(h.sendMessage).not.toHaveBeenCalled();

	h.sendMessage.mockImplementationOnce(() => { throw new Error("private details"); });
	const undelivered = h.herder();
	await flush();
	expect(undelivered.settled).toEqual({ kind: "failed", failure: "error" });

	const off = h.quota(Promise.resolve([{ slot: 1, status: "exhausted" }]));
	const single = h.herder();
	await flush();
	off();
	h.quota(Promise.resolve([{ slot: 1, status: "exhausted" }, { slot: 2, status: "exhausted" }]));
	const none = h.herder();
	await flush();
	expect([single.settled, none.settled]).toEqual([
		{ kind: "unavailable", reason: "only one approved worker is eligible" }, { kind: "unavailable", reason: "no approved worker is eligible" },
	]);
	expect(h.history().matches.size).toBe(2);
});

it.each(["replaced pool", "Arena off"])("cancels a running Herder match on %s", async change => {
	const h = start();
	let signal!: AbortSignal;
	const step = h.herder((_index, _worker, _thinking, own) => { signal = own; return new Promise(() => {}); });
	await flush();
	h.mode.publish(change === "Arena off" ? { workers: pool.workers } : { ...pool });
	await flush();
	expect(signal.aborted).toBe(true);
	expect(step.settled).toEqual({ kind: "failed", failure: "cancelled" });
});

it("lets only the live activation publish, serve and withdraw the Herder host", async () => {
	shared[SESSION] = { modes: new Map(), listeners: new Set() }; // As an older copy of the registry left it.
	const h = start();
	const hosts = sessionModes().arenaHosts!;
	const stale = hosts.get(h.id)!;
	const again = start(h.manager);
	const live = hosts.get(h.id)!;
	expect(live).not.toBe(stale);
	const run = vi.fn<ArenaMatch["run"]>();
	const match = { description: "x", category: "herder", baseSha: base, identities: [], signal: new AbortController().signal, run };
	await expect(stale(match)).resolves.toEqual({ kind: "failed", failure: "cancelled" });
	h.emit("session_shutdown");
	expect(hosts.get(h.id)).toBe(live);
	again.mode.publish({ workers: pool.workers });
	expect(hosts.has(h.id)).toBe(false);
	again.mode.publish(pool);
	expect(hosts.get(h.id)).toBe(live);
	again.emit("session_shutdown");
	expect(hosts.has(h.id)).toBe(false);
	await expect(live(match)).resolves.toEqual({ kind: "failed", failure: "cancelled" });
	expect(run).not.toHaveBeenCalled();
});

it("closes a Herder ballot that a crash left pending, so later ballots are delivered", async () => {
	const h = start();
	h.herder();
	await flush();
	const id = h.history().pending!;
	delete shared[SESSION]; // A new process: no session_shutdown ran, and nothing of the old activation is left.
	const again = start(h.manager);
	expect(again.history().pending).toBeUndefined();
	expect(again.history().matches.get(id)?.last).toMatchObject({ phase: "failed", failure: "cancelled" });
	again.herder();
	await flush();
	expect(again.sendMessage).toHaveBeenCalledTimes(1);
});
