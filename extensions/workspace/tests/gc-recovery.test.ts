import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { releaseAndCollectWorkspace, runWorkspaceGc, summarizeGc } from "../gc.ts";
import { workspacesDir } from "../policy.ts";
import * as recovery from "../recovery.ts";
import { readRegistry, registryLockFilePath, setWorkspacePin, touchWorkspace, withRegistryLock } from "../registry.ts";

let sandbox: string;
let cwd: string;
let agentDir: string;
const name = "experiment";
const { saveRecovery, verifyRecovery } = recovery;

beforeEach(async () => {
	sandbox = await realpath(await mkdtemp(join(tmpdir(), "pi-gc-recovery-")));
	cwd = join(sandbox, "test project");
	agentDir = join(sandbox, "agent");
	for (const key of Object.keys(process.env)) if (key.startsWith("GIT_")) vi.stubEnv(key, undefined);
	vi.stubEnv("HOME", sandbox);
	vi.stubEnv("GIT_CONFIG_GLOBAL", devNull);
	vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
});

afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await rm(sandbox, { recursive: true, force: true });
});

async function managed(project = cwd) {
	const { entry } = await touchWorkspace(project, { name, source: "tool", ttlMs: 0 }, agentDir);
	return entry.path;
}

function backupFile(project: string, id: string) {
	return join(workspacesDir(project), ".recovery", id, "files", "result");
}

it("keeps a managed source and its record when saving fails, without offering a destructive override", async () => {
	const file = join(await managed(), "result");
	await writeFile(file, "local");
	const full = Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
	vi.spyOn(recovery, "saveRecovery").mockRejectedValueOnce(full);
	const confirmReview = vi.fn(async () => "remove" as const);
	const result = await runWorkspaceGc({ cwd, agentDir, confirmReview });
	expect(confirmReview).not.toHaveBeenCalled();
	expect(result.removed).toEqual([]);
	expect(result.kept).toMatchObject([{ status: "REVIEW", removalBlocked: true }]);
	expect(result.kept[0].reasons.join()).toContain("ENOSPC");
	expect(result.kept[0].recoveryId).toBeUndefined();
	expect(summarizeGc(result)).toMatchObject({ bytesFreed: 0, recoveryBytes: 0, reviewBytes: 5 });
	expect(await readFile(file, "utf8")).toBe("local");
	expect(await readRegistry(cwd)).toMatchObject([{ name }]);
	expect(await recovery.listRecoveries(cwd)).toEqual([]);
});

it.each(["pin", "edit", "new file", "replacement", "corrupt backup", "discard"])("keeps the workspace after a post-save %s", async (change) => {
	const dir = await managed();
	const file = join(dir, "result");
	await writeFile(file, "first");
	let published: string | undefined;
	vi.spyOn(recovery, "saveRecovery").mockImplementationOnce(async (source) => {
		expect(existsSync(registryLockFilePath(cwd))).toBe(false);
		const saved = await saveRecovery(source);
		published = saved.id;
		if (change === "pin") await setWorkspacePin(cwd, name, true, agentDir);
		if (change === "edit") await writeFile(file, "other");
		if (change === "new file") await writeFile(join(dir, "extra"), "new");
		if (change === "replacement") {
			await rename(dir, join(sandbox, "original"));
			await mkdir(dir);
			await writeFile(file, "first");
		}
		if (change === "corrupt backup") await writeFile(backupFile(cwd, saved.id), "wrong");
		if (change === "discard") await recovery.discardRecovery(cwd, saved.id, (remove) => withRegistryLock(cwd, remove));
		return saved;
	});
	const outcome = await releaseAndCollectWorkspace({ cwd, name, agentDir });
	expect(published).toBeDefined();
	expect(outcome?.removed).toBe(false);
	if (change === "discard") {
		expect(outcome?.report.recoveryId).toBeUndefined();
		expect(outcome?.report.recoveryBytes).toBeUndefined();
	} else {
		expect(outcome?.report).toMatchObject({ recoveryId: published, recoveryBytes: 5 });
	}
	if (change === "pin") expect(outcome?.report.status).toBe("PINNED");
	else expect(outcome?.report).toMatchObject({ status: "REVIEW", removalBlocked: true });
	if (change === "corrupt backup") expect(outcome?.report.reasons.join()).toMatch(/integrity/i);
	expect(await readFile(file, "utf8")).toBe(change === "edit" ? "other" : "first");
	if (change === "new file") expect(await readFile(join(dir, "extra"), "utf8")).toBe("new");
	expect(await readRegistry(cwd)).toMatchObject([{ name, pinned: change === "pin" }]);
});

