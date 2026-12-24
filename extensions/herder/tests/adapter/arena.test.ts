// Delegation's real Arena host, Herder's tools, launch sandbox, journal, and Git worktrees in one process.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { registerArena } from "../../../delegation/arena.ts";
import { arenaHistory } from "../../../delegation/arena-history.ts";
import { claimDelegationMode, sessionModes, type ForemanPool } from "../../../session-modes.ts";
import { createRuntimeFactory } from "../../src/adapter/runtime.ts";
import { FOLLOW_UP_TYPE } from "../../src/adapter/session.ts";
import { integrationRef } from "../../src/run/paths.ts";
import { openRun } from "../../src/run/store.ts";
import { FakeRunner } from "../support/fake-runner.ts";
import { useGitFixtures } from "../support/git-fixture.ts";
import { activeRun, builtinRoles, until } from "../support/helpers.ts";
import { harness, VALID_GOAL } from "./harness.ts";

// Two pairs run side by side even on a small CI machine.
vi.mock("../../src/config.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("../../src/config.ts")>();
	return { ...original, LIMITS: { ...original.LIMITS, concurrentAgents: 4 } };
});

const fixtures = useGitFixtures();
const WORKERS = [{ provider: "north", modelId: "alpha-private" }, { provider: "south", modelId: "beta-private" }];
const POOL: ForemanPool = { workers: WORKERS, thinking: "high", arena: true };
const STEP = { prompt: "write the result", id: "result", task: "T1", gate: "unit" };

function fakeWorkers() {
	return new FakeRunner(WORKERS.map(({ modelId }, i) => ({
		match: (request) => request.worker?.modelId === modelId,
		files: (request) => ({ [`${/result|\w+$/.exec(request.prompt.split("\n")[0]!)![0]}.txt`]: `variant ${i}\n` }),
		text: `Variant ${i}, written by ${modelId}`, session: { id: `private-session-${i}` },
	})));
}

/** One activation of both extensions on a saved session, as a start or a /reload creates it. */
async function activate(cwd: string, manager: SessionManager, runner: FakeRunner, git: (...args: string[]) => string) {
	const mode = claimDelegationMode(manager.getSessionId());
	fixtures.cleanup(() => { mode.release(); });
	const h = harness({
		cwd, options: { createRuntime: createRuntimeFactory({ roles: builtinRoles }), runner: () => runner },
		context: { sessionManager: manager, model: { provider: "parent", id: "judge" }, modelRegistry: {
			getAvailable: () => WORKERS.map(({ provider, modelId }) => ({ provider, id: modelId })), find: () => undefined,
		} },
	});
	let active: string[] = [];
	Object.assign(h.pi, {
		getActiveTools: () => active, setActiveTools: (tools: string[]) => { active = tools; },
		appendEntry: manager.appendCustomEntry.bind(manager),
		exec: async (_command: string, args: string[]) => ({ stdout: git(...args), stderr: "", code: 0, killed: false, truncated: false }),
	});
	registerArena(h.pi);
	fixtures.cleanup(h.shutdown);
	mode.publish(POOL);
	for (const handler of h.handlers.get("session_start")!) await handler({ type: "session_start" }, h.ctx);
	const history = () => arenaHistory(h.ctx);
	return {
		h, mode, history,
		ballot: async () => { await until(() => !!history().pending, "a ballot"); return history().pending!; },
		verdict: (match_id: string, fields: object) => h.call("foreman_verdict", { match_id, ...fields }),
		completed: async (launch: number) => {
			const found = () => h.sent.find((message) => message.customType === FOLLOW_UP_TYPE && message.details.launch === launch && !message.details.pendingReview);
			await until(() => !!found(), `the follow-up of launch ${launch}`);
			return found();
		},
	};
}

async function setup() {
	const fixture = fixtures.create();
	const manager = SessionManager.inMemory();
	const runner = fakeWorkers();
	const session = await activate(fixture.dir, manager, runner, fixture.git);
	await session.h.command("write the result");
	const run = openRun(fixture.commonDir, activeRun(fixture.commonDir)!);
	writeFileSync(run.paths.goal, VALID_GOAL.replace("| true |", "| test -s result.txt |"));
	await session.h.call("herder_run", { action: "approve_goal" });
	return { ...session, fixture, manager, runner, run, base: fixture.head() };
}

const text = (result: { content: { text: string }[] }) => result.content[0]!.text;

