// Serial integration onto the run's hidden integration ref (§11).
import { runChecksInWorktree } from "../checks/runner.ts";
import { findGateFailedCommit, findIntegration, type RunState } from "../journal/fold.ts";
import { integrationKey } from "../journal/keys.ts";
import { integrationRef } from "../run/paths.ts";
import type { RunStore } from "../run/store.ts";
import { type CheckResult, type CheckSpec, type Faults, INTEGRATE_OPTION_KEYS, type IntegrateOptions, type IntegrateResult, type JournalInput, noFaults, type StepResult, type Vcs } from "../types.ts";
import { hasHerderTrailer } from "../vcs/git.ts";

interface IntegrateDeps { runId: string; store: RunStore; vcs: Vcs; checks: readonly CheckSpec[]; faults?: Faults; signal?: AbortSignal; onProgress?: () => void }
/** A merge commit that passed its checks and is about to become the head: `from` is its parent, `source` the commit merged. */
export interface IntegrationCandidate { commit: string; from: string; source: string; task?: string; checks: CheckResult[] }
/**
 * `from`: a launch's logical head (it keys replayed integrations); default: the real integration head.
 * `signal`: cancels this call as well as `deps.signal` (a launch that settles or stops cancels its integrations).
 * `beforeAdvance`: trusted host approval of a live, non-empty integration; rejecting keeps the head and records no
 * integration. The run's other integrations wait behind it, so it must settle once its signal aborts.
 */
export interface IntegrateContext { from?: string; signal?: AbortSignal; onCheck?: (id: string) => void; beforeAdvance?: (candidate: IntegrationCandidate, signal: AbortSignal) => Promise<void> }
interface Integrator { integrate(source: StepResult | string, opts: IntegrateOptions, ctx?: IntegrateContext): Promise<IntegrateResult>; head(): string }

const INTEGRATION_SLOT = "integration";

/** One queue per run directory, shared by every integrator in the process; the run lock covers other processes. */
const queues = new Map<string, Promise<unknown>>();

function serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
	const result = (queues.get(key) ?? Promise.resolve()).then(fn);
	const tail = result.catch(() => {});
	queues.set(key, tail);
	void tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
	return result;
}

function validateOptions(opts: IntegrateOptions): void {
	if (opts === null || typeof opts !== "object") throw new Error("integrate: options must be an object with a message");
	const unknown = Object.keys(opts).filter((key) => !(INTEGRATE_OPTION_KEYS as readonly string[]).includes(key));
	if (unknown.length) throw new Error(`integrate: unknown option${unknown.length > 1 ? "s" : ""} ${unknown.join(", ")}`);
	if (typeof opts.message !== "string" || !opts.message.trim()) throw new Error("integrate: message must be a non-empty string");
	if (hasHerderTrailer(opts.message)) throw new Error("integrate: message must not contain Herder-* trailers; integration commits are delivered as they are");
	if (opts.task !== undefined && typeof opts.task !== "string") throw new Error("integrate: task must be a string");
	if (opts.checks !== undefined && (!Array.isArray(opts.checks) || opts.checks.some((id) => typeof id !== "string"))) throw new Error("integrate: checks must be a list of check ids");
}

function selectChecks(checks: readonly CheckSpec[], ids: readonly string[] | undefined): CheckSpec[] {
	if (ids === undefined) return checks.filter((check) => check.integrate);
	return ids.map((id) => {
		const spec = checks.find((check) => check.id === id);
		if (!spec) throw new Error(`integrate: unknown check ${JSON.stringify(id)}; known checks: ${checks.map((check) => check.id).join(", ") || "none"}`);
		return spec;
	});
}

const sameMessage = (a: string, b: string) => a.trimEnd() === b.trimEnd();
const failedCheckIds = (checks: readonly CheckResult[] | undefined) => (checks ?? []).filter((check) => !check.passed).map((check) => check.id);
export interface GateFailedStep {
	key: string;
	commit?: string;
	failedChecks?: readonly string[];
	/** The live attempt's checks take priority over the journaled completion's (a fresh step result). */
	preferInputChecks?: boolean;
}

/**
 * The refusal for a gate_failed step or commit, or undefined when the input is not one.
 * A string is a commit-ish (full or abbreviated SHA, ref), looked up after optional `resolve`.
 * A step input names the step and uses its failing checks, falling back to the journaled completion.
 */
export function gateFailedRefusal(state: RunState, input: string, resolve?: (source: string) => string): Error | undefined;
export function gateFailedRefusal(state: RunState, input: GateFailedStep, resolve?: (source: string) => string): Error;
export function gateFailedRefusal(state: RunState, input: string | GateFailedStep, resolve?: (source: string) => string): Error | undefined {
	let key: string;
	let commit: string | undefined;
	let failedChecks: readonly string[];
	const lookup = (source: string) => {
		let resolved = source;
		if (resolve) {
			try { resolved = resolve(source); } catch {}
		}
		return findGateFailedCommit(state, resolved) ?? findGateFailedCommit(state, source);
	};
	if (typeof input === "string") {
		if (state.gateFailedCommits.size === 0) return undefined;
		const recorded = lookup(input);
		if (!recorded) return undefined;
		({ key, commit, failedChecks } = recorded);
	} else {
		key = input.key;
		commit = input.commit;
		const recorded = commit !== undefined && state.gateFailedCommits.size > 0 ? lookup(commit) : undefined;
		const inputChecks = input.failedChecks ?? [];
		failedChecks = input.preferInputChecks
			? (inputChecks.length ? inputChecks : recorded?.failedChecks ?? [])
			: (recorded?.failedChecks.length ? recorded.failedChecks : inputChecks);
	}
	const at = commit ? ` at ${commit.slice(0, 12)}` : "";
	const checks = failedChecks.length ? ` (failed gates: ${failedChecks.join(", ")})` : "";
	return new Error(`integrate: step ${key} gate_failed${at}${checks}; its gates did not pass, so it cannot be integrated (base a fix step on its commit and integrate that step)`);
}

