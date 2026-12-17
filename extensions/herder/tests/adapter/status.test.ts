import { describe, expect, it } from "vitest";
import { isBlocked, isFinished, isParked, statusText } from "../../src/adapter/status.ts";
import { readLock } from "../../src/run/lock.ts";
import { createRun, listRuns, unfinishedRuns } from "../../src/run/store.ts";
import { useGitFixtures } from "../support/git-fixture.ts";
import { harness } from "./harness.ts";

const fixtures = useGitFixtures();

describe("run status", () => {
	it("discovers drafting and approved runs and cleans only terminal runs", async () => {
		const fixture = fixtures.create();
		const h = harness({ cwd: fixture.dir });
		fixtures.cleanup(h.shutdown);
		const init = { title: "feature", base: fixture.head(), repo: fixture.dir };
		const draft = createRun(fixture.commonDir, { ...init, runId: "20260101-000000-0001" });
		const approved = createRun(fixture.commonDir, { ...init, runId: "20260101-000000-0002" });
		approved.journal.append({ t: "goal.approved", sha256: "g", checks: [], approvedBy: "user" });
		expect(isFinished(draft.state())).toBe(false);
		expect(isFinished(approved.state())).toBe(false);

		for (const status of ["delivered", "abandoned", "failed"] as const) {
			const run = createRun(fixture.commonDir, init);
			run.journal.append({ t: "run.finished", status, reason: "test" });
			const state = run.state();
			expect(state.status).toBe(status);
			expect(isFinished(state)).toBe(true);
			expect(statusText({ state, tasks: [], running: [] })).toBeUndefined();
			await h.command(`resume ${run.runId}`);
			expect(h.lastNotice()).toMatchObject({ level: "error", text: expect.stringContaining(`is ${status}`) });
			expect(readLock(run.paths.lock)).toBeNull();
		}

		const delivered = createRun(fixture.commonDir, init);
		delivered.journal.append({ t: "delivery.completed", mode: "series", target: "main", tip: init.base, commits: [] });
		expect(delivered.state().finished).toBeUndefined();
		expect(isFinished(delivered.state())).toBe(true);

		expect(unfinishedRuns(fixture.commonDir)).toMatchObject([
			{ runId: draft.runId, state: { status: "drafting" } },
			{ runId: approved.runId, state: { status: "approved" } },
		]);
		await h.command("clean --finished");
		expect(listRuns(fixture.commonDir)).toEqual([draft.runId, approved.runId]);
	});

	it.each(["met", "blocked"] as const)("abandoning a verified %s run clears its parked or blocked classification", (verdict) => {
		const fixture = fixtures.create();
		const head = fixture.head();
		const run = createRun(fixture.commonDir, { title: "feature", base: head, repo: fixture.dir });
		run.journal.append({ t: "goal.approved", sha256: "g", checks: [], approvedBy: "user" });
		run.journal.append({ t: "verify.completed", head, verdict, checks: [], criteria: [], verifierRan: true });
		const verified = run.state();
		expect(isParked(verified)).toBe(verdict === "met");
		expect(isBlocked(verified)).toBe(verdict === "blocked");
		expect(unfinishedRuns(fixture.commonDir)).toHaveLength(1);
		run.journal.append({ t: "run.finished", status: "abandoned", reason: "user" });
		const state = run.state();
		expect(isParked(state)).toBe(false);
		expect(isBlocked(state)).toBe(false);
		expect(unfinishedRuns(fixture.commonDir)).toEqual([]);
	});
});