it("hands a direct step to the background, stays blind until the vote, and publishes the main session's own version", async () => {
	const { h, fixture, run, base, runner, mode, ballot, verdict, completed, history } = await setup();
	const started = await h.call("herder_step", STEP);
	expect(started.details).toMatchObject({ launch: 1 });
	const id = await ballot();
	const status = await h.call("herder_run", { action: "status" });
	expect(JSON.stringify([started, status, h.sent])).not.toMatch(/north|south|alpha-|beta-|private-session|refs\/herder|arena-[01]/);
	expect(h.sent.at(-1)).toMatchObject({ customType: "foreman-arena-ready", content: expect.stringContaining("Gate unit passed") });

	const reveal = text(await verdict(id, { verdict: "B", reason: "Clearer result" }));
	expect(reveal).toContain(`Pinned base ${base}`);
	const candidate = /^B = \S+ \(commit (\w{40})\)$/m.exec(reveal)![1]!;

	// As the reply says: a worktree on the candidate, a commit, a check while the launch waits, then the adoption.
	const workspace = mkdtempSync(join(tmpdir(), "herder-own-"));
	fixtures.cleanup(() => rmSync(workspace, { recursive: true, force: true }));
	fixture.git("worktree", "add", "-q", "--detach", workspace, candidate);
	writeFileSync(join(workspace, "result.txt"), "my improvement\n");
	fixture.git("-C", workspace, "commit", "-qam", "Improve the result");
	const own = fixture.git("-C", workspace, "rev-parse", "HEAD");
	expect((await h.call("herder_check", { commit: own })).details.checks).toMatchObject([{ id: "unit", passed: true }]);
	await expect(verdict(id, { adopted: "B", repaired: true, commit: "0".repeat(40) })).rejects.toThrow(/descends from the pinned base.*stays open/);
	await verdict(id, { adopted: "B", repaired: true, commit: own });
	fixture.git("worktree", "remove", "--force", workspace);

	const step = (await completed(1)).details.value;
	expect(step).toMatchObject({ status: "ok", key: "result-0", text: expect.stringMatching(/main session modified/), checks: [{ passed: true }] });
	expect(fixture.git("show", `${step.commit}:result.txt`)).toBe("my improvement");
	expect(fixture.git("rev-parse", `${step.commit}^`)).toBe(base);
	expect(history().matches.get(id)!.last).toMatchObject({ phase: "adoption", adopted: "B", repaired: true });

	await expect(h.call("herder_integrate", { source: step.key, message: "Save" })).rejects.toThrow(/review summary/);
	await h.call("herder_integrate", { source: step.key, message: "Save", task: "T1", review: "Inspected the diff" });
	expect(fixture.git("show", `${integrationRef(run.runId)}:result.txt`)).toBe("my improvement");
	expect((await h.call("herder_verify", {})).details).toMatchObject({ verdict: "met", verifierRan: false }); // Still a trivial run.

	mode.publish({ workers: WORKERS });
	expect((await h.call("herder_step", { ...STEP, base })).details).toMatchObject({ reused: true, commit: step.commit });
	expect(runner.calls).toHaveLength(2);
}, 60_000);

it("delivers one ballot at a time to a launch, and leaves nothing pending when it stops", async () => {
	const { h, run, ballot, verdict, completed, history } = await setup();
	const script = `return (await parallel(["one", "two"].map((name) => () => agent("write " + name, { id: name })))).map((step) => [step.status, step.key]);`;
	await h.call("herder_workflow", { mode: "run", script });
	const ballots = () => h.sent.filter((message) => message.customType === "foreman-arena-ready");
	const first = await ballot();
	await until(() => run.state().liveAgentStarts === 4 && [...run.state().steps.values()].filter((step) => step.status === "ok").length === 4, "both pairs");
	expect(ballots()).toHaveLength(1);
	await verdict(first, { verdict: "A", reason: "Better" });
	await until(() => ballots().length === 2, "the second ballot");
	const second = await ballot();
	await verdict(second, { verdict: "neither", reason: "Both miss the point" });
	await verdict(second, { adopted: "neither", repaired: false });
	await verdict(first, { adopted: "A", repaired: false });
	expect((await completed(1)).details.value.map(([status]: string[]) => status).sort()).toEqual(["failed", "ok"]);

	await h.call("herder_workflow", { mode: "run", script, resume: 1 }); // Only the failed step holds a new match.
	const third = await ballot();
	const stopped = await h.call("herder_workflow", { mode: "stop" });
	expect(stopped.details).toMatchObject({ status: "stopped", reused: 1, new: 1 });
	expect(history().pending).toBeUndefined();
	expect(history().matches.get(third)!.last).toMatchObject({ phase: "failed", failure: "cancelled" });
}, 60_000);

it("reruns an undecided pair after /reload, with the new activation's host", async () => {
	const { h, fixture, manager, runner, run, base, ballot, history } = await setup();
	await h.call("herder_step", STEP);
	const lost = await ballot();
	const before = sessionModes().arenaHosts!.get(manager.getSessionId());
	await h.shutdown();
	expect(sessionModes().arenaHosts!.has(manager.getSessionId())).toBe(false);
	expect(history().matches.get(lost)!.last).toMatchObject({ phase: "failed", failure: "cancelled" });

	const next = await activate(fixture.dir, manager, runner, fixture.git);
	expect(sessionModes().arenaHosts!.get(manager.getSessionId())).not.toBe(before);
	await next.h.command(`resume ${run.runId}`);
	const { args } = run.state().launches.get(1)!.launched;
	await next.h.call("herder_workflow", { mode: "run", scriptPath: join(run.paths.scripts, "1.js"), args, resume: 1 });
	const id = await next.ballot();
	expect(id).not.toBe(lost);
	expect(runner.calls).toHaveLength(4);
	await next.verdict(id, { verdict: "tie", reason: "Equal" });
	await next.verdict(id, { adopted: "A", repaired: false });
	const step = (await next.completed(2)).details.value;
	expect(step).toMatchObject({ status: "ok", key: "result-0", text: expect.stringMatching(/^Variant/) });
	expect(fixture.git("rev-parse", `${step.commit}^`)).toBe(base);
}, 60_000);

it("runs a direct step as before when it only reads", async () => {
	const { h, runner, history } = await setup();
	runner.add({ match: "inspect", text: "inspected" });
	expect((await h.call("herder_step", { prompt: "inspect", role: "explorer" })).details).toMatchObject({ status: "ok", text: "inspected" });
	expect((await h.call("herder_step", { prompt: "inspect it", write: false })).details).toMatchObject({ status: "ok" });
	expect(history().matches.size).toBe(0);
}, 60_000);
