// The one place that keeps a session that lost its run from changing it. Everything that changes a run's shared state
// goes through its RunStore or its Vcs, so the layers below need not know about the lock.
import type { Vcs } from "../types.ts";
import type { RunLock } from "./lock.ts";
import type { RunStore } from "./store.ts";

export class LockLostError extends Error {
	constructor(runId: string) {
		super(`run lock lost; this session no longer holds Herder run ${runId}`);
		this.name = "LockLostError";
	}
}

/** `target` with `check` called before each of `writes`. */
function guarded<T extends object>(target: T, writes: readonly (keyof T)[], check: () => void): T {
	return new Proxy(target, {
		get(_, name) {
			const value: unknown = Reflect.get(target, name);
			if (typeof value !== "function") return value;
			// Called on the target itself: the journal has private fields.
			if (!writes.includes(name as keyof T)) return value.bind(target);
			return (...args: unknown[]) => { check(); return value.apply(target, args); };
		},
	});
}

/** The run and repository as the holder of `lock` may use them: every write throws `LockLostError` once the lock is lost. */
export function guardRun(lock: RunLock, run: RunStore, vcs: Vcs): { run: RunStore; vcs: Vcs } {
	const check = () => { if (!lock.stillOwned()) throw new LockLostError(run.runId); };
	const journal = guarded(run.journal, ["append"], check);
	const outputs = guarded(run.outputs, ["put"], check);
	return {
		run: guarded({ ...run, journal, outputs }, ["renderProgress", "writePlan", "writeScript"], check),
		vcs: guarded(vcs, ["addWorktree", "resetWorktree", "removeWorktree", "snapshot", "updateRef", "deleteRefs", "fastForward", "applyDiff"], check),
	};
}
