// A session whose run another one took over (its heartbeats stopped, as in a suspended process) changes nothing of that
// run any more, whatever it was doing. Through the real extension and runtime with a fake runner.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { claimDelegationMode } from "../../../session-modes.ts";
import { createRuntimeFactory } from "../../src/adapter/runtime.ts";
import { LOCK_STALE_MS } from "../../src/config.ts";
import { readLock } from "../../src/run/lock.ts";
import { worktreePath } from "../../src/run/paths.ts";
import { acquireWriteWorktree, clearRunWorktreeState } from "../../src/steps/worktrees.ts";
import { approve, launchAndWait, PLAN, rules, startRun } from "../e2e/support.ts";
import { FakeRunner, type FakeRule } from "../support/fake-runner.ts";
import { useGitFixtures } from "../support/git-fixture.ts";
import { builtinRoles, deferred, until } from "../support/helpers.ts";
import { harness } from "./harness.ts";

const MODEL = { provider: "faux", id: "faux-model" };
const LOST = /run lock lost/;
const fixtures = useGitFixtures();

/** Session A with an approved run, and session B to take it over. */
async function heldRun(fakeRules: FakeRule[] = [], stopWaitMs?: number) {
	const fixture = fixtures.create();
	const runner = new FakeRunner(fakeRules);
	let now = Date.parse("2026-10-25T10:00:00Z");
	const open = (sessionId: string) => {
		const h = harness({
			cwd: fixture.dir, sessionId, context: { model: MODEL, modelRegistry: { getAvailable: () => [MODEL] } },
			options: { createRuntime: createRuntimeFactory({ roles: builtinRoles }), runner: () => runner, lock: { now: () => new Date(now) }, stopWaitMs },
		});
		fixtures.cleanup(h.shutdown);
		return h;
	};
	const a = open("session-a");
	const started = await startRun(a, fixture);
	await approve(a, started);
	writeFileSync(started.planPath, PLAN);
	const { run, runId } = started;

	/** B resumes the run and works in `rw-0` and in `slot`; `expectIntact` compares everything the two sessions share. */
	async function takeOver(slot = "rw-0") {
		now += LOCK_STALE_MS + 1_000;
		const b = open("session-b");
		await b.command(`resume ${runId}`);
		expect(b.lastNotice()).toEqual({ text: `Resumed Herder run ${runId}.`, level: "info" });
		const held = b.herder.session(b.ctx).held!;
		// Sessions usually are separate processes: B's pool knows nothing of A's leases and takes the same slot.
		clearRunWorktreeState(fixture.commonDir, runId);
		const lease = () => acquireWriteWorktree(held.vcs, runId, fixture.head());
		const writer = lease();
		expect(writer.slot).toBe(0);
		const files = [writer.path, worktreePath(fixture.commonDir, runId, slot)].map((dir) => {
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "successor.txt"), "uncommitted\n");
			return join(dir, "successor.txt");
		});
		const shared = () => ({
			files: files.map((path) => existsSync(path) && readFileSync(path, "utf8")), quarantined: existsSync(`${writer.path}.quarantined`),
			run: [run.paths.lock, run.paths.journal, run.paths.progress, run.paths.plan].map((path) => readFileSync(path, "utf8")),
			outputs: readdirSync(run.paths.outputs), refs: fixture.git("for-each-ref"), worktrees: fixture.git("worktree", "list"), status: fixture.status(),
		});
		const before = shared();
		return { b, writer, lease, expectIntact: () => expect(shared()).toEqual(before) };
	}
	return { fixture, runner, a, session: a.herder.session(a.ctx), run, takeOver };
}

/** An agent that finishes when told to, even after its signal aborted. */
function heldAgent(rule: Partial<FakeRule> = {}) {
	const finish = deferred();
	fixtures.cleanup(() => finish.resolve());
	return { finish, rule: { match: "Add the feature", files: { "feature.txt": "feature\n" }, edit: () => finish.promise, ...rule } satisfies FakeRule };
}

