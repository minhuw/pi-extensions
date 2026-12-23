import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { MagpieModel } from "./model-aliases.ts";
import {
	fetchMagpieQuotaCards, magpieConnection, providerFor, queryMagpieQuotas, QuotaLookupError,
	quotaModelRoute, quotaWindowReading, validQuotaId, type ProviderQuota,
} from "./quota.ts";

// Magpie also ships independently of the extension that publishes Foreman mode.
const SESSION_MODES = Symbol.for("pi-extensions.session-modes");
interface Worker { provider: string; modelId: string }
interface ForemanPool { workers: readonly Worker[]; thinking?: string }
interface SessionModes {
	modes: Map<string, Set<string>>;
	foreman?: Map<string, ForemanPool>;
}

function foremanPool(ctx: ExtensionContext): ForemanPool | undefined {
	const id = ctx.sessionManager.getSessionId();
	const registry = (globalThis as { [SESSION_MODES]?: SessionModes })[SESSION_MODES];
	if (!id || !(registry?.modes instanceof Map) || !(registry.foreman instanceof Map)) return undefined;
	const modes = registry.modes.get(id);
	if (!(modes instanceof Set) || !modes.has("foreman")) return undefined;
	const pool = registry.foreman.get(id);
	if (!pool || !Array.isArray(pool.workers) || !pool.workers.length || (pool.thinking !== undefined && typeof pool.thinking !== "string")) return undefined;
	for (const worker of pool.workers) {
		if (typeof worker?.provider !== "string" || typeof worker.modelId !== "string") return undefined;
	}
	return pool;
}

type RegisteredWorker = { issue: string } | { model: MagpieModel; route: ReturnType<typeof quotaModelRoute> };
function registeredWorker(ctx: ExtensionContext, worker: Worker): RegisteredWorker {
	if (worker.provider !== "magpie") return { issue: "non-Magpie model" };
	let model: MagpieModel | undefined;
	try { model = ctx.modelRegistry.find("magpie", worker.modelId) as MagpieModel | undefined; }
	catch { return { issue: "catalog unavailable" }; }
	if (model?.provider !== "magpie" || model.id !== worker.modelId) return { issue: "model missing from catalog" };
	return { model, route: quotaModelRoute(model) };
}

interface QuotaSlot {
	slot: number;
	canonicalId?: string;
	providerGroup?: string;
	status: "available" | "exhausted" | "unknown";
}
interface QuotaRequest {
	ctx: ExtensionContext;
	signal: AbortSignal;
	respond: (result: Promise<readonly QuotaSlot[]>) => void;
}
type Snapshot = Awaited<ReturnType<typeof fetchMagpieQuotaCards>>;

function providerStatus(provider: string, { cards, fetchedAt }: Snapshot): QuotaSlot["status"] {
	let status: QuotaSlot["status"] | undefined;
	for (const card of cards) {
		if (card.provider !== provider) continue;
		if (!card.windows.length) status = "unknown";
		for (const window of card.windows) {
			const reading = quotaWindowReading(window, fetchedAt);
			if (!reading || reading.unlimited) { status = "unknown"; continue; }
			// A blocking zero wins over positive windows. Other credits may still cover a zero.
			if (reading.remaining === 0 || reading.used === 100) {
				if (!reading.credits) return "exhausted";
				status = "unknown";
			} else status ??= "available";
		}
	}
	return status ?? "unknown";
}

async function quotaSlots({ ctx, signal }: QuotaRequest, offline: () => boolean): Promise<readonly QuotaSlot[]> {
	if (!(signal instanceof AbortSignal) || signal.aborted || !ctx?.sessionManager) return [];
	const cancel = ctx.signal ? AbortSignal.any([signal, ctx.signal]) : signal;
	if (cancel.aborted) return [];
	const pool = foremanPool(ctx);
	if (!pool) return [];
	const { workers } = pool;
	const members = workers.map(({ provider, modelId }) => ({ provider, modelId }));
	const candidates = members.map(worker => {
		if (!validQuotaId(worker.modelId)) return undefined;
		const item = registeredWorker(ctx, worker);
		return "issue" in item ? undefined : item;
	});
	const slots = candidates.map((item, index): QuotaSlot => {
		const slot: QuotaSlot = { slot: index + 1, status: "unknown" };
		if (item) slot.canonicalId = item.route.id;
		return slot;
	});
	const model = candidates.find(item => item?.route.concrete)?.model;
	if (!model || offline()) return slots;
	const current = () => !cancel.aborted && foremanPool(ctx) === pool && pool.workers === workers && members.length === workers.length
		&& members.every(({ provider, modelId }, i) => provider === workers[i].provider && modelId === workers[i].modelId);
	let snapshot: Snapshot;
	try {
		const connection = await magpieConnection(ctx, model, cancel);
		if (!current()) return [];
		if (offline()) return slots;
		snapshot = await fetchMagpieQuotaCards(connection, cancel);
	} catch {
		// Keep proven catalog identities even when credentials or quota readings are unavailable.
		return current() ? slots : [];
	}
	if (!current()) return [];
	const statuses = new Map<string, QuotaSlot["status"]>();
	for (const [index, item] of candidates.entries()) {
		if (!item?.route.concrete) continue;
		const provider = providerFor(item.route.id, snapshot.providers);
		if (!provider) continue;
		const status = statuses.get(provider) ?? providerStatus(provider, snapshot);
		statuses.set(provider, status);
		slots[index].providerGroup = provider;
		slots[index].status = status;
	}
	return slots;
}

