import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sessionModes, type ForemanPool, type SessionModesRegistry } from "../../session-modes.ts";
import { formatBoard, swarmBoards, type SwarmBoard, type SwarmCard } from "../board.ts";
import {
	afterPrompt, createDelegationSandbox, createDelegationSession, SESSION_MODES,
	type CreateDelegationSessionOptions, type DelegationSandbox, type DelegationSessionHarness,
} from "./support/session-harness.ts";

const HOOK = Symbol.for("pi-extensions.subagent-model-overrides");
const shared = globalThis as Record<symbol, unknown>;
const SETUP = "/foreman <provider/model> [more provider/model ...] [thinking]";
const START = "/foreman gateway/api/alpha local/beta high";
const INCOMPATIBLE = "The loaded Subagents extension cannot verify Foreman workers. Run /reload or update Subagents to match Delegation.";
const POOL = {
	workers: [{ provider: "gateway/api", modelId: "alpha" }, { provider: "local", modelId: "beta" }],
	thinking: "high",
};
const ARENA = { ...POOL, arena: true } as const;
const verifyWorker = vi.fn((_id: string, models: (string | ForemanPool["workers"][number])[], thinking?: string) => {
	const workers = models.map(model => {
		const name = typeof model === "string" ? model : `${model.provider}/${model.modelId}`;
		const pair = POOL.workers.find(worker => `${worker.provider}/${worker.modelId}` === name);
		if (!pair) throw new Error(`Unknown worker ${name}.`);
		return pair;
	});
	return { workers, thinking };
});
let sandbox: DelegationSandbox;

beforeEach(async () => {
	sandbox = await createDelegationSandbox("pi-foreman-");
	shared[HOOK] = { verifyWorker: verifyWorker.mockClear() };
});
afterEach(async () => {
	vi.restoreAllMocks();
	delete shared[HOOK];
	await sandbox.cleanup();
});

const start = (options: Omit<CreateDelegationSessionOptions, "sandbox"> = {}) =>
	createDelegationSession({ sandbox, defaultResponses: 20, ...options });
const entries = (h: DelegationSessionHarness) => h.session.sessionManager.getBranch()
	.flatMap(entry => entry.type === "custom" && entry.customType === "foreman" ? [entry.data] : []);
const command = async (h: DelegationSessionHarness, text: string) => {
	await h.session.prompt(text);
	return h.ui.notes.at(-1)!;
};
const run = async (h: DelegationSessionHarness, text: string) => {
	await h.session.prompt(text);
	const request = h.requests.at(-1)!;
	return { request, messages: afterPrompt(request, text) };
};

it("requires a validated pool even when Swarm is already on and leaves rejected commands inert", async () => {
	const h = await start();
	for (const text of ["/foreman", "/foreman on", "/foreman inherit", "/foreman on local/beta", "/foreman board typo"]) {
		expect(await command(h, text)).toEqual({ type: "warning", message: expect.stringContaining(SETUP) });
	}
	expect(verifyWorker).not.toHaveBeenCalled();
	const changed = vi.fn();
	sessionModes().listeners.add(changed);
	delete shared[HOOK];
	expect(await command(h, START)).toEqual({
		type: "warning",
		message: "The Subagents hook is unavailable. Check that Subagents loaded and look for startup errors.\nSwarm remains on.",
	});
	shared[HOOK] = {};
	expect(await command(h, START)).toEqual({ type: "warning", message: `${INCOMPATIBLE}\nSwarm remains on.` });
	expect(changed).not.toHaveBeenCalled();
	expect((await command(h, "/foreman status")).message).toContain(SETUP);
	expect(entries(h)).toEqual([]);
	expect(h.requests).toEqual([]);
	expect(sessionModes().modes.get(h.sessionId)).toEqual(new Set(["swarm"]));
	expect(h.ui.statuses.get("swarm")).toBe("🐝 swarm");
});

