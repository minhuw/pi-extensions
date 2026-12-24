// The step executor's side of a blind match, against a fake host that follows the contract in session-modes.ts.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ArenaCandidate, ArenaHost, ArenaMatch, ArenaOutcome } from "../../../session-modes.ts";
import { stepRef, worktreePath } from "../../src/run/paths.ts";
import type { StepActivity } from "../../src/steps/executor.ts";
import { launchScript } from "../../src/steps/launch.ts";
import type { AgentRunRequest, FaultPoint, JournalEvent, StepCompletedEvent, StepStartedEvent } from "../../src/types.ts";
import { deferred, until, withRun, type Harness } from "./harness.ts";

const WORKERS = [{ provider: "p", modelId: "alpha" }, { provider: "p", modelId: "beta" }] as const;
const PROMPT = "build it";
const OPTS = { id: "impl", task: "T1", label: "marker" };
const KEYS = ["impl-0-arena-0", "impl-0-arena-1"];
const decided = (more: Partial<ArenaOutcome> = {}): ArenaOutcome => ({ kind: "decided", verdict: "A", reason: "Judged.", ...more } as ArenaOutcome);

/** Runs both sides and answers with `decide`, or with the first failure, as Delegation does. */
function arena(decide: () => ArenaOutcome | Promise<ArenaOutcome> = () => decided({ adopted: 0 })) {
	const matches: ArenaMatch[] = [];
	const sides: ArenaCandidate[][] = [];
	const host: ArenaHost = async (match) => {
		matches.push(match);
		const pair = await Promise.all(WORKERS.map((worker, index) => match.run(index as 0 | 1, worker, "high", match.signal)));
		sides.push(pair);
		const failure = pair.find((side) => side.failure)?.failure;
		return failure ? { kind: "failed", failure } : decide();
	};
	return { host: () => host, matches, sides };
}

/** Each worker writes its own file, so a tree shows whose work it holds. */
function workers(h: Harness, more: { alpha?: object; beta?: object } = {}): AgentRunRequest[] {
	const requests: AgentRunRequest[] = [];
	for (const name of ["alpha", "beta"] as const) {
		h.runner.add({
			match: (request) => request.worker?.modelId === name, files: { [`${name}.txt`]: "x\n" }, text: `${name} report`, usage: { input: 2, output: 3 },
			edit: (_cwd, request) => { requests.push(request); }, session: { id: `session-${name}` }, ...more[name],
		});
	}
	return requests;
}
const files = (h: Harness, commit: string) => h.fixture.git("ls-tree", "--name-only", commit).split("\n");
const of = <T extends JournalEvent>(h: Harness, t: T["t"], key: string) => h.events().filter((event): event is T => event.t === t && "key" in event && event.key === key);
/** A commit of the main session's own on top of `parent`, as it would make one in a workspace. */
function ownCommit(h: Harness, parent: string): string {
	const path = worktreePath(h.vcs.commonDir(), h.store.runId, "own");
	h.vcs.addWorktree(path, parent);
	writeFileSync(join(path, "own.txt"), "own\n");
	const commit = h.vcs.snapshot(path, "my own version")!;
	h.vcs.removeWorktree(path);
	return commit;
}