/** Pi's bus dispatches synchronously. Supply the promise before emit returns. */
export function respondForemanQuota(payload: unknown, offline: () => boolean): void {
	const request = payload as QuotaRequest | undefined;
	if (typeof request?.respond !== "function") return;
	request.respond(quotaSlots(request, offline).catch(() => [])); // A replaced session's ctx may already be stale.
}

type Candidate = { issue: string } | { route: string; model: MagpieModel };
function candidate(ctx: ExtensionContext, worker: Worker, offline: boolean): Candidate {
	if (offline && worker.provider === "magpie") return { issue: "Pi is offline" };
	const item = registeredWorker(ctx, worker);
	if ("issue" in item) return item;
	const { model, route } = item;
	if (route.group) return { issue: "automatic or group route" };
	if (!route.concrete) return { issue: "no proven concrete route" };
	return { route: route.id, model };
}

export async function foremanQuota(ctx: ExtensionContext, toolSignal: AbortSignal | undefined, offline: boolean): Promise<string> {
	const workers = foremanPool(ctx)?.workers;
	if (!workers) return "Foreman is not active with a valid worker pool in this session. Configure /foreman first.";
	const signal = AbortSignal.any([...(toolSignal ? [toolSignal] : []), ...(ctx.signal ? [ctx.signal] : [])]);
	const cancelled = "Magpie quota lookup cancelled.";
	const changed = "Foreman candidates changed during the lookup. Request a new reading.";
	if (signal.aborted) return cancelled;
	const candidates = workers.map((worker, index): Candidate & { label: string } => {
		if (!validQuotaId(worker.provider) || !validQuotaId(worker.modelId)) {
			return { label: `${index + 1}. [identifier withheld]`, issue: "unsupported identifier" };
		}
		return { label: `${index + 1}. ${worker.provider}/${worker.modelId}`, ...candidate(ctx, worker, offline) };
	});
	const concrete = candidates.filter(item => "route" in item);
	let quotas = new Map<string, ProviderQuota>();
	let failure: string | undefined;
	if (concrete.length) {
		try {
			const connection = await magpieConnection(ctx, concrete[0].model, signal);
			if (foremanPool(ctx)?.workers !== workers) return changed;
			quotas = await queryMagpieQuotas(connection, concrete.map(item => item.route), signal);
		} catch (error) {
			failure = error instanceof QuotaLookupError ? error.message : "Magpie lookup failed. Check the gateway and /login magpie.";
		}
		if (signal.aborted) return cancelled;
		if (foremanPool(ctx)?.workers !== workers) return changed;
	}
	const seen = new Map<string, number>();
	const lines = candidates.map((item, index) => {
		const { label } = item;
		if ("issue" in item) return `${label} — unknown (${item.issue})`;
		const quota = quotas.get(item.route);
		if (!quota) return `${label} — unknown (${failure ? "lookup failed" : "no matching provider"})`;
		const prefix = `${label} — provider ${quota.provider} · `;
		if (!quota.cards.length) return prefix + "unknown (no current subscription windows)";
		const first = seen.get(quota.provider);
		if (first) return prefix + `shared with #${first}`;
		seen.set(quota.provider, index + 1);
		return prefix + quota.cards.join(" · ") + (quota.partial ? " · additional readings unknown or omitted" : "");
	});
	const header = "Magpie provider-level subscription quota. Models on the same provider share readings. Availability is not guaranteed. Unknown values and API prices give no quota evidence.";
	return [header, ...(failure ? [failure] : []), ...lines].join("\n");
}