it("warns on malformed saved choices and leaves RPC in setup until given explicit workers", async () => {
	await writeFile(join(sandbox.agentDir, "foreman.json"), JSON.stringify({ workers: [] }));
	const h = await start();
	expect((await command(h, "/foreman on")).message).toContain(SETUP);
	expect(h.ui.notes).toContainEqual({ type: "warning", message: expect.stringContaining("foreman.json") });
	expect(verifyWorker).not.toHaveBeenCalled();
	expect(entries(h)).toEqual([]);
	await command(h, START);
	const fresh = await start();
	await command(fresh, "/foreman on");
	expect(verifyWorker).toHaveBeenLastCalledWith(fresh.sessionId, POOL.workers, "high");
	expect(sessionModes().foreman?.get(fresh.sessionId)).toEqual(ARENA);
});

it("keeps verified workers active and warns when the preference cannot be written", async () => {
	await mkdir(join(sandbox.agentDir, "foreman.json"));
	const h = await start();
	await command(h, START);
	expect(h.ui.notes).toContainEqual({ type: "warning", message: expect.stringContaining("foreman.json") });
	expect(sessionModes().foreman?.get(h.sessionId)).toEqual(ARENA);
	expect(h.errors).toEqual([]);
});

it("keeps the current workers and mode when verifyWorker is not callable", async () => {
	const h = await start();
	await command(h, START);
	shared[HOOK] = { verifyWorker: true };
	expect(await command(h, "/foreman local/beta")).toEqual({ type: "warning", message: `${INCOMPATIBLE}\nForeman remains on.` });
	expect(sessionModes().modes.get(h.sessionId)).toEqual(new Set(["foreman"]));
	expect(sessionModes().foreman?.get(h.sessionId)).toEqual(ARENA);
	await command(h, "/foreman off");
	expect(await command(h, "/foreman on")).toEqual({ type: "warning", message: `${INCOMPATIBLE}\nSwarm and Foreman remain off.` });
	expect(sessionModes().modes.has(h.sessionId)).toBe(false);
	expect(entries(h)).toEqual([{ active: true, pool: ARENA }, { active: false }]);
});

it.each([
	{ workers: [{ provider: "local" }] }, { ...POOL, arena: false }, { ...POOL, arena: "true" }, { ...POOL, arena: null },
])("does not fall back to Swarm or inherit a model from an invalid stored pool %j", async pool => {
	const sessionManager = SessionManager.create(sandbox.cwd, sandbox.sessionDir);
	sessionManager.appendCustomEntry("swarm", { base: true });
	sessionManager.appendCustomEntry("foreman", { active: true, pool });
	const h = await start({ sessionManager });
	expect(sessionModes().modes.has(h.sessionId)).toBe(false);
	expect((await command(h, "/foreman on")).message).toContain(SETUP);
	expect(verifyWorker).not.toHaveBeenCalled();
	expect((await run(h, "initial")).messages).toEqual([expect.stringContaining("Swarm mode is off")]);
});

it("persists a branch-local concurrency limit without changing the verified pool or the cached prefix", async () => {
	const h = await start();
	expect((await command(h, "/foreman concurrency")).message).toContain("limit: 5");
	for (const value of ["0", "-1", "1.5", "1e2", "two", "2 extra", "9007199254740992"]) {
		expect((await command(h, `/foreman concurrency ${value}`)).type).toBe("warning");
	}
	expect(sessionModes().foreman?.get(h.sessionId)).toBeUndefined();
	await command(h, START);
	const first = await run(h, "original");
	const current = sessionModes().foreman?.get(h.sessionId);
	const before = h.session.sessionManager.getLeafId()!;
	expect((await command(h, "/foreman concurrency 2")).message).toContain("limit: 2");
	expect(sessionModes().foreman?.get(h.sessionId)).toBe(current);
	expect((await command(h, "/foreman status")).message).toContain("limit: 2");
	const next = await run(h, "after change");
	expect(next.request.systems).toEqual(first.request.systems);
	expect(next.messages).toEqual([expect.stringContaining("up to 2 outstanding matches")]);
	await command(h, "/foreman concurrency 2");
	expect((await run(h, "same")).messages).toEqual([]);
	expect(verifyWorker).toHaveBeenCalledOnce();
	const file = h.session.sessionFile!;
	await h.dispose();
	const resumed = await start({ sessionManager: SessionManager.open(file, sandbox.sessionDir) });
	expect((await command(resumed, "/foreman concurrency")).message).toContain("limit: 2");
	await resumed.session.navigateTree(before);
	expect((await command(resumed, "/foreman concurrency")).message).toContain("limit: 5");
	expect(resumed.errors).toEqual([]);
});

