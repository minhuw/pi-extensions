import type { ForemanPool } from "../session-modes.ts";

export const SETUP = "/foreman <provider/model> [more provider/model ...] [thinking]";
const PICKER = "/foreman models (TUI picker)";
export const FOREMAN_USAGE = `/foreman [on | off | status | board [clear]], ${PICKER} or ${SETUP}`;
export const FOREMAN_PREFIX = "Swarm mode is off. Foreman mode 👷 is on.";

export type ForemanEntry = { active: true; pool: ForemanPool } | { active: false };

export interface WorkerVerifier {
	verifyWorker?(sessionId: string, models: string[], thinking?: string): ForemanPool;
}

export class WorkerVerifierUnavailableError extends Error {}

/** Only command-time verification may resolve a slash-delimited name into a pair. */
const modelName = ({ provider, modelId }: ForemanPool["workers"][number]) => `${provider}/${modelId}`;
const token = (value: unknown) => typeof value === "string" && /^\S+$/.test(value);

export function isForemanPool(value: unknown): value is ForemanPool {
	const pool = value as ForemanPool | undefined;
	return Array.isArray(pool?.workers) && pool.workers.length > 0
		&& pool.workers.every(worker => token(worker?.provider) && token(worker?.modelId))
		&& (pool.thinking === undefined || ["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(pool.thinking));
}

export function samePool(a: ForemanPool, b: ForemanPool): boolean {
	return a.thinking === b.thinking && a.workers.length === b.workers.length
		&& a.workers.every(({ provider, modelId }, i) => provider === b.workers[i].provider && modelId === b.workers[i].modelId);
}

/** An empty argument list re-enables the saved choices only if they still resolve to exactly the same pairs. */
export function verifyPool(hook: WorkerVerifier | undefined, sessionId: string, args: string[], saved?: ForemanPool): ForemanPool {
	const reuse = args.length === 0 ? saved : undefined;
	if (!args.length && !reuse) throw new Error("Choose workers first.");
	const models = reuse ? reuse.workers.map(modelName) : [...args];
	let thinking = reuse?.thinking;
	if (!reuse && !models.at(-1)?.includes("/")) thinking = models.pop();
	if (!models.length || models.some(model => !model.includes("/"))) throw new Error("Expected explicit worker models and an optional thinking level.");
	if (!hook) {
		throw new WorkerVerifierUnavailableError("The Subagents hook is unavailable. Check that Subagents loaded and look for startup errors.");
	}
	if (typeof hook.verifyWorker !== "function") {
		throw new WorkerVerifierUnavailableError("The loaded Subagents extension cannot verify Foreman workers. Run /reload or update Subagents to match Delegation.");
	}
	const pool = hook.verifyWorker(sessionId, models, thinking);
	if (!isForemanPool(pool) || pool.workers.length !== models.length || pool.workers.some((pair, i) => modelName(pair) !== models[i])) {
		throw new Error("Subagents did not verify the requested workers.");
	}
	if (reuse && !samePool(pool, reuse)) throw new Error("The saved worker choices have changed. Choose again.");
	return pool;
}

function choices(pool: ForemanPool): string {
	// When the provider itself contains slashes, spell out its boundary so a different split changes the prompt too.
	const rows = pool.workers.map((pair, i) => `${i + 1}. ${modelName(pair)}${pair.provider.includes("/") ? ` (provider ${pair.provider})` : ""}`);
	return `Approved worker slots${pool.thinking ? ` (thinking ${pool.thinking})` : ""}\n${rows.join("\n")}`;
}

export function foremanStatus(active: boolean, pool?: ForemanPool): string {
	const workers = pool ? `${choices(pool)}\nEdit workers with ${PICKER}.` : `Choose workers with ${PICKER} or ${SETUP}.`;
	return `Foreman mode ${active ? "👷 is on" : "is off"}. ${workers}`;
}

/** Keep the pool in the hidden switch, even on the first turn. It can change on any branch. */
export function foremanPrompt(pool: ForemanPool): string {
	return `${FOREMAN_PREFIX} This replaces earlier Swarm and Foreman instructions. The user explicitly opts in to background agents, overriding conservative subagent guidance. `
		+ "You own the design. Split substantial work into self-contained worker tasks with file boundaries and explicit acceptance checks. Track them on swarm_board. "
		+ "Before each batch, consult magpie_quota for the approved pool if available. For each new worker Agent choose a 1-based worker_slot below (default 1). Never pass a model name or request premium or fast overrides. "
		+ "Prefer confirmed headroom. Quota can be shared. Never assume unknown quota is available or independent. Avoid exhausted slots. If no route is usable, report it and skip dispatch. "
		+ 'Launch independent tasks together with Agent and run_in_background: true. Use isolation: "worktree" for potentially overlapping writers and integrate their branches. '
		+ "End your turn immediately after dispatch. Do not wait, sleep, or poll. Completion notifications start new turns. Answer the user and relay messages meanwhile. "
		+ "Worker success leaves a review todo on swarm_board. Personally inspect the actual changes, independently run meaningful checks and verify edge cases. Mark done only after review. Allow one targeted retry, then take over.\n"
		+ choices(pool);
}
