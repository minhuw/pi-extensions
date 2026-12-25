// Foreman main-agent review flow through the adapter's tools and the real Herder runtime composition.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { claimDelegationMode, type DelegationMode, type ForemanPool } from "../../../session-modes.ts";
import { createRuntimeFactory } from "../../src/adapter/runtime.ts";
import { FOLLOW_UP_TYPE } from "../../src/adapter/session.ts";
import { readLock } from "../../src/run/lock.ts";
import { refPrefix } from "../../src/run/paths.ts";
import { openRun } from "../../src/run/store.ts";
import { FakeRunner } from "../support/fake-runner.ts";
import { useGitFixtures } from "../support/git-fixture.ts";
import { activeRun, builtinRoles, until } from "../support/helpers.ts";
import { harness } from "./harness.ts";

const SESSION_ID = "session-a";
const MODEL = { provider: "faux", id: "faux-model" } as const;
const FOREMAN_POOL: ForemanPool = { workers: [{ provider: MODEL.provider, modelId: MODEL.id }], arena: true };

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

const WORKFLOW = 'const step = await agent("create done.txt", { task: "T1", gate: "done" });\nif (step.status !== "ok") return step.status;\nconst result = await integrate(step, { message: "Add done marker", task: "T1" });\nreturn result.status;';

const fixtures = useGitFixtures();

async function approvedRun() {
	const fixture = fixtures.create();
	const runner = new FakeRunner([{ match: "create done.txt", files: { "done.txt": "done\n" }, text: "created done.txt" }]);
	const createRuntime = createRuntimeFactory({ roles: builtinRoles });
	const h = harness({
		cwd: fixture.dir,
		options: { createRuntime, runner: () => runner },
		context: { model: MODEL, modelRegistry: { getAvailable: () => [MODEL] } },
	});
	fixtures.cleanup(h.shutdown);
	const base = fixture.head();
	await h.command("create done.txt");
	const runId = activeRun(fixture.commonDir)!;
	const run = openRun(fixture.commonDir, runId);
	expect(fixture.git("rev-parse", `${refPrefix(runId)}/base`, `${refPrefix(runId)}/integration`)).toBe(`${base}\n${base}`);
	writeFileSync(run.paths.goal, GOAL);
	writeFileSync(run.paths.plan, "- [ ] T1 (AC-1) create done.txt\n");
	await expect(h.tool("herder_run", { action: "approve_goal" })).resolves.toMatchObject({ details: { approved: true } });
	return { fixture, h, runner, runId, run, base };
}

function publishMode(mode: DelegationMode) {
	const claim = claimDelegationMode(SESSION_ID);
	fixtures.cleanup(() => { claim.release(); });
	claim.publish(mode);
	return claim;
}

const followUps = (sent: any[]) => sent.filter((message) => message.customType === FOLLOW_UP_TYPE);
const pendingFollowUp = (sent: any[]) => sent.find((message) => message.customType === FOLLOW_UP_TYPE && message.details?.pendingReview);

async function waitForPending(h: ReturnType<typeof harness>) {
	await until(() => pendingFollowUp(h.sent) !== undefined, "the Foreman review follow-up");
	return pendingFollowUp(h.sent);
}