describe("a Foreman Arena step", () => {
	it("runs both workers in isolation, publishes only the adopted result, and replays it without Arena", () => withRun(async (h) => {
		const requests = workers(h);
		const { host, matches, sides } = arena(() => decided({ adopted: 1 }));
		const activities: StepActivity[] = [];
		const stats = { reused: 0, changed: 0, new: 0 };
		const result = await h.executor({ arena: host, onActivity: (activity) => activities.push(activity) }).run(PROMPT, OPTS, { stats });

		expect(result).toMatchObject({ status: "ok", key: "impl-0", text: "beta report", reused: false });
		expect(files(h, result.commit!)).toEqual(["README.md", "beta.txt"]);
		expect(h.vcs.readRef(stepRef(h.store.runId, "impl-0"))).toBe(result.commit);
		expect(h.vcs.trailers(result.commit!)).toMatchObject({ "herder-step": "impl-0" });
		expect(matches[0]).toMatchObject({ baseSha: h.head, description: "T1 · marker", identities: [h.store.runId, "impl-0", ...KEYS] });
		expect(sides[0]).toMatchObject([{ output: "alpha report", sessionId: "session-alpha", tokens: 5 }, { output: "beta report", commit: result.commit }]);

		expect(new Set(requests.map((request) => request.cwd)).size).toBe(2);
		expect(requests[0]!.prompt).toBe(requests[1]!.prompt);
		expect(requests.map(({ worker, effort, step }) => ({ worker, effort, step }))).toEqual(KEYS.map((key, i) => (
			{ worker: WORKERS[i], effort: "high", step: { key, id: "impl", task: "T1", attempt: 1, launch: undefined, arena: true } })));
		expect(JSON.stringify(activities)).not.toMatch(/alpha|beta/);
		expect(activities.filter((activity) => activity.state === "settled").map((activity) => activity.key).sort()).toEqual(["impl-0", ...KEYS]);

		expect(stats).toEqual({ reused: 0, changed: 0, new: 1 });
		const state = h.store.state();
		expect(state.liveAgentStarts).toBe(2);
		expect(state.tasks.get("T1")).toMatchObject({ status: "ready", steps: ["impl-0"] });
		expect(of<StepStartedEvent>(h, "step.started", "impl-0")).toMatchObject([{ attempt: 0, task: "T1" }]);
		expect(of<StepCompletedEvent>(h, "step.completed", "impl-0")).toMatchObject([{ sessionId: "session-beta", ref: stepRef(h.store.runId, "impl-0") }]);

		const replay = arena();
		for (const host of [undefined, replay.host]) {
			expect(await h.executor({ store: h.reopen(), arena: host }).run(PROMPT, OPTS)).toEqual({ ...result, reused: true });
		}
		expect(replay.matches).toEqual([]);
		expect(h.runner.calls).toHaveLength(2);
		h.assertClean();
	}));

	it("holds no match for a read-only step", () => withRun(async (h) => {
		h.runner.add({ match: "look", text: "fine" });
		const { host, matches } = arena();
		expect(await h.executor({ arena: host }).run("look", { role: "explorer" })).toMatchObject({ status: "ok" });
		expect(matches).toEqual([]);
	}));

	it("republishes the main session's modified commit on the base and reruns the gates on it", () => withRun(async (h) => {
		workers(h, { alpha: { files: { "feature.txt": "f\n" } }, beta: { files: { "feature.txt": "f\n" } } });
		let own = "";
		const { host, sides } = arena(() => { own = ownCommit(h, sides[0]![1]!.commit!); return decided({ adopted: 1, commit: own }); });
		const result = await h.executor({ arena: host }).run(PROMPT, { ...OPTS, gate: "has-feature" });
		expect(result).toMatchObject({ status: "ok", reused: false, checks: [{ id: "has-feature", passed: true, commit: result.commit }] });
		expect(result.text).toBe("The main session modified the result of impl-0-arena-1 after the blind review.");
		expect(h.vcs.treeOf(result.commit!)).toBe(h.vcs.treeOf(own));
		expect(h.vcs.parentsOf(result.commit!)).toEqual([h.head]);
		expect(h.vcs.trailers(result.commit!)).toMatchObject({ "herder-step": "impl-0" });
		expect(await h.executor({ store: h.reopen() }).run(PROMPT, { ...OPTS, gate: "has-feature" })).toEqual({ ...result, reused: true });
		h.assertClean();
	}));

	it("publishes a rewrite that breaks a gate as gate_failed, credited to no worker", () => withRun(async (h) => {
		workers(h, { alpha: { files: { "feature.txt": "f\n" } }, beta: { files: { "feature.txt": "f\n" } } });
		const { host } = arena(() => decided({ commit: ownCommit(h, h.head) }));
		const result = await h.executor({ arena: host }).run(PROMPT, { ...OPTS, gate: "has-feature" });
		expect(result).toMatchObject({ status: "gate_failed", text: "The main session supplied its own version after the blind review.", checks: [{ passed: false }] });
		expect(files(h, result.commit!)).toEqual(["README.md", "own.txt"]);
		expect(of<StepCompletedEvent>(h, "step.completed", "impl-0")).toMatchObject([{ status: "gate_failed" }]);
		expect(of<StepCompletedEvent>(h, "step.completed", "impl-0")[0]).not.toHaveProperty("sessionId");
		h.assertClean();
	}));

	it("fails when the main session uses neither, and runs both workers again for the next match", () => withRun(async (h) => {
		workers(h);
		const { host } = arena(() => decided());
		const result = await h.executor({ arena: host }).run(PROMPT, OPTS);
		expect(result).toMatchObject({ status: "failed", error: { class: "fatal", message: `The main session used neither ${KEYS.join(" nor ")} (verdict A): Judged.` } });
		expect(h.vcs.readRef(stepRef(h.store.runId, "impl-0"))).toBeNull();
		expect(h.store.state().tasks.get("T1")).toMatchObject({ status: "failed" });
		const next = await h.executor({ store: h.reopen(), arena: arena().host }).run(PROMPT, OPTS);
		expect(next).toMatchObject({ status: "ok", text: "alpha report" });
		expect(h.runner.calls).toHaveLength(4);
		h.assertClean();
	}));

	it("sends a gate_failed candidate to the ballot with its gate results and keeps the status when adopted", () => withRun(async (h) => {
		workers(h);
		const { host, sides } = arena();
		const result = await h.executor({ arena: host }).run(PROMPT, { ...OPTS, gate: "always-fails" });
		expect(sides[0]![0]!.output).toBe("Gate always-fails failed\nalpha report");
		expect(result).toMatchObject({ status: "gate_failed", text: "alpha report", checks: [{ id: "always-fails", passed: false }] });
	}));

	it("continues with the only usable candidate and a warning, without ending the launch over one usage limit", () => withRun(async (h) => {
		workers(h, { alpha: { fail: "usage_limit", message: "limit reached" } });
		const deps = h.launchDeps({ arena: arena().host });
		const source = `const out = []; for (const id of ["a", "b"]) out.push((await agent("build " + id, { id })).text); return out;`;
		const outcome = await launchScript(deps, { source }).done;
		expect(outcome).toMatchObject({ status: "completed", new: 2, value: ["beta report", "beta report"] });
		expect(outcome.warnings).toEqual(["a-0", "b-0"].map((key) => ({ key, warning: `Foreman Arena held no vote: ${key}-arena-0 failed: limit reached` })));
	}));

	it("returns the failure when both fail, and a shared usage limit stops the launch's later agents", () => withRun(async (h) => {
		workers(h, { alpha: { fail: "usage_limit", message: "limit" }, beta: { fail: "usage_limit", message: "limit" } });
		const source = `const a = await agent("one", { id: "a" }); const b = await agent("two", { id: "b" }); return [a.error, b.error.class];`;
		const outcome = await launchScript(h.launchDeps({ arena: arena().host }), { source }).done;
		expect(outcome.value).toEqual([{ class: "usage_limit", message: "a-0-arena-0 failed: limit; a-0-arena-1 failed: limit" }, "usage_limit"]);
		expect(h.runner.calls).toHaveLength(2);
	}));

	it("runs the ordinary step with a warning when no match is possible, and keeps the warning on replay", () => withRun(async (h) => {
		h.runner.add({ match: PROMPT, files: { "a.txt": "a\n" }, text: "single" });
		const host: ArenaHost = async () => ({ kind: "unavailable", reason: "only one approved worker is eligible" });
		const result = await h.executor({ arena: () => host }).run(PROMPT, OPTS);
		expect(result).toMatchObject({ status: "ok", text: "single", warning: "Foreman Arena held no match: only one approved worker is eligible." });
		expect(h.store.state().liveAgentStarts).toBe(1);
		expect(await h.executor({ store: h.reopen() }).run(PROMPT, OPTS)).toEqual({ ...result, reused: true });
	}));

	it("fails with the reason when the match cannot start", () => withRun(async (h) => {
		const host: ArenaHost = async () => ({ kind: "failed", failure: "timeout" });
		const result = await h.executor({ arena: () => host }).run(PROMPT, OPTS);
		expect(result).toMatchObject({ status: "failed", error: { message: "Foreman Arena could not start the match (timeout)." } });
		expect(h.store.state()).toMatchObject({ liveAgentStarts: 0 });
	}));

	it.each(["during the run", "before the decision"])("stops %s without publishing, once both agents are down", (when) => withRun(async (h) => {
		workers(h, when === "during the run" ? { alpha: { hang: true }, beta: { hang: true } } : {});
		const controller = new AbortController();
		const { host, sides } = arena(() => new Promise((resolve) => {
			controller.signal.addEventListener("abort", () => resolve({ kind: "failed", failure: "cancelled" }));
		}));
		const pending = h.executor({ arena: host, signal: controller.signal }).run(PROMPT, OPTS);
		await until(() => when === "during the run" ? h.runner.calls.length === 2 : sides.length === 1);
		controller.abort("stop it");
		expect(await pending).toMatchObject({ status: "stopped" });
		expect(h.store.state().steps.get("impl-0")).toMatchObject({ status: "stopped" });
		expect(h.vcs.readRef(stepRef(h.store.runId, "impl-0"))).toBeNull();
		h.assertClean();
	}));

	it("waits for its agents when the host cancels the match, then fails with the reason", () => withRun(async (h) => {
		const release = deferred();
		workers(h, { alpha: { waitFor: release.promise }, beta: { waitFor: release.promise } });
		const host: ArenaHost = async (match) => {
			for (const index of [0, 1] as const) void match.run(index, WORKERS[index], undefined, match.signal);
			return { kind: "failed", failure: "cancelled" };
		};
		const settled = vi.fn();
		const pending = h.executor({ arena: () => host }).run(PROMPT, OPTS);
		void pending.then(settled);
		await until(() => h.runner.calls.length === 2);
		await new Promise((done) => setTimeout(done, 30));
		expect(settled).not.toHaveBeenCalled();
		release.resolve();
		expect(await pending).toMatchObject({ status: "failed", error: { message: expect.stringMatching(/match was cancelled.*turned off.*impl-0-arena-0/) } });
		h.assertClean();
	}));

	it.each(["a candidate", "an own version"])("recovers %s published just before a crash, without a new match", (what) => withRun(async (h) => {
		workers(h);
		const { host } = arena(() => decided(what === "a candidate" ? { adopted: 0 } : { commit: ownCommit(h, h.head) }));
		const faults = { hit(point: FaultPoint, key: string) { if (point === "after-ref" && key === "impl-0") throw new Error("crash"); } };
		await expect(h.executor({ arena: host, faults }).run(PROMPT, OPTS)).rejects.toThrow("crash");
		const again = arena();
		const result = await h.executor({ store: h.reopen(), arena: again.host }).run(PROMPT, OPTS);
		expect(result).toMatchObject({ status: "ok", reused: true, text: what === "a candidate" ? "alpha report" : expect.stringMatching(/supplied its own version/) });
		expect(again.matches).toEqual([]);
	}));

	it("never starts more agents than the run may", () => withRun(async (h) => {
		workers(h);
		const { host } = arena();
		expect(await h.executor({ arena: host, maxAgents: 1 }).run(PROMPT, OPTS)).toMatchObject({ status: "ok", text: "alpha report", warning: expect.stringMatching(/impl-0-arena-1 failed: agent cap reached/) });
		await expect(h.executor({ arena: host, maxAgents: 1 }).run("more", { id: "more" })).rejects.toThrow(/agent cap reached/);
		expect(h.runner.calls).toHaveLength(1);
	}));
});