it("keeps a file added while the previously inventoried paths are being verified", async () => {
	const dir = await managed();
	await writeFile(join(dir, "result"), "first");
	vi.spyOn(recovery, "verifyRecovery").mockImplementationOnce(async (id, source) => {
		await writeFile(join(dir, "late"), "unsaved");
		await verifyRecovery(id, source);
	});
	const result = await runWorkspaceGc({ cwd, agentDir });
	expect(result.kept).toMatchObject([{ status: "REVIEW", removalBlocked: true, recoveryId: expect.any(String) }]);
	expect(await readFile(join(dir, "late"), "utf8")).toBe("unsaved");
	expect(await readRegistry(cwd)).toMatchObject([{ name }]);
});

it("previews logical savings and verifies each project's own snapshot under its registry lock", async () => {
	const projects = new Map([[cwd, "local"], [join(sandbox, "other project"), ""]]);
	for (const [project, data] of projects) await writeFile(join(await managed(project), "result"), data);
	const save = vi.spyOn(recovery, "saveRecovery");
	const verify = vi.spyOn(recovery, "verifyRecovery").mockImplementation(async (id, source) => {
		expect(existsSync(registryLockFilePath(source.projectCwd))).toBe(true);
		await verifyRecovery(id, source);
	});
	const options = { cwd, agentDir, allProjects: true };
	const preview = await runWorkspaceGc({ ...options, dryRun: true });
	expect(save).not.toHaveBeenCalled();
	expect(verify).not.toHaveBeenCalled();
	expect(summarizeGc(preview)).toEqual({
		counts: { ACTIVE: 0, PINNED: 0, REVIEW: 0, SAFE: 2 }, bytesFreed: 0, recoveryBytes: 5, reviewBytes: 0,
	});
	for (const project of projects.keys()) expect(existsSync(join(workspacesDir(project), ".recovery"))).toBe(false);
	const result = await runWorkspaceGc(options);
	expect(summarizeGc(result)).toEqual(summarizeGc(preview));
	expect(verify).toHaveBeenCalledTimes(2);
	for (const [project, data] of projects) {
		const [{ id }] = await recovery.listRecoveries(project);
		expect(result.removed).toContainEqual(expect.objectContaining({ recoveryId: id }));
		expect(await readFile(backupFile(project, id), "utf8")).toBe(data);
		expect(await readRegistry(project)).toEqual([]);
	}
});

function git(...args: string[]) {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

async function worktree() {
	const dir = await managed();
	git("init", "-b", "main");
	await writeFile(join(cwd, ".gitignore"), "target/\n");
	await writeFile(join(cwd, "Cargo.toml"), "[workspace]\n");
	git("add", ".gitignore", "Cargo.toml");
	git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "seed");
	git("worktree", "add", "--detach", dir, "HEAD");
	return dir;
}

it("removes a worktree containing only ignored build artifacts without saving a snapshot", async () => {
	const dir = await worktree();
	await mkdir(join(dir, "target"));
	await writeFile(join(dir, "target", "build"), "artifact");
	const save = vi.spyOn(recovery, "saveRecovery");
	const result = await runWorkspaceGc({ cwd, agentDir });
	expect(result.removed).toMatchObject([{ inventory: { files: [], artifacts: ["target"], discardBytes: 8 } }]);
	expect(save).not.toHaveBeenCalled();
	expect(summarizeGc(result)).toMatchObject({ bytesFreed: result.removed[0].sizeBytes, recoveryBytes: 0 });
	expect(existsSync(dir)).toBe(false);
	expect(git("worktree", "list", "--porcelain", "-z")).not.toContain(dir);
});

