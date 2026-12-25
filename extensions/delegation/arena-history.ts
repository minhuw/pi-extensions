import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ArenaFailure as Failure } from "../session-modes.ts";

export const VERDICTS = ["A", "B", "tie", "neither", "inconclusive"] as const;
export const ADOPTIONS = ["A", "B", "both", "neither"] as const;
export type Sides<T> = { A: T; B: T };
export type { Failure };
type Identity = { provider: string; modelId: string; thinking?: string };
export interface WorkerRecord {
	sessionId?: string;
	durationMs?: number;
	tokens?: number;
	branch?: string;
	commit?: string;
	recoveryPath?: string;
	tree?: string;
	failure?: Failure;
}

interface Dispatch {
	phase: "dispatch";
	description: string;
	category: string;
	baseSha: string;
	pairKey: string;
	reset: boolean;
	mapping: Sides<Identity>;
	judge?: Identity;
}

type Transition = Dispatch
	| { phase: "ready"; workers: Sides<WorkerRecord> }
	| { phase: "failed"; failure: Failure; workers: Sides<WorkerRecord> }
	| { phase: "verdict"; verdict: typeof VERDICTS[number]; reason: string; judge?: Identity }
	| { phase: "adoption"; adopted: typeof ADOPTIONS[number]; repaired: boolean };
type ArenaEntry = { version: 1; matchId: string } & Transition;
const ENTRY = "foreman-arena";

/** Never serialize a model object, worker result, prompt or report into the private journal. */
export function judge(ctx: ExtensionContext): Identity | undefined {
	const model = ctx.model;
	return model && { provider: model.provider, modelId: model.id, thinking: ctx.thinkingLevel };
}

/** Short task labels and the judge's own rationale are the only free text in the journal. */
export function summary(text: string, max: number): string {
	if (/\b(?:bearer\s+|[\w-]{0,64}(?:authorization|password|token|api[_-]?key|secret)["' ]*[:=]|(?:sk-|gh[pousr]_|github_pat_)[\w-]{8})|:\/\/[^/\s]+@|-----BEGIN .*PRIVATE KEY/i.test(text)) return "[redacted]";
	return text.trim().replace(/\s+/g, " ").slice(0, max);
}

export function record(pi: ExtensionAPI, matchId: string, change: Transition): void {
	try {
		pi.appendEntry<ArenaEntry>(ENTRY, { version: 1, matchId, ...change });
	} catch {
		throw new Error("Could not save the Arena match in this session.");
	}
}

/** Replay only the current path. A dispatch spends a pair even if a worker fails or the session closes. */
export function arenaHistory(ctx: ExtensionContext) {
	const matches = new Map<string, { dispatch: Dispatch; last: Transition; ready?: Extract<Transition, { phase: "ready" }> }>();
	const used: string[] = [];
	let pending: string | undefined;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "custom" || entry.customType !== ENTRY) continue;
		const data = entry.data as ArenaEntry | undefined;
		if (data?.version !== 1 || typeof data.matchId !== "string") continue;
		const { matchId } = data;
		const match = matches.get(matchId);
		if (data.phase === "dispatch" && !match && typeof data.pairKey === "string") {
			if (data.reset) used.length = 0;
			used.push(data.pairKey);
			matches.set(matchId, { dispatch: data, last: data });
			continue;
		}
		if (!match) continue;
		const from = match.last.phase;
		if (from === "dispatch" && (data.phase === "ready" || data.phase === "failed")) {
			if (data.phase === "ready") {
				pending = matchId;
				match.ready = data;
			}
		} else if (from === "ready" && pending === matchId && (data.phase === "verdict" || data.phase === "failed")) {
			// A failed delivery closes the ballot. The dispatch still counts toward this pair cycle.
			pending = undefined;
		} else if (from !== "verdict" || data.phase !== "adoption") continue;
		match.last = data;
	}
	return { matches, used, pending };
}
