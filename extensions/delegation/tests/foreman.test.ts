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
const verifyWorker = vi.fn((_id: string, models: string[], thinking?: string) => {
	const workers = models.map(name => {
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

it("keeps the current workers and mode when verifyWorker is not callable", async () => {
	const h = await start();
	await command(h, START);
	shared[HOOK] = { verifyWorker: true };
	expect(await command(h, "/foreman local/beta")).toEqual({ type: "warning", message: `${INCOMPATIBLE}\nForeman remains on.` });
	expect(sessionModes().modes.get(h.sessionId)).toEqual(new Set(["foreman"]));
	expect(sessionModes().foreman?.get(h.sessionId)).toEqual(POOL);
	await command(h, "/foreman off");
	expect(await command(h, "/foreman on")).toEqual({ type: "warning", message: `${INCOMPATIBLE}\nSwarm and Foreman remain off.` });
	expect(sessionModes().modes.has(h.sessionId)).toBe(false);
	expect(entries(h)).toEqual([{ active: true, pool: POOL }, { active: false }]);
});

it("does not fall back to Swarm or inherit a model from an invalid stored pool", async () => {
	const sessionManager = SessionManager.create(sandbox.cwd, sandbox.sessionDir);
	sessionManager.appendCustomEntry("swarm", { base: true });
	sessionManager.appendCustomEntry("foreman", { active: true, pool: { workers: [{ provider: "local" }] } });
	const h = await start({ sessionManager });
	expect(sessionModes().modes.has(h.sessionId)).toBe(false);
	expect((await command(h, "/foreman on")).message).toContain(SETUP);
	expect(verifyWorker).not.toHaveBeenCalled();
	expect((await run(h, "initial")).messages).toEqual([expect.stringContaining("Swarm mode is off")]);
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
	expect(entries(h)).toEqual([{ active: true, pool: POOL }]);
	expect(changes).toEqual([[["other", "foreman"], POOL]]);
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
		[["other", "foreman"], POOL], [["other", "swarm"], undefined], [["other", "foreman"], POOL],
		[["other"], undefined], [["other", "foreman"], POOL], [["other", "swarm"], undefined],
	]);
	expect(h.errors).toEqual([]);
});

it("overrides the original Swarm section without changing the cached prefix or repeating the pool", async () => {
	const h = await start();
	const { request: first } = await run(h, "initial");
	expect(first.system).toContain("<swarm>");
	await command(h, START);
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

it("sends the initial choices without Magpie, restores them after compaction and cancels them on off", async () => {
	const h = await start();
	await command(h, START);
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
	expect((await command(h, "/foreman on")).message).toContain(SETUP);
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
	expect(verifyWorker).toHaveBeenCalledTimes(2);
	expect(h.errors).toEqual([]);
});

it("keeps the newer owner's mode and pool when two runtimes open the same file", async () => {
	const old = await start();
	await command(old, START);
	await run(old, "persist");
	const newer = await start({ sessionManager: SessionManager.open(old.session.sessionFile!, sandbox.sessionDir) });
	const id = newer.sessionId;
	expect(id).toBe(old.sessionId);
	expect(sessionModes().foreman?.get(id)).toEqual(POOL);
	await old.dispose();
	expect(sessionModes().modes.get(id)).toEqual(new Set(["foreman"]));
	expect(sessionModes().foreman?.get(id)).toEqual(POOL);
	await newer.dispose();
	expect(sessionModes().modes.has(id)).toBe(false);
	expect(sessionModes().foreman?.has(id)).toBe(false);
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
	expect(verifyWorker).not.toHaveBeenCalled();
	expect(entries(h)).toEqual([]);
	expect(h.ui.statuses.has("foreman")).toBe(false);
	expect(sessionModes().modes.has(h.sessionId)).toBe(false);
});
