// The real runtime composition driven through the adapter's command and tools, with a fake agent runner.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CHECK_SLOT, createRuntimeFactory } from "../../src/adapter/runtime.ts";
import { FOLLOW_UP_TYPE } from "../../src/adapter/session.ts";
import { readLock } from "../../src/run/lock.ts";
import { refPrefix } from "../../src/run/paths.ts";
import { openRun } from "../../src/run/store.ts";
import type { Vcs } from "../../src/types.ts";
import { FakeRunner } from "../support/fake-runner.ts";
import { type GitFixture, useGitFixtures } from "../support/git-fixture.ts";
import { activeRun, builtinRoles, until } from "../support/helpers.ts";
import { harness } from "./harness.ts";

const GOAL = `# Goal: Create done.txt

## Intent
The project needs a done marker.

## Acceptance criteria
- AC-1: WHEN the work is finished THE SYSTEM SHALL have a done.txt file. verify: check:done

## Checks
| id | command | timeout | integrate |
| --- | --- | --- | --- |
| done | test -f done.txt | 1m | yes |
`;

const fixtures = useGitFixtures();

/** `wrap` replaces the runtime's view of git, to inject failures. */
async function approvedRun(wrap: (vcs: Vcs) => Vcs = (vcs) => vcs, roles = builtinRoles, goal = GOAL) {
	const fixture = fixtures.create();
	const runner = new FakeRunner([{ match: "create done.txt", files: { "done.txt": "done\n" }, text: "created done.txt" }]);
	const factory = createRuntimeFactory({ roles });
	const createRuntime: typeof factory = (env) => factory({ ...env, vcs: wrap(env.vcs) });
	const h = harness({ cwd: fixture.dir, options: { createRuntime, runner: () => runner } });
	fixtures.cleanup(h.shutdown);
	const base = fixture.head();
	await h.command("create done.txt");
	const runId = activeRun(fixture.commonDir)!;
	const run = openRun(fixture.commonDir, runId);
	expect(fixture.git("rev-parse", `${refPrefix(runId)}/base`, `${refPrefix(runId)}/integration`)).toBe(`${base}\n${base}`);
	writeFileSync(run.paths.goal, goal);
	writeFileSync(run.paths.plan, "- [ ] T1 (AC-1) create done.txt\n");
	await expect(h.tool("herder_run", { action: "approve_goal" })).resolves.toMatchObject({ details: { approved: true } });
	return { fixture, h, runner, runId, run, base };
}

const refsOf = (fixture: GitFixture, runId: string) => fixture.git("for-each-ref", "--format=%(refname)", `${refPrefix(runId)}/`);