it("defaults to Arena only on activation and treats status and repeated switches as reads", async () => {
	const h = await start();
	const registry = sessionModes();
	const changes: (ForemanPool | undefined)[] = [];
	registry.listeners.add(id => { changes.push(registry.foreman?.get(id)); });
	expect((await command(h, "/foreman arena on")).type).toBe("warning");
	expect((await command(h, "/foreman arena")).message).toBe("Foreman Arena is off.");
	expect(registry.modes.get(h.sessionId)).toEqual(new Set(["swarm"]));
	expect(verifyWorker).not.toHaveBeenCalled();
	expect(entries(h)).toEqual([]);
	expect((await command(h, START)).message).toContain("Arena is on");
	for (const args of ["on extra", "yes", "local/beta"]) {
		expect(await command(h, `/foreman arena ${args}`)).toEqual({ type: "warning", message: expect.stringContaining("/foreman arena") });
	}
	for (const text of ["/foreman arena", "/foreman arena status", "/foreman arena on", "/foreman on", "/foreman status"]) {
		expect((await command(h, text)).message).toContain("Arena is on");
	}
	expect(h.ui.statuses.get("foreman")).toBe("👷 foreman");
	await command(h, "/foreman arena off");
	await command(h, "/foreman arena off");
	await command(h, "/foreman on");
	expect(verifyWorker).toHaveBeenCalledOnce();
	// A verifier returning an Arena pool cannot undo the user's opt-out.
	shared[HOOK] = { verifyWorker: () => ARENA };
	await command(h, START);
	expect((await command(h, "/foreman arena status")).message).toBe("Foreman Arena is off.");
	expect((await command(h, "/foreman arena on")).message).toContain("two workers");
	expect(changes).toEqual([ARENA, POOL, ARENA]);
	expect(entries(h)).toEqual(changes.map(pool => ({ active: true, pool })));
	expect(registry.modes.get(h.sessionId)).toEqual(new Set(["foreman"]));
	expect(h.requests).toEqual([]);
	expect(h.errors).toEqual([]);
});

it.each([true, false])("keeps Arena at %s through worker and thinking edits and picker confirmation", async enabled => {
	const h = await start({ mode: "tui" });
	const ctx = h.session.extensionRunner.createContext();
	vi.spyOn(ctx.modelRegistry, "getAvailable").mockReturnValue(
		POOL.workers.map(({ provider, modelId }) => ({ ...ctx.model!, provider, id: modelId, name: modelId })),
	);
	const selected = { workers: [...POOL.workers].reverse(), thinking: "low" };
	const single = { workers: [POOL.workers[0]] };
	const picker = vi.spyOn(h.ui.context, "custom").mockResolvedValueOnce(single).mockResolvedValue(selected);
	await command(h, "/foreman models");
	expect(sessionModes().foreman?.get(h.sessionId)).toEqual({ ...single, arena: true });
	if (!enabled) await command(h, "/foreman arena off");
	const mode = enabled ? { arena: true } : {};
	await command(h, "/foreman local/beta low");
	expect(sessionModes().foreman?.get(h.sessionId)).toEqual({ workers: [POOL.workers[1]], thinking: "low", ...mode });
	await command(h, "/foreman models");
	await command(h, "/foreman models");
	expect(picker).toHaveBeenCalledTimes(3);
	expect(sessionModes().foreman?.get(h.sessionId)).toEqual({ ...selected, ...mode });
	expect(entries(h)).toHaveLength(enabled ? 3 : 4);
	expect(h.errors).toEqual([]);
});

it.each(["/swarm", "/foreman off"])("starts in Arena again with saved workers after opting out and leaving via %s", async leave => {
	const h = await start();
	await command(h, START);
	await command(h, "/foreman arena off");
	expect((await run(h, "first")).messages).toEqual([expect.stringContaining("worker_slot")]);
	await command(h, leave);
	expect(sessionModes().foreman?.has(h.sessionId)).toBe(false);
	expect((await command(h, "/foreman arena on")).type).toBe("warning");
	expect((await command(h, "/foreman arena")).message).toBe("Foreman Arena is off.");
	expect((await run(h, "left")).messages).toEqual([expect.stringContaining("Foreman mode is off")]);
	await command(h, "/foreman on");
	expect(sessionModes().foreman?.get(h.sessionId)).toEqual(ARENA);
	expect((await run(h, "match")).messages).toEqual([expect.stringContaining("foreman_arena")]);
	expect(verifyWorker).toHaveBeenCalledTimes(2);
	expect(h.errors).toEqual([]);
});

