import { createEventBus, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import type { ForemanPool } from "../../session-modes.ts";
import { prepareArenaPair, readArenaQuota, type ArenaQuota } from "../arena-pairs.ts";

const magpie = (modelId: string) => ({ provider: "magpie", modelId });
const local = { provider: "local", modelId: "four" };
const pool = { workers: [magpie("east/one"), magpie("east/two"), magpie("west/three"), local] };
const quotas: ArenaQuota[] = [
	{ slot: 3, status: "available", providerGroup: "west" },
	{ slot: 1, status: "available", providerGroup: "east" },
	{ slot: 2, status: "available", providerGroup: "east" },
];

function pair(workers: ForemanPool, rows: readonly ArenaQuota[] = [], used: readonly string[] = [], random = () => 0) {
	const choice = prepareArenaPair(workers, rows);
	if (choice.kind !== "pair") throw new Error(`Expected a pair, got ${choice.kind}`);
	return choice.draw(used, [], random);
}

it("assigns equal probability to the six unordered pairs and skips drawn ranks without retrying", () => {
	const ranks = (used: string[], count: number) => Array.from({ length: count }, (_, i) =>
		pair(pool, [], used, () => (i + 0.5) / count));
	const first = ranks([], 6);
	expect(first.map(p => p.slots.join()).sort()).toEqual(["1,2", "1,3", "1,4", "2,3", "2,4", "3,4"]);
	const used = [first[1].key, first[4].key];
	expect(ranks([...used, ...used, "stale"], 4)).toEqual(first.filter(p => !used.includes(p.key)));
});

it("prefers verified separate groups, then shared headroom, and still draws every pair once each cycle", () => {
	let used: string[] = [];
	for (let cycle = 0; cycle < 2; cycle++) {
		const slots: number[][] = [];
		for (let i = 0; i < 6; i++) {
			const choice = pair(pool, quotas, used, () => 0.75);
			expect(choice.reset).toBe(cycle > 0 && i === 0);
			if (choice.reset) used = [];
			expect(used).not.toContain(choice.key);
			used.push(choice.key);
			slots.push(choice.slots);
		}
		expect(slots.slice(0, 2).sort()).toEqual([[1, 3], [2, 3]]);
		expect(slots[2]).toEqual([1, 2]);
		expect(slots.slice(3).sort()).toEqual([[1, 4], [2, 4], [3, 4]]);
	}
});

it("balances simultaneous pairs by canonical route without overriding headroom or skipping a pair", () => {
	const first = pair(pool);
	const plan = prepareArenaPair(pool, []);
	if (plan.kind !== "pair") throw new Error("Expected multiple workers");
	expect(plan.draw([first.key], [first.key], () => 0).slots).toEqual([3, 4]);
	expect(plan.draw([first.key], [], () => 0).slots).toEqual([1, 3]);
	const verified = prepareArenaPair(pool, quotas);
	if (verified.kind !== "pair") throw new Error("Expected multiple workers");
	expect(verified.draw([], [first.key], () => 0).slots).toEqual([1, 3]);
	const alias = prepareArenaPair({ workers: [magpie("one"), ...pool.workers.slice(1)] }, [
		{ slot: 1, status: "unknown", canonicalId: "east/one" },
	]);
	if (alias.kind !== "pair") throw new Error("Expected multiple workers");
	expect(alias.draw([], [first.key], () => 0).slots).toEqual([3, 4]);
});

it("does not assume an unobserved provider group is independent", () => {
	const rows: ArenaQuota[] = [
		{ slot: 1, status: "available", providerGroup: "east" },
		{ slot: 2, status: "unknown", providerGroup: "west" },
		{ slot: 3, status: "unknown", providerGroup: "east" },
	];
	const first = pair(pool, rows, [], () => 0.99);
	expect(first.slots).toEqual([1, 2]);
	expect(pair(pool, rows, [first.key], () => 0.99).slots).toEqual([1, 4]);
});

it("excludes exhausted groups, including unknown siblings, and keeps the original slot for fallback", () => {
	const rows: ArenaQuota[] = [
		{ slot: 1, status: "exhausted", providerGroup: "east" },
		{ slot: 2, status: "unknown", providerGroup: "east" },
		{ slot: 3, status: "available", providerGroup: "west" },
		{ slot: 4, status: "unknown" },
		{ slot: 99, status: "exhausted", providerGroup: "west" },
	];
	const only = pair(pool, rows);
	expect(only.slots).toEqual([3, 4]);
	expect(pair(pool, rows, [only.key])).toEqual({ ...only, reset: true });
	expect(pair(pool, quotas, [only.key]).reset).toBe(false);
	rows[2].status = "exhausted";
	expect(prepareArenaPair(pool, rows)).toEqual({ kind: "single", slot: 4 });
	rows[3].status = "exhausted";
	expect(prepareArenaPair(pool, rows)).toEqual({ kind: "none" });
});

it("collapses Magpie aliases into one opponent and preserves history across slot and alias changes", () => {
	const alias = magpie("one"), route = magpie("east/one");
	const rows: ArenaQuota[] = [
		{ slot: 1, status: "unknown", canonicalId: "east/one" },
		{ slot: 3, status: "available", canonicalId: "east/one" },
	];
	const choice = pair({ workers: [alias, local, route] }, rows);
	expect(choice.slots).toEqual([2, 3]);
	expect(pair({ workers: [alias, local] }, rows, [choice.key])).toEqual({ ...choice, slots: [1, 2], reset: true });
	expect(prepareArenaPair({ workers: [alias, route] }, rows)).toEqual({ kind: "single", slot: 1 });
	rows[0].status = "exhausted";
	expect(prepareArenaPair({ workers: [alias, local, route] }, rows)).toEqual({ kind: "single", slot: 2 });
});

it("keeps equal model IDs at different providers and distinguishes both splits of a slash-containing route", () => {
	const a = { provider: "gateway/api", modelId: "same" };
	const b = { provider: "gateway", modelId: "api/same" };
	const c = { provider: "other", modelId: "same" };
	const rows: ArenaQuota[] = [{ slot: 1, status: "unknown", canonicalId: "unrelated" }];
	const first = pair({ workers: [a, c] }, rows);
	expect(pair({ workers: [c, a] }).key).toBe(first.key);
	expect(pair({ workers: [b, c] }).key).not.toBe(first.key);
	expect(pair({ workers: [a, b] }).slots).toEqual([1, 2]);
});

it("can select the final pair of a large pool in one bounded draw", () => {
	const workers = Array.from({ length: 10_000 }, (_, i) => ({ provider: "local", modelId: String(i) }));
	const random = vi.fn(() => 1 - Number.EPSILON);
	expect(pair({ workers }, [], [], random).slots).toEqual([9_999, 10_000]);
	expect(random).toHaveBeenCalledTimes(1);
});

afterEach(() => { vi.unstubAllGlobals(); });

function request(signal?: AbortSignal) {
	const events = createEventBus();
	const pi = { events } as unknown as ExtensionAPI;
	const controller = new AbortController();
	const foreman = new Map<string, ForemanPool>([["session", pool]]);
	vi.stubGlobal(Symbol.for("pi-extensions.session-modes"), { foreman });
	const catalog = pool.workers.map(({ provider, modelId }) => ({ provider, id: modelId }));
	const ctx = {
		signal, sessionManager: { getSessionId: () => "session" },
		modelRegistry: { getAvailable: () => catalog, find: () => undefined },
	} as unknown as ExtensionContext;
	const read = async () => (await readArenaQuota(pi, ctx, controller.signal)).rows;
	const listen = (response: Promise<readonly ArenaQuota[]>) => {
		const listener = vi.fn((data: unknown) => {
			(data as { respond: (result: typeof response) => void }).respond(response);
		});
		events.on("pi-extensions.foreman-quota", listener);
		return listener;
	};
	return { read, listen, controller, ctx, catalog, foreman };
}

it("keeps available slots eligible without a quota listener and skips models removed from the catalog", async () => {
	const { read, catalog } = request();
	const rows = await read();
	expect(rows.map(row => row.status)).toEqual(["unknown", "unknown", "unknown", "unknown"]);
	expect(pair(pool, rows).slots).toEqual([1, 2]);
	catalog.splice(0, 3);
	expect(prepareArenaPair(pool, await read())).toEqual({ kind: "single", slot: 4 });
});

it("awaits the structured response and excludes a missing exact model without exhausting its group", async () => {
	const { read, listen, controller, ctx, catalog } = request();
	const listener = listen(Promise.resolve(quotas));
	catalog[0] = { provider: "magpie/east", id: "one" };
	const rows = await read();
	expect(listener).toHaveBeenCalledWith({ ctx, signal: controller.signal, respond: expect.any(Function) });
	expect(rows).toEqual([{ slot: 1, status: "exhausted" }, quotas[2], quotas[0], { slot: 4, status: "unknown" }]);
	expect(pair(pool, rows).slots).toEqual([2, 3]);
});

it("discards readings when the published pool changes during the request", async () => {
	const { read, listen, foreman } = request();
	listen(Promise.resolve(quotas));
	const result = read();
	foreman.set("session", { workers: [local] });
	expect(await result).toEqual([]);
});

it.each(["tool", "turn"])("stops waiting on %s cancellation and skips pre-aborted requests", async source => {
	const turn = new AbortController();
	const { read, listen, controller } = request(turn.signal);
	const listener = listen(new Promise(() => {}));
	const result = read();
	(source === "tool" ? controller : turn).abort();
	expect(await result).toEqual([]);
	expect(await read()).toEqual([]);
	expect(listener).toHaveBeenCalledTimes(1);
});
