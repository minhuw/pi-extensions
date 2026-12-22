// Parked runs: verified runs that wait for the user's delivery.
import { appendFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { hashGoal } from "../../src/artifacts/goal.ts";
import { isParked } from "../../src/adapter/status.ts";
import { STATUS_KEY } from "../../src/config.ts";
import { readLock } from "../../src/run/lock.ts";
import { listRuns, openRun, type RunStore } from "../../src/run/store.ts";
import { type GitFixture, useGitFixtures } from "../support/git-fixture.ts";
import { harness, VALID_GOAL } from "./harness.ts";

const fixtures = useGitFixtures();

function session(fixture: GitFixture, options: Partial<Parameters<typeof harness>[0]> = {}) {
	const h = harness({ cwd: fixture.dir, ...options });
	fixtures.cleanup(h.shutdown);
	return h;
}

/** Verified `met` at the run's current integration head, as `herder_verify` journals it. */
function park(run: RunStore): void {
	run.journal.append({ t: "verify.completed", head: run.state().integrationHead!, checks: [], verdict: "met", criteria: [], verifierRan: false });
}

/** The run id besides `first`: ids created within one second do not sort by creation. */
const other = (fixture: GitFixture, first: string) => listRuns(fixture.commonDir).find((id) => id !== first)!;

describe("parked runs", () => {
	async function parkedRun(options: Partial<Parameters<typeof harness>[0]> = {}) {
		const fixture = fixtures.create();
		const h = session(fixture, options);
		await h.command("add a greeting to the CLI");
		const runId = listRuns(fixture.commonDir).at(-1)!;
		const run = openRun(fixture.commonDir, runId);
		writeFileSync(run.paths.goal, VALID_GOAL);
		await h.tool("herder_run", { action: "approve_goal" });
		park(run);
		expect(isParked(run.state())).toBe(true);
		return { fixture, h, runId, run };
	}

	it("a parked run lets a new run start, and the session releases the parked run it held", async () => {
		const { fixture, h, runId: first, run } = await parkedRun();
		expect(readLock(run.paths.lock)?.sessionId).toBe(h.herder.lockId(h.herder.session(h.ctx)));
		// With only a parked run unfinished, an audit may start.
		await h.commands.get("herder-improve").handler("", h.ctx);
		expect(h.lastNotice()).toEqual({ level: "info", text: "Started the read-only /herder-improve audit." });
		await h.command("second goal");
		expect(h.lastNotice()).toMatchObject({ level: "info", text: expect.stringContaining("Started Herder run") });
		const second = other(fixture, first);
		expect(second).not.toBe(first);
		expect(readLock(run.paths.lock)).toBeNull();
		expect(readLock(openRun(fixture.commonDir, second).paths.lock)?.sessionId).toBe(h.herder.lockId(h.herder.session(h.ctx)));
		expect(run.state().status).toBe("approved");
		expect(isParked(run.state())).toBe(true);
		expect(h.statuses.get(STATUS_KEY)).toBe("herder: drafting goal");
		// The audits are not blocked by a parked run either, only by the unfinished second one.
		await h.commands.get("herder-simplify").handler("", h.ctx);
		expect(h.lastNotice()).toMatchObject({ level: "error", text: expect.stringContaining(`/herder resume ${second}`) });
		// Resuming hands the held run back and forth; a parked one is released, not finished.
		await h.command(`resume ${first}`);
		expect(readLock(openRun(fixture.commonDir, second).paths.lock)).toBeNull();
		await h.command(`resume ${second}`);
		expect(h.lastNotice()).toEqual({ text: `Resumed Herder run ${second}.`, level: "info" });
		expect(readLock(run.paths.lock)).toBeNull();
		expect(isParked(run.state())).toBe(true);
	});

	it("an unfinished run that is not parked still blocks new runs and audits in the same session", async () => {
		const { fixture, h, runId, run } = await parkedRun();
		// The head moved since verification.
		run.journal.append({ t: "integrate.completed", key: "k", from: run.state().integrationHead!, source: "s", head: "d".repeat(40), tree: "t", message: "m", task: "T1", checks: [] });
		expect(isParked(run.state())).toBe(false);
		await h.command("second goal");
		expect(h.lastNotice()).toMatchObject({ level: "error" });
		expect(h.lastNotice()!.text).toBe(`Herder run ${runId} is unfinished in this session. Continue it with /herder resume ${runId}, abandon it with /herder abort ${runId}, or start another run in a separate session.`);
		await expect(h.tool("herder_run", { action: "start", goal: "another goal" })).rejects.toThrow(`/herder resume ${runId}`);
		await h.commands.get("herder-improve").handler("", h.ctx);
		expect(h.lastNotice()).toMatchObject({ level: "error", text: expect.stringContaining(`/herder abort ${runId}`) });
		expect(listRuns(fixture.commonDir)).toEqual([runId]);
		// A delivery that started is not parked either.
		park(run);
		expect(isParked(run.state())).toBe(true);
		run.journal.append({ t: "delivery.started", mode: "series", target: "main", tip: "d".repeat(40), onto: "e".repeat(40), commits: [] });
		expect(isParked(run.state())).toBe(false);
		await h.command("second goal");
		expect(h.lastNotice()).toMatchObject({ level: "error" });
	});

	it("a run verified blocked is not parked: it blocks new runs and audits in the same session", async () => {
		const { fixture, h, runId, run } = await parkedRun();
		run.journal.append({
			t: "verify.completed", head: run.state().integrationHead!, checks: [], verdict: "blocked",
			criteria: [{ id: "AC-1", status: "not_met", evidence: "WHEN the program runs cannot be satisfied" }], verifierRan: true,
		});
		expect(isParked(run.state())).toBe(false);
		await h.command("second goal");
		expect(h.lastNotice()).toMatchObject({ level: "error", text: expect.stringContaining(`/herder resume ${runId}`) });
		await expect(h.tool("herder_run", { action: "start", goal: "second goal" })).rejects.toThrow(`/herder resume ${runId}`);
		await h.commands.get("herder-improve").handler("", h.ctx);
		expect(h.lastNotice()).toMatchObject({ level: "error", text: expect.stringContaining(`/herder abort ${runId}`) });
		expect(listRuns(fixture.commonDir)).toEqual([runId]);
	});

	it("tools and commands refuse to pick one of several unfinished runs, listing them; an id resolves it", async () => {
		const { fixture, h, runId: first } = await parkedRun();
		await h.command("fix the login flow");
		const second = other(fixture, first);
		await h.shutdown();
		const b = session(fixture, { sessionId: "session-b" });
		const listed = (text: string) => {
			expect(text).toContain("2 Herder runs are unfinished");
			expect(text).toContain(`${first} add a greeting to the CLI — parked (verified met, waiting for delivery)`);
			expect(text).toContain(`${second} fix the login flow — not parked (drafting)`);
			expect(text).toContain("/herder deliver <runId>");
		};
		for (const [name, params] of [["herder_step", { prompt: "x" }], ["herder_integrate", { source: "a", message: "m" }], ["herder_verify", {}], ["herder_check", {}], ["herder_deliver", {}], ["herder_run", { action: "record_decision", question: "q", answer: "a" }]] as const) {
			const error = await b.tool(name, params).then(() => undefined, (caught: Error) => caught);
			expect(error, name).toBeInstanceOf(Error);
			listed(error!.message);
		}
		for (const command of ["deliver", "resume", "abort"]) {
			await b.command(command);
			expect(b.lastNotice()).toMatchObject({ level: "error" });
			listed(b.lastNotice()!.text);
		}
		expect(readLock(openRun(fixture.commonDir, first).paths.lock)).toBeNull();
		expect(readLock(openRun(fixture.commonDir, second).paths.lock)).toBeNull();
		await b.command(`resume ${second}`);
		expect(b.lastNotice()).toEqual({ text: `Resumed Herder run ${second}.`, level: "info" });
		// Held, the run is the one meant.
		await expect(b.tool("herder_run", { action: "record_decision", question: "q", answer: "a" })).resolves.toMatchObject({ details: { runId: second } });
	});

	it("/herder deliver <runId> takes that run and delivers it; another live session's run is refused", async () => {
		const { fixture, h, runId: first, run } = await parkedRun();
		await h.command("fix the login flow");
		const second = other(fixture, first);
		const b = session(fixture, { sessionId: "session-b" });
		await b.command(`deliver ${second}`);
		expect(b.lastNotice()).toMatchObject({ level: "error", text: expect.stringMatching(/in use: run is locked by session session-a/) });
		await h.command(`deliver ${first} branch`);
		expect(h.lastNotice()).toMatchObject({ level: "info" });
		expect(h.confirm).toHaveBeenCalledTimes(2);
		expect(h.runtime().calls.at(-1)).toEqual(["deliver", { mode: "branch", curate: false }]);
		expect(run.state().status).toBe("delivered");
		expect(readLock(run.paths.lock)).toBeNull();
		// The session gave up its other run to deliver; it is the only unfinished one now, so it is meant again.
		expect(readLock(openRun(fixture.commonDir, second).paths.lock)).toBeNull();
		await expect(h.tool("herder_run", { action: "record_decision", question: "q", answer: "a" })).resolves.toMatchObject({ details: { runId: second } });
	});

	it("herder_deliver { runId } delivers a parked run the session does not hold", async () => {
		const { fixture, h, runId: first, run } = await parkedRun();
		await h.command("fix the login flow");
		const delivered = await h.tool("herder_deliver", { runId: first, mode: "squash", curate: true });
		expect(delivered.details).toMatchObject({ status: "delivered", mode: "squash" });
		expect(h.runtime().calls.at(-1)).toEqual(["deliver", { mode: "squash", curate: true }]);
		expect(run.state().status).toBe("delivered");
		await expect(h.tool("herder_deliver", { runId: first })).rejects.toThrow(/delivered/);
		expect(listRuns(fixture.commonDir)).toHaveLength(2);
	});

	it("a run whose journal records the removed standing approval still loads, shows as parked, resumes, and delivers after a confirmation", async () => {
		const fixture = fixtures.create();
		const h = session(fixture);
		await h.command("add a greeting to the CLI");
		const runId = listRuns(fixture.commonDir).at(-1)!;
		const run = openRun(fixture.commonDir, runId);
		writeFileSync(run.paths.goal, VALID_GOAL);
		const checks = [{ id: "unit", command: "true", timeoutMs: 60_000, integrate: true }];
		appendFileSync(run.paths.journal, `${JSON.stringify({ v: 1, t: "goal.approved", at: "2026-01-01T00:00:01.000Z", sha256: hashGoal(VALID_GOAL), checks, approvedBy: "standing", authorization: "The user approved this work.", grant: "selfdrive-1" })}\n`);
		park(run);
		await h.shutdown();
		const b = session(fixture, { sessionId: "session-b" });
		await b.command("status");
		expect(b.lastNotice()!.text).toContain("Parked runs (verified, waiting for delivery): 1");
		await b.command(`resume ${runId}`);
		expect(b.lastNotice()).toEqual({ text: `Resumed Herder run ${runId}.`, level: "info" });
		expect(b.sent.at(-1).content).toContain("- Status: approved\n- Verdict: met");
		await b.tool("herder_deliver", { runId });
		expect(b.confirm).toHaveBeenCalledTimes(1);
		expect(run.state().status).toBe("delivered");
	});

	it("status lists every parked run with its verified head and how to deliver it", async () => {
		const { fixture, h, runId: first, run } = await parkedRun();
		await h.command("status");
		expect(h.lastNotice()!.text).toContain("Parked runs (verified, waiting for delivery): 1");
		await h.command("fix the login flow");
		const second = other(fixture, first);
		const head = run.state().verification!.head;
		await h.command("status");
		const text = h.lastNotice()!.text;
		expect(text).toContain(`Herder run ${second}: fix the login flow`);
		expect(text).toContain(`  ${first} add a greeting to the CLI — verified met at ${head.slice(0, 12)}; deliver with /herder deliver ${first}`);
		expect(text).not.toContain(`  ${second} fix`);
		const tool = await h.tool("herder_run", { action: "status" });
		expect(tool.content[0].text).toBe(text);
		expect(tool.details).toMatchObject({ runId: second, parked: [{ runId: first, title: "add a greeting to the CLI", head }] });
		await h.command(`deliver ${first}`);
		await h.command("status");
		expect(h.lastNotice()!.text).not.toContain("Parked runs");
	});
});