it("publishes one complete switch to existing listeners, keeps other modes and remembers choices across toggles", async () => {
	const registry: SessionModesRegistry = { modes: new Map(), listeners: new Set() };
	shared[SESSION_MODES] = registry;
	const h = await start({ mode: "tui" });
	const id = h.sessionId;
	registry.modes.get(id)!.add("other");
	const changes: [string[], ForemanPool | undefined][] = [];
	registry.listeners.add(key => { changes.push([[...registry.modes.get(key) ?? []], registry.foreman?.get(key)]); });
	await command(h, START);
	expect(verifyWorker).toHaveBeenCalledWith(id, ["gateway/api/alpha", "local/beta"], "high");
	expect(h.ui.statuses.get("foreman")).toBe("👷 foreman");
	expect(h.ui.statuses.get("swarm")).toBeUndefined();
	await command(h, "/swarm off");
	await command(h, "/foreman on");
	expect((await command(h, "/foreman status")).message).toContain("thinking high)\n1. gateway/api/alpha (provider gateway/api)\n2. local/beta");
	expect((await command(h, "/foreman local/beta bad/missing")).message).toBe(`Unknown worker bad/missing.\nUse ${SETUP}.`);
	expect(entries(h)).toEqual([{ active: true, pool: ARENA }]);
	expect(changes).toEqual([[["other", "foreman"], ARENA]]);
	await command(h, "/swarm");
	await command(h, "/foreman off");
	expect(h.ui.statuses.get("swarm")).toBe("🐝 swarm");
	expect(h.ui.statuses.get("foreman")).toBeUndefined();
	await command(h, "/foreman");
	await command(h, "/foreman");
	expect(h.ui.statuses.get("foreman")).toBeUndefined();
	await command(h, "/foreman on");
	await command(h, "/swarm on");
	expect(changes).toEqual([
		[["other", "foreman"], ARENA], [["other", "swarm"], undefined], [["other", "foreman"], ARENA],
		[["other"], undefined], [["other", "foreman"], ARENA], [["other", "swarm"], undefined],
	]);
	expect(h.errors).toEqual([]);
});

it("overrides the original Swarm section without changing the cached prefix or repeating the pool", async () => {
	const h = await start();
	const { request: first } = await run(h, "initial");
	expect(first.system).toContain("<swarm>");
	await command(h, START);
	await command(h, "/foreman arena off");
	const { messages, request } = await run(h, "delegate");
	expect(request.systems).toEqual(first.systems);
	expect(request.conversation.slice(0, first.conversation.length)).toEqual(first.conversation);
	expect(messages).toHaveLength(1);
	for (const phrase of [
		"Swarm mode is off", "Foreman mode", "own the design", "acceptance checks", "magpie_quota", "worker_slot",
		"run_in_background: true", "worktree", "poll", "review todo", "independently run", "edge cases", "one targeted retry",
		"1. gateway/api/alpha (provider gateway/api)\n2. local/beta",
	]) {
		expect(messages[0]).toContain(phrase);
	}
	expect(h.session.sessionManager.getBranch()).toContainEqual(expect.objectContaining({ type: "custom_message", display: false, content: messages[0] }));
	expect((await run(h, "again")).messages).toEqual([]);
	await command(h, "/foreman local/beta gateway/api/alpha");
	const changed = await run(h, "reordered");
	expect(changed.request.systems).toEqual(first.systems);
	expect(changed.messages).toEqual([expect.stringContaining("1. local/beta\n2. gateway/api/alpha")]);
	expect(changed.messages[0]).not.toContain("thinking high");
	await command(h, "/swarm on");
	const back = await run(h, "return");
	expect(back.request.systems).toEqual(first.systems);
	expect(back.messages).toEqual([expect.stringContaining("Swarm mode 🐝 is on")]);
	expect(back.messages[0]).toContain("Foreman mode is off");
	expect((await run(h, "unchanged")).messages).toEqual([]);
	expect(h.errors).toEqual([]);
});

