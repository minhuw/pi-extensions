import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { foremanCandidates, readForemanQuota } from "../../../foreman-quota.ts";
import { sessionModes, type ArenaHost, type ForemanPool } from "../../../session-modes.ts";
import { AgentError, type AgentRunner } from "../types.ts";

const fatal = (message: string, cause?: unknown) =>
	new AgentError("fatal", `Foreman worker selection failed: ${message}`, cause === undefined ? undefined : { cause });
const aborted = () => new AgentError("fatal", "aborted");

// A quota row refers to a slot. Even an in-place edit must invalidate that mapping.
const snapshot = (pool: ForemanPool) => JSON.stringify([pool.workers, pool.thinking, pool.arena]);

/** Delegation's host for blind matches, while the session's Foreman Arena is on. */
export function arenaHost(sessionId: string): ArenaHost | undefined {
	const { modes, foreman, arenaHosts } = sessionModes();
	return foreman?.get(sessionId)?.arena === true && !modes.get(sessionId)?.has("swarm") ? arenaHosts?.get(sessionId) : undefined;
}

/**
 * Wraps a step runner with Herder's Foreman worker binding: eligible writing agent steps in an active
 * Foreman session are pinned to one approved, catalog-available worker per attempt. Everything else,
 * including an Arena candidate with its drawn worker, passes through unchanged.
 */
export function withForemanWorkers(pi: ExtensionAPI, context: () => ExtensionContext, runner: AgentRunner): AgentRunner {
	// One runner per held run. Count and remember canonical routes so aliases don't buy extra turns.
	const counts = new Map<string, number>();
	const limited = new Map<string, AgentError>();
	return {
		async run(request) {
			if (!request.step || !request.role.write || request.worker) return runner.run(request);
			const ctx = context();
			const sessionId = ctx.sessionManager.getSessionId();

			const registry = sessionModes();
			const modes = registry.modes.get(sessionId);
			if (!modes?.has("foreman") || modes.has("swarm")) return runner.run(request);
			const pool = registry.foreman?.get(sessionId);
			if (!pool || !Array.isArray(pool.workers) || pool.workers.length === 0) {
				throw fatal("the session has no approved worker pool.");
			}
			if (typeof ctx.modelRegistry?.getAvailable !== "function") {
				throw fatal("the worker model catalog is unavailable.");
			}

			const signal = request.signal;
			if (signal.aborted || ctx.signal?.aborted) throw aborted();
			const before = snapshot(pool);
			// Even a switch away and back to the very same pool invalidates a pending lookup.
			const changed = new AbortController();
			const onChange = (changedSession: string) => { if (changedSession === sessionId) changed.abort(); };
			registry.listeners.add(onChange);
			let quota: Awaited<ReturnType<typeof readForemanQuota>>;
			try {
				quota = await readForemanQuota(pi, ctx, AbortSignal.any([signal, changed.signal]));
			} catch (error) {
				if (signal.aborted || ctx.signal?.aborted) throw aborted();
				throw fatal("the worker model catalog or quota is unavailable.", error);
			} finally {
				registry.listeners.delete(onChange);
			}

			if (signal.aborted || ctx.signal?.aborted) throw aborted();
			const current = context();
			if (current.signal?.aborted) throw aborted();
			if (changed.signal.aborted || current.sessionManager.getSessionId() !== sessionId ||
				sessionModes().foreman?.get(sessionId) !== pool || snapshot(pool) !== before) {
				throw fatal("the session or worker pool changed during lookup.");
			}
			// `readForemanQuota` returns no rows for cancellation or a replaced pool; never read that as all eligible.
			if (quota.rows.length === 0) throw fatal("the worker quota or catalog lookup was cancelled or invalidated.");
			if (!quota.isCurrent()) throw fatal("a worker route changed during lookup.");

			// Pinned Arena candidates bypass this wrapper; an unavailable-match fallback stays unchanged too.
			const rotate = pool.arena !== true;
			const candidates = [...foremanCandidates(pool, quota.rows).values()];
			const eligible = candidates.filter(candidate => !rotate || !limited.has(candidate.id));
			// Prefer confirmed headroom, then the least-used route, preserving slot order on ties.
			const [chosen] = eligible.sort((a, b) => Number(b.verified) - Number(a.verified) || (counts.get(a.id) ?? 0) - (counts.get(b.id) ?? 0));
			if (!chosen) {
				const exhausted = rotate && candidates[0] ? limited.get(candidates[0].id) : undefined;
				if (exhausted) {
					limited.clear();
					throw exhausted;
				}
				throw fatal("no approved worker is eligible.");
			}
			const worker = pool.workers[chosen.slot - 1]!;
			counts.set(chosen.id, (counts.get(chosen.id) ?? 0) + 1);
			try {
				return await runner.run({ ...request, worker: { ...worker }, effort: pool.thinking ?? request.effort });
			} catch (error) {
				if (!rotate || !(error instanceof AgentError) || error.errorClass !== "usage_limit") throw error;
				limited.set(chosen.id, error);
				if (!eligible.some(candidate => !limited.has(candidate.id))) {
					limited.clear();
					throw error;
				}
				throw new AgentError("rate_limit", error.message, {
					...(error.cause !== undefined && { cause: error.cause }),
					...(error.transcriptRef !== undefined && { transcriptRef: error.transcriptRef }),
					retryImmediately: true,
				});
			}
		},
	};
}
