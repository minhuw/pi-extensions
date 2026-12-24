import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { guardRun, LockLostError } from "../../src/run/guard.ts";
import { acquireLock } from "../../src/run/lock.ts";
import { integrationRef, refPrefix, worktreePath } from "../../src/run/paths.ts";
import { checkout, withGitFixture } from "../support/git-fixture.ts";
import { setupRun, stepCommit } from "../support/helpers.ts";

const READS = [
	"commonDir", "topLevel", "head", "currentBranch", "isClean", "checkoutTree", "worktreeHead", "readRef", "resolve", "treeOf", "parentsOf", "trailers",
	"message", "revList", "diffStat", "changedLines", "ignoredCollisions",
	// These add unreachable objects only.
	"mergeTree", "commitTree",
];

it("refuses every write while another session has the lock, and lets reads and the owner's writes through", () => withGitFixture((fixture) => {
	const setup = setupRun(fixture);
	const { base, runId, store: { paths } } = setup;
	const commit = stepCommit(setup, base, { "a.txt": "a\n" });
	const lock = acquireLock(paths.lock, "session-a");
	const { run, vcs } = guardRun(lock, setup.store, setup.vcs);
	const [slot, other] = ["rw-0", "rw-1"].map((name) => worktreePath(fixture.commonDir, runId, name)) as [string, string];
	vcs.addWorktree(slot, base);
	writeFileSync(join(slot, "b.txt"), "b\n");

	const vcsWrites: Record<string, () => unknown> = {
		addWorktree: () => vcs.addWorktree(other, base),
		snapshot: () => vcs.snapshot(slot, "snapshot\n", base),
		resetWorktree: () => vcs.resetWorktree!(slot, base),
		removeWorktree: () => vcs.removeWorktree(slot),
		updateRef: () => vcs.updateRef(integrationRef(runId), commit),
		fastForward: () => vcs.fastForward(commit),
		applyDiff: () => vcs.applyDiff(commit, base),
		deleteRefs: () => vcs.deleteRefs(refPrefix(runId)),
	};
	const writes = {
		"journal.append": () => run.journal.append({ t: "decision.recorded", question: "q", answer: "a" }),
		"outputs.put": () => run.outputs.put("output"),
		writePlan: () => run.writePlan("plan\n"),
		writeScript: () => run.writeScript("return 1;"),
		renderProgress: () => run.renderProgress([{ id: "T1", text: "task" }]),
		...vcsWrites,
	};
	// A new Vcs method belongs either to the guarded writes or here.
	expect(Object.keys(setup.vcs).filter((name) => !(name in vcsWrites)).sort()).toEqual([...READS].sort());

	const shared = () => ({
		run: [paths.journal, paths.progress, paths.plan].map((path) => readFileSync(path, "utf8")),
		files: [join(paths.scripts, "1.js"), other, join(slot, "b.txt")].map((path) => existsSync(path)),
		slot: setup.vcs.worktreeHead(slot), refs: fixture.git("for-each-ref"), checkout: checkout(fixture),
	});
	const before = shared();
	const mine = readFileSync(paths.lock, "utf8");
	writeFileSync(paths.lock, JSON.stringify({ ...lock.info, sessionId: "session-b" }));
	for (const [name, write] of Object.entries(writes)) expect(write, name).toThrow(LockLostError);
	expect(shared()).toEqual(before);
	expect(run.state().base).toBe(base);
	expect(vcs.readRef(integrationRef(runId))).toBe(base);

	writeFileSync(paths.lock, mine);
	for (const [name, write] of Object.entries(writes)) expect(write, name).not.toThrow();
	expect(run.state().decisions).toHaveLength(1);
	expect(fixture.git("for-each-ref", refPrefix(runId))).toBe("");
}));