export function createIntegrator(deps: IntegrateDeps): Integrator {
	const { runId, store, vcs } = deps;
	const faults = deps.faults ?? noFaults;
	const ref = integrationRef(runId);
	const realHead = () => {
		const head = vcs.readRef(ref);
		if (head === null) throw new Error(`run ${runId} has no integration ref ${ref}`);
		return head;
	};
	const append = (event: JournalInput) => { store.journal.append(event); deps.onProgress?.(); };
	// A gate_failed step keeps its commit for a fix to build on; the journal, not the caller, says whose commit this is.
	const throwIfGateFailed = (commit: string) => {
		const refused = gateFailedRefusal(store.state(), commit);
		if (refused) throw refused;
	};

	async function integrateLocked(source: string, opts: IntegrateOptions, specs: CheckSpec[], logicalFrom: string, signal: AbortSignal | undefined, { onCheck, beforeAdvance }: IntegrateContext): Promise<IntegrateResult> {
		const { message, task } = opts;
		const key = integrationKey(logicalFrom, source, message);
		const state = store.state();
		const recorded = findIntegration(state, key);
		if (recorded) return { status: "integrated", head: recorded.head, checks: recorded.checks };
		// A concurrent step adoption can journal a failed gate during any wait, the queue included: look again after each.
		throwIfGateFailed(source);

		// Crash after the ref advanced but before the journal: the head is the integration this call would make, unless the
		// journal already credits it to another source.
		const current = realHead();
		const parents = vcs.parentsOf(current);
		if (parents.length === 1 && parents[0] === logicalFrom && sameMessage(vcs.message(current), message)
			&& !state.integrations.some((event) => event.head === current)) {
			const expected = vcs.mergeTree(logicalFrom, source);
			const tree = vcs.treeOf(current);
			if (expected.clean && expected.tree === tree) {
				append({ t: "integrate.completed", key, from: logicalFrom, source, head: current, tree, message, task, checks: [] });
				return { status: "integrated", head: current, checks: [] };
			}
		}

		// Live: always onto the real head, so the line never rewinds.
		signal?.throwIfAborted();
		const from = current;
		const merged = vcs.mergeTree(from, source);
		if (!merged.clean) {
			append({ t: "integrate.failed", key, from, source, reason: "conflict", conflicts: merged.conflicts, message, task });
			return { status: "conflict", conflicts: merged.conflicts };
		}
		if (merged.tree === vcs.treeOf(from)) {
			append({ t: "integrate.completed", key, from, source, head: from, tree: merged.tree, message, task, checks: [] });
			return { status: "integrated", head: from, checks: [] };
		}
		const commit = vcs.commitTree(merged.tree, [from], message);
		faults.hit("after-merge-commit", key);
		const checks = await runChecksInWorktree(specs, {
			runId, vcs, store, slot: INTEGRATION_SLOT, commit, purpose: "integrate", key, signal, onCheck,
			onProgress: deps.onProgress, progressOn: "each",
		});
		if (checks.some((check) => !check.passed)) {
			append({ t: "integrate.failed", key, from, source, reason: "checks_failed", checks, message, task });
			return { status: "checks_failed", checks };
		}
		// A launch that failed or stopped while the checks ran must not move the head afterwards.
		signal?.throwIfAborted();
		throwIfGateFailed(source);
		if (beforeAdvance) {
			await beforeAdvance({ commit, from, source, task, checks }, signal ?? new AbortController().signal);
			// Nor one that stopped or whose source failed during the review, whatever the review answered.
			signal?.throwIfAborted();
			throwIfGateFailed(source);
		}
		faults.hit("before-ref-advance", key);
		vcs.updateRef(ref, commit, from);
		faults.hit("after-ref-advance", key);
		append({ t: "integrate.completed", key, from, source, head: commit, tree: merged.tree, message, task, checks });
		return { status: "integrated", head: commit, checks };
	}

	return {
		head: realHead,
		async integrate(source, opts, ctx = {}) {
			validateOptions(opts);
			const specs = selectChecks(deps.checks, opts.checks);
			let commit: string;
			if (typeof source === "string") commit = vcs.resolve(source);
			else if (source === null || typeof source !== "object") throw new Error("integrate: source must be a step result or a commit");
			else if (source.status === "failed" || source.status === "stopped") throw new Error(`integrate: step ${source.key} ${source.status}; only completed steps can be integrated`);
			else if (source.status === "gate_failed") {
				throw gateFailedRefusal(store.state(), {
					key: source.key,
					...(source.commit !== undefined ? { commit: source.commit } : {}),
					failedChecks: failedCheckIds(source.checks),
					preferInputChecks: true,
				});
			}
			else if (source.commit !== undefined) commit = vcs.resolve(source.commit);
			else if (source.status === "no_changes") return { status: "integrated", head: ctx.from ?? realHead() };
			else throw new Error(`integrate: step ${source.key} has no commit (read-only steps cannot be integrated)`);
			throwIfGateFailed(commit);
			const signal = deps.signal && ctx.signal ? AbortSignal.any([deps.signal, ctx.signal]) : ctx.signal ?? deps.signal;
			return serialize(store.paths.dir, () => integrateLocked(commit, opts, specs, ctx.from ?? realHead(), signal, ctx));
		},
	};
}
