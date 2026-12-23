import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sessionModes, type ForemanPool } from "../session-modes.ts";

export type ArenaQuota = {
	slot: number;
	canonicalId?: string;
	providerGroup?: string;
	status: "available" | "exhausted" | "unknown";
};

export type ArenaChoice =
	| { kind: "pair"; slots: [number, number]; key: string; reset: boolean }
	| { kind: "single"; slot: number }
	| { kind: "none" };

const identity = (provider: string, modelId: string) => JSON.stringify([provider, modelId]);

export async function readArenaQuota(pi: ExtensionAPI, ctx: ExtensionContext, signal: AbortSignal): Promise<readonly ArenaQuota[]> {
	const cancel = ctx.signal ? AbortSignal.any([signal, ctx.signal]) : signal;
	if (cancel.aborted) return [];
	let response: Promise<readonly ArenaQuota[]> | undefined;
	pi.events.emit("pi-extensions.foreman-quota", {
		ctx, signal, respond: (result: Promise<readonly ArenaQuota[]>) => { response = result; },
	});
	// Catalog availability still matters when no Magpie extension supplies quota.
	const id = ctx.sessionManager.getSessionId();
	const pool = sessionModes().foreman?.get(id);
	const rows = response ? await waitForQuota(response, cancel) : [];
	if (cancel.aborted || pool !== sessionModes().foreman?.get(id)) return [];
	if (!pool) return rows;

	const available = new Set(ctx.modelRegistry.getAvailable().map(model => identity(model.provider, model.id)));
	const bySlot = new Map(rows.map(row => [row.slot, row]));
	return pool.workers.map(({ provider, modelId }, i): ArenaQuota => {
		const slot = i + 1;
		const row = bySlot.get(slot);
		// A missing catalog entry disqualifies just this slot. Keep any actual group exhaustion.
		if (row?.status === "exhausted") return row;
		if (!available.has(identity(provider, modelId))) return { slot, status: "exhausted" };
		return row ?? { slot, status: "unknown" };
	});
}

function waitForQuota(response: Promise<readonly ArenaQuota[]>, signal: AbortSignal): Promise<readonly ArenaQuota[]> {
	return new Promise((resolve, reject) => {
		const abort = () => resolve([]);
		signal.addEventListener("abort", abort, { once: true });
		response.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
		if (signal.aborted) abort();
	});
}

type Candidate = { slot: number; id: string; verified: boolean; group?: string; counts: number[] };

// Each verified slot is worth two tiers. Only two known, distinct groups break a tie.
const emptyCounts = () => [0, 0, 0, 0, 0, 0];
function tier(a: Candidate, b: Candidate): number {
	return 2 * (Number(a.verified) + Number(b.verified)) + Number(!!a.group && !!b.group && a.group !== b.group);
}

function candidates(pool: ForemanPool, rows: readonly ArenaQuota[]) {
	const bySlot = new Map(rows.map(row => [row.slot, row]));
	const exhaustedGroups = new Set<string>();
	const exhaustedRoutes = new Set<string>();
	for (const { slot, status, providerGroup, canonicalId } of rows) {
		const worker = pool.workers[slot - 1];
		if (!worker || status !== "exhausted") continue;
		if (providerGroup) exhaustedGroups.add(providerGroup);
		if (worker.provider === "magpie" && canonicalId) exhaustedRoutes.add(canonicalId);
	}

	const models = new Map<string, Candidate>();
	for (const [i, { provider, modelId }] of pool.workers.entries()) {
		const slot = i + 1;
		const row = bySlot.get(slot);
		const group = row?.providerGroup;
		if (row?.status === "exhausted" || (group && exhaustedGroups.has(group))) continue;
		const route = provider === "magpie" ? row?.canonicalId ?? modelId : modelId;
		if (provider === "magpie" && exhaustedRoutes.has(route)) continue;
		const id = identity(provider, route);
		// Recommend verified headroom first. Unknown or missing quota stays eligible as an
		// unverified fallback, including approved providers that never report Magpie quota.
		const verified = row?.status === "available";
		const previous = models.get(id);
		if (previous && (previous.verified || !verified)) continue;
		models.delete(id); // Keep representatives in ascending slot order when replacing an alias.
		models.set(id, { slot, id, verified, group, counts: emptyCounts() });
	}
	return models;
}

// JSON escapes tabs inside either exact provider/model tuple, including slash-containing IDs.
const pairKey = (a: Candidate, b: Candidate) => a.id < b.id ? `${a.id}\t${b.id}` : `${b.id}\t${a.id}`;

/** Count each unordered pair at its later slot. This takes linear space and time in the pool and history. */
function countPartners(models: Map<string, Candidate>, drawn: Set<string>): boolean {
	let used = 0;
	for (const key of drawn) {
		const [first, second, extra] = key.split("\t");
		const a = models.get(first), b = models.get(second);
		if (!a || !b || first >= second || extra !== undefined) continue;
		const later = a.slot > b.slot ? a : b;
		later.counts[tier(a, b)]--;
		used++;
	}
	const reset = used === models.size * (models.size - 1) / 2;
	if (reset) drawn.clear();

	// Count earlier slots by verification and group without enumerating the quadratic pair list.
	const earlier = Array.from({ length: 2 }, () => ({ total: 0, grouped: 0, groups: new Map<string, number>() }));
	for (const model of models.values()) {
		if (reset) model.counts.fill(0);
		for (const [verified, bucket] of earlier.entries()) {
			const base = 2 * (Number(model.verified) + verified);
			const distinct = model.group ? bucket.grouped - (bucket.groups.get(model.group) ?? 0) : 0;
			model.counts[base] += bucket.total - distinct;
			model.counts[base + 1] += distinct;
		}
		const bucket = earlier[Number(model.verified)];
		bucket.total++;
		if (model.group) {
			bucket.grouped++;
			bucket.groups.set(model.group, (bucket.groups.get(model.group) ?? 0) + 1);
		}
	}
	return reset;
}

export function chooseArenaPair(
	pool: ForemanPool, rows: readonly ArenaQuota[], used: readonly string[], random: () => number = Math.random,
): ArenaChoice {
	const models = candidates(pool, rows);
	if (!models.size) return { kind: "none" };
	if (models.size === 1) return { kind: "single", slot: models.values().next().value!.slot };
	const drawn = new Set(used);
	const reset = countPartners(models, drawn);
	const totals = emptyCounts();
	for (const model of models.values()) model.counts.forEach((count, i) => { totals[i] += count; });
	const best = totals.findLastIndex(count => count > 0);
	// One uniform rank among the best remaining pairs. Lower tiers get their turn before reset.
	let rank = Math.floor(random() * totals[best]);
	for (const b of models.values()) {
		if (rank >= b.counts[best]) {
			rank -= b.counts[best];
			continue;
		}
		for (const a of models.values()) {
			if (a === b) break;
			if (tier(a, b) !== best) continue;
			const key = pairKey(a, b);
			if (!drawn.has(key) && rank-- === 0) return { kind: "pair", slots: [a.slot, b.slot], key, reset };
		}
		break;
	}
	throw new Error("Arena pair rank is outside the remaining pool.");
}
