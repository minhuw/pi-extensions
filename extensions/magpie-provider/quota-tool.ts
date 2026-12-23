import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { MagpieModel } from "./model-aliases.ts";
import { magpieConnection, queryMagpieQuotas, QuotaLookupError, type ProviderQuota } from "./quota.ts";

// Magpie also ships independently of the extension that publishes Foreman mode.
const SESSION_MODES = Symbol.for("pi-extensions.session-modes");
interface Worker { provider: string; modelId: string }
interface SessionModes {
	modes: Map<string, Set<string>>;
	foreman?: Map<string, { workers: readonly Worker[]; thinking?: string }>;
}

function validId(value: unknown): value is string {
	return typeof value === "string" && /^[\p{L}\p{N}._:+@-]+(?:\/[\p{L}\p{N}._:+@-]+)*$/u.test(value);
}
function foremanWorkers(ctx: ExtensionContext): readonly Worker[] | undefined {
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
	return pool.workers;
}

type Candidate = { issue: string } | { route: string; model: MagpieModel };
function candidate(ctx: ExtensionContext, worker: Worker, offline: boolean): Candidate {
	if (worker.provider !== "magpie") return { issue: "non-Magpie model" };
	if (offline) return { issue: "Pi is offline" };
	let model: MagpieModel | undefined;
	try { model = ctx.modelRegistry.find("magpie", worker.modelId) as MagpieModel | undefined; }
	catch { return { issue: "catalog unavailable" }; }
	if (model?.provider !== "magpie" || model.id !== worker.modelId) return { issue: "model missing from catalog" };
	const { magpieAliasTarget: target, magpieRoute: metadata } = model;
	if (metadata?.group || [model.id, target, metadata?.canonicalId].some(id => typeof id === "string" && /^(?:auto|group)\//.test(id))) {
		return { issue: "automatic or group route" };
	}
	// Only the catalog can establish a shortened route. Never match by owner or final model name.
	const route = target !== undefined ? target : metadata?.canonicalId ?? model.id;
	if (!validId(route) || !route.includes("/") || (target !== undefined && metadata && target !== metadata.canonicalId)) {
		return { issue: "no proven concrete route" };
	}
	return { route, model };
}

export async function foremanQuota(ctx: ExtensionContext, toolSignal: AbortSignal | undefined, offline: boolean): Promise<string> {
	const workers = foremanWorkers(ctx);
	if (!workers) return "Foreman is not active with a valid worker pool in this session. Configure /foreman first.";
	const signal = AbortSignal.any([...(toolSignal ? [toolSignal] : []), ...(ctx.signal ? [ctx.signal] : [])]);
	const cancelled = "Magpie quota lookup cancelled.";
	const changed = "Foreman candidates changed during the lookup. Request a new reading.";
	if (signal.aborted) return cancelled;
	const candidates = workers.map((worker, index): Candidate & { label: string } => {
		if (!validId(worker.provider) || !validId(worker.modelId)) {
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
			if (foremanWorkers(ctx) !== workers) return changed;
			quotas = await queryMagpieQuotas(connection, concrete.map(item => item.route), signal);
		} catch (error) {
			failure = error instanceof QuotaLookupError ? error.message : "Magpie lookup failed. Check the gateway and /login magpie.";
		}
		if (signal.aborted) return cancelled;
		if (foremanWorkers(ctx) !== workers) return changed;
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
