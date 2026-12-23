import { sessionModes } from "../../../session-modes.ts";
import type { IntegrationCandidate } from "../integrate/integrate.ts";

/** The details of a pending Foreman review, safe to expose in status output and follow-up messages. */
export interface PendingReviewInfo {
	runId: string;
	launch: number;
	commit: string;
	parent: string;
	source: string;
	task?: string;
	checks: { id: string; passed: boolean }[];
}

/** A live launch integration parked until the main agent reviews it or its launch/run is cancelled. */
export interface PendingForemanReview {
	readonly info: PendingReviewInfo;
	accept(): void;
	cancel(error: Error): void;
}

/** Foreman is active only while this session has an explicit pool in the shared registry (Arena included). */
export function isForemanActive(sessionId: string): boolean {
	return sessionModes().foreman?.get(sessionId) !== undefined;
}

export function requireReviewSummary(review: string | undefined, what: string): void {
	if (!review?.trim()) throw new Error(`${what} in Foreman mode requires a nonblank review summary from your personal inspection of the diff and checks.`);
}

export function pendingReviewInfo(runId: string, launch: number, candidate: IntegrationCandidate): PendingReviewInfo {
	return {
		runId, launch, commit: candidate.commit, parent: candidate.from, source: candidate.source,
		...(candidate.task !== undefined ? { task: candidate.task } : {}),
		checks: candidate.checks.map((check) => ({ id: check.id, passed: check.passed })),
	};
}

export function foremanStepGuidance(integrationHead: string, commit: string): string {
	return [
		`For Foreman review, personally inspect git diff ${integrationHead}...${commit} and run relevant checks with herder_check { commit: "${commit}" }.`,
		"Include your findings in the review field of herder_integrate.",
	].join("\n");
}

function checksText(info: PendingReviewInfo): string {
	return info.checks.length ? info.checks.map((check) => `${check.id} ${check.passed ? "passed" : "failed"}`).join(", ") : "none";
}

export function pendingReviewLines(info: PendingReviewInfo): string[] {
	const task = info.task ? `, task ${info.task}` : "";
	return [
		`Pending Foreman review for run ${info.runId}, launch ${info.launch}${task}.`,
		`Candidate ${info.commit} integrates source ${info.source} onto parent ${info.parent}.`,
		`Integration checks · ${checksText(info)}`,
		`Personally inspect git diff ${info.parent}...${info.commit} and run relevant checks with herder_check { commit: "${info.commit}" }.`,
		`If it passes your review, resume this integration with herder_workflow { mode: "review", commit: "${info.commit}", review: "<your findings and validation>" }.`,
		`If it needs changes, stop the launch with herder_workflow { mode: "stop" }, fix the issue, and relaunch.`,
	];
}