it.each(["pin", "discard"])("separates saved and freed bytes across workspaces after a late %s", async (change) => {
	const dir = await worktree();
	await writeFile(join(dir, "result"), "local");
	const { entry } = await touchWorkspace(cwd, { name: "other", source: "tool", ttlMs: 0 }, agentDir);
	await writeFile(join(entry.path, "result"), "copy");
	const preview = await runWorkspaceGc({ cwd, agentDir, dryRun: true });
	const bytesFreed = preview.removed.find((report) => report.entry.name === name)!.sizeBytes - 5;
	expect(bytesFreed).toBeGreaterThan(0);
	expect(summarizeGc(preview)).toMatchObject({ bytesFreed, recoveryBytes: 9 });

	vi.spyOn(recovery, "saveRecovery").mockImplementation(async (source) => {
		const saved = await saveRecovery(source);
		if (source.workspaceName === entry.name) {
			if (change === "pin") await setWorkspacePin(cwd, entry.name, true, agentDir);
			else await recovery.discardRecovery(cwd, saved.id, (remove) => withRegistryLock(cwd, remove));
		}
		return saved;
	});
	const result = await runWorkspaceGc({ cwd, agentDir });
	expect(result.removed).toMatchObject([{ entry: { name } }]);
	expect(result.kept).toMatchObject([{ entry: { name: entry.name } }]);
	expect(summarizeGc(result)).toMatchObject({ bytesFreed, recoveryBytes: change === "pin" ? 9 : 5 });
});

it("respects a late Git lock with one --force, keeps the snapshot and reuses it on retry", async () => {
	const dir = await worktree();
	await writeFile(join(dir, "result"), "local");

	// Change Git's lock after the last inspection, at the point Git receives the remove command.
	const bin = join(sandbox, "bin");
	await mkdir(bin);
	await writeFile(join(bin, "git"), `#!/bin/sh
PATH="$ORIGINAL_PATH"
if [ "$3 $4" = 'worktree remove' ] && [ ! -f "$HOME/attempt" ]; then
  printf '%s\\n' "$@" > "$HOME/attempt"
  git -C "$2" worktree lock "$TEST_WORKTREE" || exit 1
fi
exec git "$@"
`, { mode: 0o755 });
	vi.stubEnv("ORIGINAL_PATH", process.env.PATH);
	vi.stubEnv("TEST_WORKTREE", dir);
	vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);

	const failed = await runWorkspaceGc({ cwd, agentDir });
	const copies = await recovery.listRecoveries(cwd);
	expect(copies).toHaveLength(1);
	const [{ id }] = copies;
	expect(failed.kept).toMatchObject([{ recoveryId: id, status: "REVIEW", removalBlocked: true }]);
	expect(failed.kept[0].reasons.join()).toMatch(/worktree remove/);
	expect((await readFile(join(sandbox, "attempt"), "utf8")).trim().split("\n")).toEqual([
		"-C", cwd, "worktree", "remove", "--force", dir,
	]);
	expect(await readRegistry(cwd)).toMatchObject([{ name }]);
	expect(await readFile(join(dir, "result"), "utf8")).toBe("local");
	expect(await readFile(backupFile(cwd, id), "utf8")).toBe("local");
	expect(summarizeGc(failed)).toMatchObject({ bytesFreed: 0, recoveryBytes: 5 });

	git("worktree", "unlock", dir);
	const retry = await runWorkspaceGc({ cwd, agentDir });
	expect(retry.removed).toMatchObject([{ recoveryId: id, inventory: { head: git("rev-parse", "HEAD") } }]);
	expect(summarizeGc(retry)).toMatchObject({ bytesFreed: retry.removed[0].sizeBytes - 5, recoveryBytes: 5 });
	expect(await recovery.listRecoveries(cwd)).toEqual(copies);
	expect(existsSync(dir)).toBe(false);
	expect(await readRegistry(cwd)).toEqual([]);
});
