import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sessionModes, type ForemanPool } from "./session-modes.ts";

export type ForemanQuota = {
	slot: number;
	canonicalId?: string;
	providerGroup?: string;
	status: "available" | "exhausted" | "unknown";
};

const identity = (provider: string, modelId: string) => JSON.stringify([provider, modelId]);

export async function readForemanQuota(pi: ExtensionAPI, ctx: ExtensionContext, signal: AbortSignal): Promise<readonly ForemanQuota[]> {
	const cancel = ctx.signal ? AbortSignal.any([signal, ctx.signal]) : signal;
	if (cancel.aborted) return [];
	let response: Promise<readonly ForemanQuota[]> | undefined;
	pi.events.emit("pi-extensions.foreman-quota", {
		ctx, signal, respond: (result: Promise<readonly ForemanQuota[]>) => { response = result; },
	});
	// Catalog availability still matters when no Magpie extension supplies quota.
	const id = ctx.sessionManager.getSessionId();
	const pool = sessionModes().foreman?.get(id);
	const rows = response ? await waitForQuota(response, cancel) : [];
	if (cancel.aborted || pool !== sessionModes().foreman?.get(id)) return [];
	if (!pool) return rows;

	const available = new Set(ctx.modelRegistry.getAvailable().map(model => identity(model.provider, model.id)));
	const bySlot = new Map(rows.map(row => [row.slot, row]));
	return pool.workers.map(({ provider, modelId }, i): ForemanQuota => {
		const slot = i + 1;
		const row = bySlot.get(slot);
		// A missing catalog entry disqualifies just this slot. Keep any actual group exhaustion.
		if (row?.status === "exhausted") return row;
		if (!available.has(identity(provider, modelId))) return { slot, status: "exhausted" };
		return row ?? { slot, status: "unknown" };
	});
}

function waitForQuota(response: Promise<readonly ForemanQuota[]>, signal: AbortSignal): Promise<readonly ForemanQuota[]> {
	return new Promise((resolve, reject) => {
		const abort = () => resolve([]);
		signal.addEventListener("abort", abort, { once: true });
		response.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
		if (signal.aborted) abort();
	});
}

export type ForemanCandidate = { slot: number; id: string; verified: boolean; group?: string };

/** One representative per eligible route, ordered by slot, with shared exhaustion applied across aliases. */
export function foremanCandidates(pool: ForemanPool, rows: readonly ForemanQuota[]) {
	const bySlot = new Map(rows.map(row => [row.slot, row]));
	const exhaustedGroups = new Set<string>();
	const exhaustedRoutes = new Set<string>();
	for (const { slot, status, providerGroup, canonicalId } of rows) {
		const worker = pool.workers[slot - 1];
		if (!worker || status !== "exhausted") continue;
		if (providerGroup) exhaustedGroups.add(providerGroup);
		if (worker.provider === "magpie" && canonicalId) exhaustedRoutes.add(canonicalId);
	}

	const models = new Map<string, ForemanCandidate>();
	for (const [i, { provider, modelId }] of pool.workers.entries()) {
		const slot = i + 1;
		const row = bySlot.get(slot);
		const group = row?.providerGroup;
		if (row?.status === "exhausted" || (group && exhaustedGroups.has(group))) continue;
		const route = provider === "magpie" ? row?.canonicalId ?? modelId : modelId;
		if (provider === "magpie" && exhaustedRoutes.has(route)) continue;
		const id = identity(provider, route);
		// Unknown quota stays eligible for providers that never report Magpie quota.
		const verified = row?.status === "available";
		const previous = models.get(id);
		if (previous && (previous.verified || !verified)) continue;
		models.delete(id); // Keep representatives in ascending slot order when replacing an alias.
		models.set(id, { slot, id, verified, group });
	}
	return models;
}