describe("Foreman main-agent review", () => {
	it("holds a review until the session settles", async () => {
		const { h } = await approvedRun();
		publishMode(FOREMAN_POOL);
		let idle = false;
		Object.assign(h.ctx, { isIdle: () => idle });
		await h.tool("herder_workflow", { mode: "run", script: WORKFLOW });
		await until(() => !!h.herder.session(h.ctx).held?.foremanReview, "the pending review");
		expect(pendingFollowUp(h.sent)).toBeUndefined();
		idle = true;
		for (const handler of h.handlers.get("agent_settled") ?? []) await handler({ type: "agent_settled" }, h.ctx);
		expect(pendingFollowUp(h.sent)).toBeDefined();
	});

	it("does not deliver a review cancelled while held", async () => {
		const { h } = await approvedRun();
		publishMode(FOREMAN_POOL);
		let idle = false;
		Object.assign(h.ctx, { isIdle: () => idle });
		await h.tool("herder_workflow", { mode: "run", script: WORKFLOW });
		await until(() => !!h.herder.session(h.ctx).held?.foremanReview, "the pending review");
		await h.tool("herder_workflow", { mode: "stop" });
		idle = true;
		for (const handler of h.handlers.get("agent_settled") ?? []) await handler({ type: "agent_settled" }, h.ctx);
		expect(pendingFollowUp(h.sent)).toBeUndefined();
	});
	it("guides direct steps and requires a nonblank review summary before direct integration", async () => {
		const { fixture, h, runId, run, base } = await approvedRun();
		publishMode(FOREMAN_POOL);

		const step = await h.tool("herder_step", { prompt: "create done.txt", task: "T1", gate: "done", label: "create" });
		expect(step.details).toMatchObject({ status: "ok", reused: false, checks: [{ id: "done", passed: true }] });
		const commit = step.details.commit as string;
		expect(step.content[0].text).toContain(`git diff ${base}...${commit}`);
		expect(step.content[0].text).toContain("herder_check");
		expect(step.content[0].text).toContain("herder_integrate");

		await expect(h.tool("herder_integrate", { source: step.details.key, message: "Add done marker", task: "T1" })).rejects.toThrow(/review summary/);
		await expect(h.call("herder_integrate", { source: step.details.key, message: "Add done marker", task: "T1", review: "   " })).rejects.toThrow(/review summary/);
		expect(fixture.git("rev-parse", `${refPrefix(runId)}/integration`)).toBe(base);
		expect(run.state().integrations).toHaveLength(0);

		const integrated = await h.tool("herder_integrate", {
			source: step.details.key, message: "Add done marker", task: "T1", review: "I inspected the exact diff and ran herder_check.",
		});
		expect(integrated.details).toMatchObject({ status: "integrated", checks: [{ id: "done", passed: true }] });
		expect(fixture.git("rev-parse", `${refPrefix(runId)}/integration`)).toBe(integrated.details.head);
	});

	it("preserves gate_failed refusals in Foreman regardless of the review summary", async () => {
		const { fixture, h, runner, runId, base } = await approvedRun();
		publishMode(FOREMAN_POOL);
		runner.add({ match: "create bad.txt", files: { "bad.txt": "bad\n" }, text: "created bad.txt" });

		const step = await h.tool("herder_step", { prompt: "create bad.txt", task: "T1", gate: "done", label: "bad" });
		expect(step.details).toMatchObject({ status: "gate_failed" });
		await expect(h.tool("herder_integrate", { source: step.details.key, message: "Add bad file", task: "T1" })).rejects.toThrow(/gate_failed/);
		await expect(h.tool("herder_integrate", { source: step.details.key, message: "Add bad file", task: "T1", review: "reviewed" })).rejects.toThrow(/gate_failed/);
		expect(fixture.git("rev-parse", `${refPrefix(runId)}/integration`)).toBe(base);
	});

	it("parks a Foreman workflow integration, exposes it in status, and resumes only the exact pending candidate", async () => {
		const { fixture, h, runner, runId, run, base } = await approvedRun();
		const claim = publishMode(FOREMAN_POOL);

		const started = await h.tool("herder_workflow", { mode: "run", script: WORKFLOW });
		expect(started.details.launch).toBe(1);
		const message = await waitForPending(h);
		expect(message).toMatchObject({ customType: FOLLOW_UP_TYPE, display: true });
		expect(message.content).toContain(`parent ${base}`);
		expect(message.content).toContain("git diff");
		expect(message.content).toContain("herder_check");
		expect(message.content).toContain('mode: "review"');
		expect(h.pi.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ customType: FOLLOW_UP_TYPE }), { triggerTurn: true, deliverAs: "followUp" });

		expect(fixture.git("rev-parse", `${refPrefix(runId)}/integration`)).toBe(base);
		expect(run.state().integrations).toHaveLength(0);

		const status = await h.tool("herder_run", { action: "status" });
		const pending = status.details.pendingReview;
		expect(pending).toMatchObject({ launch: 1, parent: base, task: "T1", checks: [{ id: "done", passed: true }] });
		const candidate = pending.commit as string;
		const source = pending.source as string;
		expect(candidate).toMatch(/^[0-9a-f]{40}$/);
		expect(source).toMatch(/^[0-9a-f]{40}$/);
		expect(message.content).toContain(candidate);
		expect(message.content).toContain(source);
		expect(message.content).toContain("done passed");
		expect(status.content[0].text).toContain("Pending Foreman review");
		expect(status.content[0].text).toContain(candidate);
		expect(status.content[0].text).toContain(source);

		const checked = await h.call("herder_check", { commit: candidate });
		expect(checked.details.checks).toMatchObject([{ commit: candidate, id: "done", passed: true }]);
		await expect(h.call("herder_workflow", { mode: "review", commit: candidate.slice(0, 12), review: "looks good" })).rejects.toThrow(/does not match/);
		await expect(h.tool("herder_workflow", { mode: "review", commit: candidate })).rejects.toThrow(/review summary/);
		await expect(h.tool("herder_workflow", { mode: "review", commit: candidate, review: "   " })).rejects.toThrow(/review summary/);
		expect(fixture.git("rev-parse", `${refPrefix(runId)}/integration`)).toBe(base);
		expect(run.state().integrations).toHaveLength(0);
		expect(runner.calls).toHaveLength(1);

		claim.publish("swarm");
		expect(fixture.git("rev-parse", `${refPrefix(runId)}/integration`)).toBe(base);
		expect((await h.tool("herder_run", { action: "status" })).details.pendingReview).toMatchObject({ commit: candidate });

		writeFileSync(run.paths.goal, `${GOAL}\nExtra\n`);
		await expect(h.tool("herder_workflow", { mode: "review", commit: candidate, review: "validated" })).rejects.toThrow(/changed after approval/);
		writeFileSync(run.paths.goal, GOAL);

		const review = "I personally inspected the exact diff and validated the checks.";
		const reviewed = await h.call("herder_workflow", { mode: "review", commit: candidate, review, script: "", resume: 0 });
		expect(reviewed.details).toMatchObject({ action: "review", launch: 1, commit: candidate, parent: base, source, review });
		await until(() => fixture.git("rev-parse", `${refPrefix(runId)}/integration`) === candidate, "the reviewed integration to advance");
		expect(run.state().integrations).toHaveLength(1);
		expect(runner.calls).toHaveLength(1);
		await until(() => followUps(h.sent).some((entry) => entry.details?.launch === 1 && entry.details?.status === "completed"), "the launch completion follow-up");
		expect((await h.tool("herder_run", { action: "status" })).details.pendingReview).toBeUndefined();
		await expect(h.tool("herder_workflow", { mode: "review", commit: candidate, review: "again" })).rejects.toThrow(/No Foreman review is pending/);
	});

	it("picks up Foreman during a launch and requires a separate review for each integration", async () => {
		const { fixture, h, runner, runId, run } = await approvedRun();
		const claim = publishMode("swarm");
		runner.rules[0]!.edit = () => { claim.publish(FOREMAN_POOL); };
		runner.add({ match: "write second", files: { "other.txt": "second\n" } });
		const script = `await integrate(await agent("create done.txt"), { message: "First", task: "T1" });
			await integrate(await agent("write second"), { message: "Second", task: "T2" });`;
		await h.call("herder_workflow", { mode: "run", script });
		const first = (await waitForPending(h)).details.pendingReview;
		await h.call("herder_workflow", { mode: "review", commit: first.commit, review: "Inspected first file and check." });
		await until(() => followUps(h.sent).length === 2, "the second review");
		const second = (await h.call("herder_run", { action: "status" })).details.pendingReview;
		expect(second).toMatchObject({ parent: first.commit, task: "T2" });
		await expect(h.call("herder_workflow", { mode: "review", commit: first.commit, review: "duplicate" })).rejects.toThrow(/does not match/);
		expect(fixture.git("rev-parse", `${refPrefix(runId)}/integration`)).toBe(first.commit);
		await h.call("herder_workflow", { mode: "review", commit: second.commit, review: "Inspected second file and check." });
		await until(() => run.state().launches.get(1)?.settled?.status === "completed", "the reviewed launch to finish");
		expect(run.state().integrations).toHaveLength(2);
		expect(runner.calls).toHaveLength(2);
		expect(h.confirm).toHaveBeenCalledTimes(1); // Goal approval only.
	});

	it("cancels a pending review on stop and rejects a stale review afterward", async () => {
		const { fixture, h, runner, runId, run, base } = await approvedRun();
		publishMode(FOREMAN_POOL);

		await h.tool("herder_workflow", { mode: "run", script: WORKFLOW });
		await waitForPending(h);
		const candidate = (await h.tool("herder_run", { action: "status" })).details.pendingReview.commit as string;

		const stopped = await h.tool("herder_workflow", { mode: "stop" });
		expect(stopped.details).toMatchObject({ launch: 1, status: "stopped" });
		expect(fixture.git("rev-parse", `${refPrefix(runId)}/integration`)).toBe(base);
		expect(run.state().integrations).toHaveLength(0);
		expect((await h.tool("herder_run", { action: "status" })).details.pendingReview).toBeUndefined();
		expect(followUps(h.sent)).toHaveLength(1);
		await expect(h.tool("herder_workflow", { mode: "review", commit: candidate, review: "late review" })).rejects.toThrow(/No Foreman review is pending/);
		expect(runner.calls).toHaveLength(1);
	});

	it("cancels a pending review on session shutdown and releases the run", async () => {
		const { fixture, h, runId, run, base } = await approvedRun();
		publishMode(FOREMAN_POOL);

		await h.tool("herder_workflow", { mode: "run", script: WORKFLOW });
		await waitForPending(h);
		await h.shutdown();
		expect(fixture.git("rev-parse", `${refPrefix(runId)}/integration`)).toBe(base);
		expect(run.state().integrations).toHaveLength(0);
		expect(readLock(run.paths.lock)).toBeNull();
		expect(h.statuses.has("herder")).toBe(false);
	});

	it.each(["throw", "reject"])("cancels a pending review when notification fails (%s)", async (failureMode) => {
		const { fixture, h, runId, run, base } = await approvedRun();
		publishMode(FOREMAN_POOL);
		vi.mocked(h.pi.sendMessage).mockImplementationOnce(() => {
			const error = new Error("notification failed");
			if (failureMode === "throw") throw error;
			return Promise.reject(error);
		});

		await h.tool("herder_workflow", { mode: "run", script: WORKFLOW });
		await until(() => followUps(h.sent).some((entry) => entry.details?.status === "failed"), "the failed launch follow-up");
		const failure = followUps(h.sent).find((entry) => entry.details?.status === "failed");
		expect(failure.content).toContain("notification failed");
		expect(fixture.git("rev-parse", `${refPrefix(runId)}/integration`)).toBe(base);
		expect(run.state().integrations).toHaveLength(0);
		expect(pendingFollowUp(h.sent)).toBeUndefined();
		expect((await h.tool("herder_run", { action: "status" })).details.pendingReview).toBeUndefined();
	});

	it.each(["swarm", "off"] as const)("keeps %s direct integration unchanged", async (mode) => {
		const { fixture, h, runId, run, base } = await approvedRun();
		publishMode(mode);

		const step = await h.tool("herder_step", { prompt: "create done.txt", task: "T1", gate: "done", label: "create" });
		expect(step.content[0].text).not.toContain("Foreman review");
		expect(fixture.git("rev-parse", `${refPrefix(runId)}/integration`)).toBe(base);
		const integrated = await h.tool("herder_integrate", { source: step.details.key, message: "Add done marker", task: "T1" });
		expect(integrated.details).toMatchObject({ status: "integrated" });
		expect(fixture.git("rev-parse", `${refPrefix(runId)}/integration`)).toBe(integrated.details.head);
		expect(run.state().integrations).toHaveLength(1);
	});

	it("keeps Swarm workflow integration working without a Foreman review", async () => {
		const { fixture, h, runner, runId, run } = await approvedRun();
		publishMode("swarm");

		const started = await h.tool("herder_workflow", { mode: "run", script: WORKFLOW });
		expect(started.details.launch).toBe(1);
		await until(() => followUps(h.sent).some((entry) => entry.details?.launch === 1 && entry.details?.status === "completed"), "the Swarm launch completion");
		expect(followUps(h.sent)).toHaveLength(1);
		expect(pendingFollowUp(h.sent)).toBeUndefined();
		expect(run.state().integrations).toHaveLength(1);
		expect(fixture.git("rev-parse", `${refPrefix(runId)}/integration`)).toBe(run.state().integrationHead);
		expect(runner.calls).toHaveLength(1);
	});

	it("reuses a reviewed Foreman integration on replay without another review", async () => {
		const { fixture, h, runner, runId, run } = await approvedRun();
		publishMode(FOREMAN_POOL);

		await h.tool("herder_workflow", { mode: "run", script: WORKFLOW });
		await waitForPending(h);
		const candidate = (await h.tool("herder_run", { action: "status" })).details.pendingReview.commit as string;
		await h.tool("herder_workflow", { mode: "review", commit: candidate, review: "validated" });
		await until(() => followUps(h.sent).some((entry) => entry.details?.launch === 1 && entry.details?.status === "completed"), "the first completion");

		const replayed = await h.tool("herder_workflow", { mode: "run", scriptPath: join(run.paths.scripts, "1.js"), resume: 1 });
		expect(replayed.details.launch).toBe(2);
		await until(() => followUps(h.sent).some((entry) => entry.details?.launch === 2), "the replay completion");
		expect(followUps(h.sent).filter((entry) => entry.details?.pendingReview)).toHaveLength(1);
		expect(runner.calls).toHaveLength(1);
		expect(run.state().integrations).toHaveLength(1);
		expect(fixture.git("rev-parse", `${refPrefix(runId)}/integration`)).toBe(candidate);
	});
});