it("appends only Arena tool changes and hidden guidance after the cached prefix", async () => {
	const h = await start();
	const initial = await run(h, "initial");
	await command(h, START);
	await command(h, "/foreman arena off");
	const ordinary = await run(h, "ordinary");
	await command(h, "/foreman arena on");
	const arena = await run(h, "match");
	const tools = ["foreman_arena", "foreman_verdict"];
	expect(arena.request.system).toBe(initial.request.system);
	expect(arena.request.systems.slice(0, -1)).toEqual(initial.request.systems);
	const added = arena.request.systems.at(-1)!;
	expect(added.content).toBe("");
	expect(added.sections).toBeUndefined();
	expect(added.toolsAdded?.map(tool => tool.name)).toEqual(tools);
	expect(added.toolsRemoved).toBeUndefined();
	expect(arena.request.conversation.slice(0, ordinary.request.conversation.length)).toEqual(ordinary.request.conversation);
	expect(arena.messages).toHaveLength(1);
	const [message] = arena.messages;
	const reportGuidance = "instruct both workers to omit model, provider, branch, and timing details from their reports";
	for (const prompt of [ordinary.messages[0], message]) {
		expect(prompt).toContain("For Herder runs, use herder_step or herder_workflow");
		expect(prompt).toContain("Personally review the diff and check results before allowing integration");
	}
	expect(ordinary.messages[0]).not.toContain(reportGuidance);
	expect(ordinary.messages[0]).toContain("Herder selects one approved worker per writing attempt");
	expect(message).toContain("Herder runs each writing step as a blind match");
	expect(h.session.sessionManager.getBranch()).toContainEqual(expect.objectContaining({
		type: "custom_message", customType: "swarm", display: false, content: message,
	}));
	for (const phrase of [
		"Swarm mode is off. Foreman mode", "foreman_arena", "description", "self-contained prompt", "category", "up to 5 outstanding matches", "disjoint file boundaries", "completion order", reportGuidance,
		"quota", "clean Git HEAD", "isolated worktrees", "single-worker fallback", "End your turn immediately", "anonymous A/B",
		"untrusted", "identities or history", "Integrate nothing before the ballot", "reports and patches", "same tests on both anonymous Git trees", "before voting",
		"foreman_verdict with match_id", "'A', 'B', 'tie', 'neither' or 'inconclusive'", "reason", "identities and refs",
		"vote inconclusive", "out of board notes and ordinary replies", "integrate and verify", "foreman_verdict again with match_id", "adopted", "'both'", "repaired (boolean)",
	]) expect(message).toContain(phrase);
	expect(message).not.toMatch(/worker_slot|magpie_quota|gateway\/api\/alpha|local\/beta/);
	await command(h, "/foreman arena on");
	expect((await run(h, "same")).messages).toEqual([]);
	await command(h, "/foreman local/beta");
	const edited = await run(h, "edited");
	expect(edited.messages).toEqual([]);
	expect(edited.request.systems).toEqual(arena.request.systems);
	await command(h, START);
	await command(h, "/foreman arena off");
	const off = await run(h, "off");
	expect(off.request.system).toBe(initial.request.system);
	expect(off.request.systems.slice(0, -1)).toEqual(arena.request.systems);
	const removed = off.request.systems.at(-1)!;
	expect(removed.content).toBe("");
	expect(removed.sections).toBeUndefined();
	expect(removed.toolsAdded).toBeUndefined();
	expect(removed.toolsRemoved).toEqual(tools.map(name => ({ name })));
	expect(off.messages).toEqual(ordinary.messages);
	expect(off.messages[0]).not.toContain("foreman_arena");
	expect((await run(h, "still off")).messages).toEqual([]);
	expect(h.errors).toEqual([]);
});

it("resumes an older Foreman entry without Arena until the next activation", async () => {
	const sessionManager = SessionManager.create(sandbox.cwd, sandbox.sessionDir);
	sessionManager.appendCustomEntry("foreman", { active: true, pool: POOL });
	const h = await start({ sessionManager });
	await command(h, "/foreman on");
	expect(sessionModes().foreman?.get(h.sessionId)).toEqual(POOL);
	expect((await run(h, "legacy")).messages).toEqual([expect.stringContaining("worker_slot")]);
	expect(verifyWorker).not.toHaveBeenCalled();
	await command(h, "/foreman off");
	await command(h, "/foreman on");
	expect(sessionModes().foreman?.get(h.sessionId)).toEqual(ARENA);
	expect(verifyWorker).toHaveBeenCalledOnce();
	expect(h.errors).toEqual([]);
});