describe("a run taken over by another session", () => {
	it.each(["release", "shutdown", "delayed shutdown"])("survives the old session's %s, and its new owner still cleans up", async (how) => {
		const { a, session, run, takeOver } = await heldRun([], 5);
		const work = deferred();
		let op: Promise<unknown> | undefined;
		if (how === "delayed shutdown") {
			op = a.herder.op(session, session.held!, undefined, () => work.promise);
			await a.shutdown();
			expect(readLock(run.paths.lock)?.sessionId).toMatch(/^session-a#/);
		}
		const { b, writer, lease, expectIntact } = await takeOver();
		if (how === "release") a.herder.release(session);
		if (how === "shutdown") await a.shutdown();
		work.resolve();
		await op;
		await new Promise((resolve) => setImmediate(resolve));
		expectIntact();
		expect(lease().slot).toBe(1);

		b.herder.release(b.herder.session(b.ctx));
		expect(existsSync(writer.path)).toBe(false);
		expect(readLock(run.paths.lock)).toBeNull();
	});

	it.each([["success", {}], ["transient failure", { fail: "transient" }]] as const)("records nothing of a step's late %s, and does not retry it", async (_ending, rule) => {
		const agent = heldAgent(rule);
		const { runner, a, takeOver } = await heldRun([agent.rule]);
		const step = a.tool("herder_step", { prompt: "Add the feature" });
		await until(() => runner.calls.length === 1);
		const { lease, expectIntact } = await takeOver();
		agent.finish.resolve();
		await expect(step).rejects.toThrow(LOST);
		expectIntact();
		expect(runner.calls).toHaveLength(1);
		// The old lease did not free the new owner's reservation of its slot.
		expect(lease().slot).toBe(1);
	});

	it("does not advance for an integration that was waiting for review", async () => {
		const { a, session, takeOver } = await heldRun(rules());
		const claim = claimDelegationMode("session-a");
		fixtures.cleanup(() => { claim.release(); });
		claim.publish({ workers: [{ provider: MODEL.provider, modelId: MODEL.id }], arena: true });
		const script = 'return await integrate(await agent("Create greeting.txt", { task: "T1" }), { message: "Add greeting" });';
		await a.tool("herder_workflow", { mode: "run", script });
		const held = session.held!;
		await until(() => held.foremanReview !== undefined, "the review");
		const { expectIntact } = await takeOver("integration");
		held.foremanReview!.accept();
		expect(await held.launch!.settled).toMatchObject({ status: "failed", error: expect.stringMatching(LOST) });
		expectIntact();
	});

	it("ends a curating delivery without falling back to the uncurated series", async () => {
		const agent = heldAgent({ match: () => true, role: "curator" });
		const { runner, a, takeOver } = await heldRun([agent.rule, ...rules()]);
		await launchAndWait(a);
		expect((await a.tool("herder_verify", {})).details).toMatchObject({ verdict: "met" });
		const confirmed = a.confirm.mock.calls.length;
		const delivery = a.tool("herder_deliver", { mode: "series", curate: true });
		await until(() => runner.calls.at(-1)?.role === "curator", "the curator");
		const { expectIntact } = await takeOver("curate");
		agent.finish.resolve();
		await expect(delivery).rejects.toThrow(LOST);
		expectIntact();
		expect(a.confirm).toHaveBeenCalledTimes(confirmed);
	});

	it("is not abandoned by an abort that was waiting for its work to stop", async () => {
		const agent = heldAgent();
		const { runner, a, session, takeOver } = await heldRun([agent.rule]);
		const step = expect(a.tool("herder_step", { prompt: "Add the feature" })).rejects.toThrow(LOST);
		await until(() => runner.calls.length === 1);
		const abort = a.command("abort");
		expect(session.held!.controller.signal.aborted).toBe(true);
		const { expectIntact } = await takeOver();
		agent.finish.resolve();
		await Promise.all([step, abort]);
		expect(a.lastNotice()).toMatchObject({ level: "error", text: expect.stringMatching(LOST) });
		expect(session.held).toBeUndefined();
		expectIntact();
	});
});