describe("real runtime through the adapter", () => {
	it("steps, integrates, checks, verifies, and delivers a series", async () => {
		const { fixture, h, runner, runId, run, base } = await approvedRun();
		const step = await h.tool("herder_step", { prompt: "create done.txt", task: "T1", gate: "done", label: "create" });
		expect(step.details).toMatchObject({ status: "ok", reused: false, checks: [{ id: "done", passed: true }] });
		expect(runner.calls).toHaveLength(1);

		const integrated = await h.tool("herder_integrate", { source: step.details.key, message: "Add done marker", task: "T1" });
		expect(integrated.details).toMatchObject({ status: "integrated", checks: [{ id: "done", passed: true }] });
		const head = integrated.details.head as string;
		expect(fixture.git("rev-parse", `${refPrefix(runId)}/integration`)).toBe(head);
		expect(h.statuses.get("herder")).toBe("herder: ready · 1/1 tasks");
		expect(readFileSync(run.paths.progress, "utf8")).toContain("T1");

		const checked = await h.tool("herder_check", {});
		expect(checked.details.checks).toEqual([expect.objectContaining({ id: "done", passed: true, commit: head })]);
		expect(run.journal.read().filter((event) => event.t === "check.completed" && event.purpose === "manual")).toHaveLength(1);
		await expect(h.tool("herder_check", { commit: base })).resolves.toMatchObject({ details: { checks: [{ id: "done", passed: false }] } });
		expect(existsSync(join(run.paths.worktrees, "check"))).toBe(false);

		const verified = await h.tool("herder_verify", {});
		expect(verified.details).toMatchObject({ verdict: "met", head, verifierRan: false });

		const delivered = await h.tool("herder_deliver", { mode: "series" });
		expect(delivered.details).toMatchObject({ status: "delivered", mode: "series", target: "main" });
		expect(h.confirm).toHaveBeenLastCalledWith(`Deliver Herder run ${runId}?`, expect.stringContaining("Add done marker"), expect.objectContaining({ signal: expect.any(AbortSignal) }));
		expect(fixture.git("rev-list", `${base}..HEAD`).split("\n")).toHaveLength(1);
		expect(fixture.git("rev-parse", "HEAD^{tree}")).toBe(fixture.git("rev-parse", `${head}^{tree}`));
		expect(fixture.git("log", "-1", "--format=%B")).toBe("Add done marker");
		expect(fixture.git("log", "--format=%B", `${base}..HEAD`)).not.toMatch(/herder-/i);
		expect(fixture.read("done.txt")).toBe("done\n");
		expect(fixture.status()).toBe("");
		expect(refsOf(fixture, runId)).toBe("");
		expect(run.state().status).toBe("delivered");
		expect(readLock(run.paths.lock)).toBeNull();
		expect(h.statuses.has("herder")).toBe(false);
	});

	it("refuses new writing steps at the goal's max_fix_attempts until a decision is recorded", async () => {
		const { h, runner, run } = await approvedRun(undefined, builtinRoles, `${GOAL}\n## Budget\nmax_fix_attempts: 1\n`);
		runner.add({ match: "look", role: "explorer", text: "fine" });
		run.journal.append({ t: "verify.completed", head: run.state().integrationHead!, checks: [], verdict: "not_met", criteria: [], verifierRan: false });
		await expect(h.tool("herder_step", { prompt: "create done.txt" })).rejects.toThrow(/max_fix_attempts: 1/);
		expect(runner.calls).toHaveLength(0);
		// Read-only steps, checks, and verification stay available; a second verdict at the same head is still one round.
		await expect(h.tool("herder_step", { prompt: "look", role: "explorer" })).resolves.toMatchObject({ details: { status: "ok", text: "fine" } });
		await expect(h.tool("herder_check", {})).resolves.toMatchObject({ details: { checks: [{ id: "done", passed: false }] } });
		await expect(h.tool("herder_verify", {})).resolves.toMatchObject({ details: { verdict: "not_met" } });
		await expect(h.tool("herder_step", { prompt: "create done.txt" })).rejects.toThrow(/fix limit reached: 1 distinct/);
		await expect(h.tool("herder_run", { action: "record_decision", question: "Continue fixing?", answer: "yes" })).resolves.toBeDefined();
		await expect(h.tool("herder_step", { prompt: "create done.txt" })).resolves.toMatchObject({ details: { status: "ok", reused: false } });
		expect(runner.calls).toHaveLength(2);
	});

	it("resolves roles once per validation and rechecks permissions at execution", async () => {
		const roles = builtinRoles();
		const explorer = roles.get("explorer")!;
		let loads = 0;
		const { h, runner } = await approvedRun(undefined, () => {
			loads++;
			return new Map([["explorer", { ...explorer, write: loads === 2 }]]);
		});
		const script = 'await agent("inspect", { role: "explorer", write: true });';
		const denied = await h.tool("herder_workflow", { mode: "validate", script });
		expect(denied.details).toMatchObject({
			ok: false, problems: [{ severity: "error", line: 1, message: 'agent() role "explorer" is read-only; it cannot run with write: true.' }],
		});
		expect(loads).toBe(1);
		const allowed = await h.tool("herder_workflow", { mode: "validate", script });
		expect(allowed.details).toMatchObject({ ok: true, problems: [], agentCalls: 1 });
		expect(loads).toBe(2);
		await expect(h.tool("herder_step", { prompt: "inspect", role: "explorer", write: true }))
			.rejects.toThrow('role "explorer" is read-only; it cannot run with write: true');
		expect(loads).toBe(3);
		expect(runner.calls).toHaveLength(0);
	});

	it("runs a workflow script in the background and reports it in one follow-up", async () => {
		const { fixture, h, runner, runId, run } = await approvedRun();
		const script = 'const step = await agent("create done.txt", { task: "T1", gate: "done" });\nif (step.status !== "ok") return step.status;\nconst result = await integrate(step, { message: "Add done marker", task: "T1" });\nreturn result.status;';
		const validated = await h.tool("herder_workflow", { mode: "validate", script });
		expect(validated.details.ok).toBe(true);
		const started = await h.tool("herder_workflow", { mode: "run", script });
		expect(started.details.launch).toBe(1);
		for (let i = 0; i < 200 && !h.sent.some((message) => message.customType === FOLLOW_UP_TYPE); i++) await new Promise((resolve) => setTimeout(resolve, 25));
		const followUps = h.sent.filter((message) => message.customType === FOLLOW_UP_TYPE);
		expect(followUps).toHaveLength(1);
		expect(followUps[0].content).toContain(`Herder launch 1 of run ${runId} completed.`);
		expect(followUps[0].content).toContain("0 reused, 0 changed, 1 new");
		expect(followUps[0].content).toContain("integrated");
		expect(runner.calls).toHaveLength(1);
		expect(run.state().launches.get(1)?.settled?.status).toBe("completed");
		expect(fixture.git("show", `${refPrefix(runId)}/integration:done.txt`)).toBe("done");
		expect(h.statuses.get("herder")).toBe("herder: ready · 1/1 tasks");
		expect(fixture.status()).toBe("");
	});

	it("reports step warnings the script did not return, also when a relaunch reuses the step", async () => {
		const { h, runner, runId, run } = await approvedRun();
		runner.add({ match: "inspect", files: { "oops.txt": "x\n" } }, { match: "look", text: "fine" });
		const followUps = () => h.sent.filter((message) => message.customType === FOLLOW_UP_TYPE);
		const script = 'await agent("inspect", { id: "inspect", role: "explorer" });\nawait agent("look", { id: "look", role: "explorer" });';
		const text = (launch: number, steps: string) => [
			`Herder launch ${launch} of run ${runId} completed.`,
			`Steps: ${steps}.`,
			"Warning (step inspect-0): The read-only step changed files; the changes were discarded.",
			"The script returned no value.",
			"Check the step results above, then continue: herder_check or herder_verify, or relaunch with a revised script.",
		].join("\n");
		await h.tool("herder_workflow", { mode: "run", script });
		await until(() => followUps().length === 1, "the first follow-up");
		expect(followUps()[0].content).toBe(text(1, "0 reused, 0 changed, 2 new"));
		await h.tool("herder_workflow", { mode: "run", scriptPath: join(run.paths.scripts, "1.js"), resume: 1 });
		await until(() => followUps().length === 2, "the second follow-up");
		expect(followUps()[1].content).toBe(text(2, "2 reused, 0 changed, 0 new"));
		expect(runner.calls).toHaveLength(2);
	});

	it("prints no warning line for a launch without warnings", async () => {
		const { h, runner, runId } = await approvedRun();
		runner.add({ match: "look", text: "fine" });
		await h.tool("herder_workflow", { mode: "run", script: 'await agent("look", { role: "explorer" });' });
		const followUp = () => h.sent.find((message) => message.customType === FOLLOW_UP_TYPE);
		await until(() => followUp() !== undefined, "the follow-up");
		expect(followUp().content).toBe([
			`Herder launch 1 of run ${runId} completed.`,
			"Steps: 0 reused, 0 changed, 1 new.",
			"The script returned no value.",
			"Check the step results above, then continue: herder_check or herder_verify, or relaunch with a revised script.",
		].join("\n"));
	});

	it.each([true, false])("reports a stopped launch in the reply, with the warnings of its finished steps (step warns: %s)", async (warns) => {
		const { h, runner } = await approvedRun();
		runner.add({ match: "inspect", text: "fine", ...(warns ? { files: { "oops.txt": "x\n" } } : {}) }, { match: "wait", hang: true });
		await h.tool("herder_workflow", { mode: "run", script: 'await agent("inspect", { id: "inspect", role: "explorer" });\nawait agent("wait", { id: "wait", role: "explorer" });' });
		await until(() => runner.callsMatching("wait").length === 1, "the second step");
		const stopped = await h.tool("herder_workflow", { mode: "stop" });
		expect(stopped.details).toMatchObject({ launch: 1, status: "stopped" });
		expect(stopped.content[0].text).toBe([
			"Launch 1 stopped: 0 reused, 0 changed, 2 new. stopped by the main model",
			...(warns ? ["Warning (step inspect-0): The read-only step changed files; the changes were discarded."] : []),
		].join("\n"));
		expect(h.sent.filter((message) => message.customType === FOLLOW_UP_TYPE)).toHaveLength(0);
	});

	it("abort journals the run abandoned and removes its refs", async () => {
		const { fixture, h, runId, run } = await approvedRun();
		await h.tool("herder_step", { prompt: "create done.txt" });
		expect(refsOf(fixture, runId)).not.toBe("");
		await h.command("abort");
		expect(run.state().status).toBe("abandoned");
		expect(refsOf(fixture, runId)).toBe("");
		expect(fixture.status()).toBe("");
	});

	it("abort reports a cleanup failure as a warning and still releases the run", async () => {
		let fail = false;
		const { h, runId, run } = await approvedRun((vcs) => ({ ...vcs, deleteRefs: (prefix) => { if (fail) throw new Error("refs are busy"); vcs.deleteRefs(prefix); } }));
		fail = true;
		await h.command("abort");
		expect(h.lastNotice()).toMatchObject({ level: "warning" });
		expect(h.lastNotice()!.text).toContain(`Abandoned Herder run ${runId}`);
		expect(h.lastNotice()!.text).toContain("refs are busy");
		expect(run.state().status).toBe("abandoned");
		expect(readLock(run.paths.lock)).toBeNull();
		expect(h.statuses.has("herder")).toBe(false);
	});

	it.each([false, true])("/herder deliver notifies at the level its cleanup calls for (cleanup fails: %s)", async (fails) => {
		let fail = false;
		const { fixture, h, runId, run } = await approvedRun((vcs) => ({ ...vcs, deleteRefs: (prefix) => { if (fail) throw new Error("refs are busy"); vcs.deleteRefs(prefix); } }));
		const step = await h.tool("herder_step", { prompt: "create done.txt", task: "T1" });
		await h.tool("herder_integrate", { source: step.details.key, message: "Add done marker", task: "T1" });
		await expect(h.tool("herder_verify", {})).resolves.toMatchObject({ details: { verdict: "met" } });
		fail = fails;
		await h.command("deliver");
		const { text, level } = h.lastNotice()!;
		expect(run.state().status).toBe("delivered");
		expect(text).toContain("Delivered (series) to main");
		expect(level).toBe(fails ? "warning" : "info");
		if (!fails) {
			expect(text).not.toContain("Warning:");
			return;
		}
		expect(text).toMatch(/^Warning: cleanup failed .*refs are busy; \/herder clean removes what remains\.$/m);
		expect(refsOf(fixture, runId)).not.toBe("");
		await h.command("clean");
		expect(h.lastNotice()).toEqual({ text: `Deleted 1 Herder run(s): ${runId}.`, level: "info" });
		expect(refsOf(fixture, runId)).toBe("");
	});

	it("returns journaled check results when removing the check worktree fails", async () => {
		let added = false;
		const { h, run } = await approvedRun((vcs) => ({
			...vcs,
			addWorktree: (path, commit) => { vcs.addWorktree(path, commit); added = true; },
			removeWorktree: (path) => { if (added && path.endsWith(CHECK_SLOT)) throw new Error("worktree is busy"); vcs.removeWorktree(path); },
		}));
		await expect(h.tool("herder_check", {})).resolves.toMatchObject({ details: { checks: [{ id: "done", passed: false }] } });
		expect(run.journal.read().filter((event) => event.t === "check.completed" && event.purpose === "manual")).toHaveLength(1);
	});
});