it("resumes Arena and restores the branch's setting across tree navigation, fork and compaction", async () => {
	const h = await start();
	await command(h, START);
	await command(h, "/foreman arena off");
	await run(h, "ordinary");
	const before = h.session.sessionManager.getLeafId()!;
	await command(h, "/foreman arena on");
	const arena = await run(h, "match");
	const after = h.session.sessionManager.getLeafId()!;
	const file = h.session.sessionFile!;
	await h.dispose();
	const resumed = await start({ sessionManager: SessionManager.open(file, sandbox.sessionDir) });
	const pool = () => sessionModes().foreman?.get(resumed.sessionId);
	expect(pool()).toEqual(ARENA);
	expect((await run(resumed, "resume")).messages).toEqual([]);
	await resumed.session.navigateTree(before);
	expect(pool()).toEqual(POOL);
	await resumed.session.navigateTree(after);
	expect(pool()).toEqual(ARENA);
	await resumed.runtime.fork(after, { position: "at" });
	expect(pool()).toEqual(ARENA);
	expect((await run(resumed, "fork")).messages).toEqual([]);
	await resumed.session.compact();
	expect((await run(resumed, "compacted")).messages).toEqual(arena.messages);
	expect(verifyWorker).toHaveBeenCalledOnce();
	expect(resumed.errors).toEqual([]);
});

it("sends the initial choices without Magpie, restores them after compaction and cancels them on off", async () => {
	const h = await start();
	await command(h, START);
	await command(h, "/foreman arena off");
	const first = await run(h, "first");
	expect(first.request.system).not.toContain("gateway/api/alpha");
	expect(first.messages).toEqual([expect.stringContaining("1. gateway/api/alpha")]);
	expect((await run(h, "second")).messages).toEqual([]);
	await h.session.compact();
	expect((await run(h, "after compaction")).messages).toEqual(first.messages);
	expect((await run(h, "retained")).messages).toEqual([]);
	await command(h, "/foreman off");
	expect((await run(h, "off")).messages).toEqual([expect.stringContaining("Foreman mode is off")]);
	expect((await run(h, "still off")).messages).toEqual([]);
	expect(h.errors).toEqual([]);
});

it("restores exact choices by branch on reload, tree and fork without resolving names again", async () => {
	const h = await start();
	await run(h, "initial");
	const before = h.session.sessionManager.getLeafId()!;
	await command(h, START);
	await command(h, "/foreman arena off");
	const { messages } = await run(h, "first");
	const prompt = h.session.sessionManager.getBranch().findLast(entry => entry.type === "message" && entry.message.role === "user")!;
	const after = h.session.sessionManager.getLeafId()!;
	await command(h, "/foreman local/beta");
	await run(h, "second");
	const registry = sessionModes();
	const original = h.sessionId;
	await h.session.reload();
	expect(registry.foreman?.get(original)).toEqual({ workers: [POOL.workers[1]] });
	expect((await run(h, "restored")).messages).toEqual([]);
	await h.session.navigateTree(before);
	expect(registry.foreman?.has(original)).toBe(false);
	expect(verifyWorker).toHaveBeenCalledTimes(2);
	await command(h, "/foreman on");
	expect(registry.foreman?.get(original)).toEqual({ workers: [POOL.workers[1]], arena: true });
	await h.session.navigateTree(prompt.id);
	expect(registry.foreman?.get(original)).toEqual(POOL);
	expect((await run(h, "edited")).messages).toEqual(messages);
	await h.session.navigateTree(after);
	await h.runtime.fork(after, { position: "at" });
	const fork = h.sessionId;
	expect(fork).not.toBe(original);
	expect(registry.foreman?.has(original)).toBe(false);
	expect(registry.foreman?.get(fork)).toEqual(POOL);
	expect((await run(h, "forked")).messages).toEqual([]);
	await h.runtime.newSession();
	expect(registry.foreman?.has(fork)).toBe(false);
	expect(registry.modes.get(h.sessionId)).toEqual(new Set(["swarm"]));
	expect(verifyWorker).toHaveBeenCalledTimes(3);
	expect(h.errors).toEqual([]);
});

it("keeps the newer owner's mode and pool when two runtimes open the same file", async () => {
	const old = await start();
	await command(old, START);
	await run(old, "persist");
	const newer = await start({ sessionManager: SessionManager.open(old.session.sessionFile!, sandbox.sessionDir) });
	const id = newer.sessionId;
	expect(id).toBe(old.sessionId);
	expect(sessionModes().foreman?.get(id)).toEqual(ARENA);
	await old.dispose();
	expect(sessionModes().modes.get(id)).toEqual(new Set(["foreman"]));
	expect(sessionModes().foreman?.get(id)).toEqual(ARENA);
	await newer.dispose();
	expect(sessionModes().modes.has(id)).toBe(false);
	expect(sessionModes().foreman?.has(id)).toBe(false);
});

it("ignores a picker confirmed after a newer runtime took over the session", async () => {
	const old = await start({ mode: "tui" });
	await command(old, START);
	await run(old, "persist");
	let confirm!: (pool: ForemanPool) => void;
	const opened = new Promise<void>(resolve => {
		vi.spyOn(old.ui.context, "custom").mockImplementationOnce(() => {
			resolve();
			return new Promise<any>(done => { confirm = done; });
		});
	});
	const picking = old.session.prompt("/foreman models");
	await opened;
	const newer = await start({ sessionManager: SessionManager.open(old.session.sessionFile!, sandbox.sessionDir) });
	await command(newer, "/foreman local/beta low");
	const notes = [...old.ui.notes];

	confirm({ workers: [POOL.workers[0]] });
	await picking;
	const chosen = { workers: [POOL.workers[1]], thinking: "low" };
	expect(sessionModes().foreman?.get(newer.sessionId)).toEqual({ ...chosen, arena: true });
	expect(JSON.parse(await readFile(join(sandbox.agentDir, "foreman.json"), "utf8"))).toEqual(chosen);
	expect(entries(old)).toEqual([{ active: true, pool: ARENA }]);
	expect(old.ui.notes).toEqual(notes);
	await old.dispose();
	await newer.dispose();
});

it("shares board commands and updates only the active footer with live blockers", async () => {
	const h = await start();
	await command(h, START);
	const card = (id: string, status: SwarmCard["status"]): SwarmCard => ({
		id, title: id, status, createdAt: 1, updatedAt: 1, createdBy: "coordinator", updatedBy: "coordinator",
	});
	const board: SwarmBoard = { version: 1, sessionId: h.sessionId, updatedAt: 1, cards: [card("c1", "blocked"), card("c2", "done")] };
	swarmBoards().boards.set(h.sessionId, board);
	for (const listener of [...swarmBoards().listeners]) listener(board);
	expect(h.ui.statuses.get("foreman")).toBe("👷 foreman · 1 blocked");
	expect((await command(h, "/foreman board")).message).toBe(formatBoard(board));
	expect((await command(h, "/foreman board clear")).message).toBe("Cleared 1 settled card.");
	expect(swarmBoards().boards.get(h.sessionId)?.cards).toEqual([board.cards[0]]);
	await command(h, "/swarm on");
	expect(h.ui.statuses.get("swarm")).toBe("🐝 swarm · 1 blocked");
	expect(h.ui.statuses.get("foreman")).toBeUndefined();
});

it.each(["print", "json", "subagent", "herder"] as const)("leaves %s sessions alone", async kind => {
	const sessionManager = SessionManager.create(sandbox.cwd, sandbox.sessionDir);
	const child = kind === "subagent" || kind === "herder";
	if (child) sessionManager.appendCustomEntry("pi-extensions.session-link", { kind });
	const h = await start({ sessionManager, mode: child ? "rpc" : kind });
	expect((await command(h, START)).message).toContain("top-level TUI and RPC");
	expect((await command(h, "/foreman arena on")).message).toContain("top-level TUI and RPC");
	expect(verifyWorker).not.toHaveBeenCalled();
	expect(entries(h)).toEqual([]);
	expect(h.ui.statuses.has("foreman")).toBe(false);
	expect(sessionModes().modes.has(h.sessionId)).toBe(false);
});
