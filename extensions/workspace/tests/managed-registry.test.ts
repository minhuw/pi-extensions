import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { releaseAndCollectWorkspace, runWorkspaceGc, summarizeGc } from "../gc.ts";
import { allowProjectPath, denyProjectPath, ensureWorkspacesClosure, policyFilePath, readProjectPolicy } from "../policy.ts";
import {
	directoryIdentity,
	inspectWorkspaceSafety,
	markSessionWorkspacesClosed,
	registryFilePath,
	syncWorkspaces,
	touchWorkspace,
	type WorkspaceEntry,
} from "../registry.ts";
import { removalWorker } from "../removal.ts";
import { scanTreeSync } from "../removal-worker.mjs";
import { backdate } from "./support/backdate.ts";

// Simulate a mount without needing privileges, and observe whether the first scan descended into it.
let mount: string | undefined;
let enteredMount = false;

let sandbox: string;
let cwd: string;
let agentDir: string;
let root: string;

beforeEach(async () => {
	sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-managed-registry-")));
	cwd = path.join(sandbox, "test project");
	agentDir = path.join(sandbox, "agent");
	root = await ensureWorkspacesClosure(cwd);
	for (const key of Object.keys(process.env)) if (key.startsWith("GIT_")) vi.stubEnv(key, undefined);
	vi.stubEnv("GIT_CONFIG_GLOBAL", os.devNull);
	vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
});

afterEach(() => {
	mount = undefined;
	enteredMount = false;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fs.rmSync(sandbox, { recursive: true, force: true });
});

async function managed(name = "side tree"): Promise<WorkspaceEntry> {
	return (await touchWorkspace(cwd, { name, source: "tool", ttlMs: 0 }, agentDir)).entry;
}

function write(dir: string, name: string, data = "x"): void {
	const file = path.join(dir, name);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, data);
}

function git(dir: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
		cwd: dir, encoding: "utf8", stdio: "pipe",
	}).trim();
}

function seed(dir: string): void {
	git(dir, "init", "-b", "main");
	write(dir, ".gitignore", "node_modules/\n.env\noutputs/\n");
	write(dir, "package-lock.json");
	write(dir, "tracked");
	git(dir, "add", ".gitignore", "package-lock.json", "tracked");
	git(dir, "commit", "-m", "seed");
}

async function expectReview(entry: WorkspaceEntry, reason: RegExp): Promise<void> {
	const report = await inspectWorkspaceSafety(entry);
	expect(report.status).toBe("REVIEW");
	expect(report.reasons.join()).toMatch(reason);
	expect(report.removalBlocked).toBe(true);
	expect(report.plan).toBeUndefined();
}

describe("managed registration", () => {
	it("records a fresh tool directory once and retains it for 24 hours from session close by default", async () => {
		const { entry } = await touchWorkspace(cwd, { name: "new", source: "tool", sessionId: "owner", now: new Date(0) }, agentDir);
		const st = fs.lstatSync(entry.path, { bigint: true });
		expect(entry.managedId).toBe(`${st.dev}:${st.ino}:${st.birthtimeNs}`);
		expect(entry.disposable).toBe(true);
		expect(entry.ttlMs).toBe(24 * 3600_000);
		write(entry.path, "output", "result");
		const touched = await touchWorkspace(cwd, { name: entry.name, source: "guard", now: new Date(100) }, agentDir);
		expect(touched.entry).toMatchObject({ managedId: entry.managedId, disposable: true });
		await markSessionWorkspacesClosed(cwd, "owner", new Date(1000), agentDir);
		const [closed] = await syncWorkspaces(cwd, undefined, agentDir);
		const expires = 1000 + entry.ttlMs;
		expect(await inspectWorkspaceSafety(closed, { now: expires - 1 })).toMatchObject({ status: "ACTIVE", sizeBytes: 0, sizeUnknown: true });
		expect(await inspectWorkspaceSafety(closed, { now: expires })).toMatchObject({ status: "SAFE", sizeBytes: 6 });
	});

	it("honors project and input TTLs including explicit zero and preserves an old TTL on re-touch", async () => {
		fs.writeFileSync(policyFilePath(cwd), JSON.stringify({ defaultTtlMs: 1234 }));
		const create = async (name: string) => (await touchWorkspace(cwd, { name, source: "tool" }, agentDir)).entry;
		expect((await create("project")).ttlMs).toBe(1234);
		expect((await managed("zero")).ttlMs).toBe(0);
		fs.writeFileSync(policyFilePath(cwd), JSON.stringify({ defaultTtlMs: 0 }));
		const outside = path.join(sandbox, "outside");
		await allowProjectPath(cwd, outside);
		expect(await readProjectPolicy(cwd)).toEqual({ allowedPaths: [outside], defaultTtlMs: 0 });
		await denyProjectPath(cwd, outside);
		expect(await readProjectPolicy(cwd)).toEqual({ allowedPaths: [], defaultTtlMs: 0 });
		expect((await create("project-zero")).ttlMs).toBe(0);
		expect((await create("project")).ttlMs).toBe(1234);
	});

	it("never promotes adopted, automatic, discovered, or old registrations on create or sync", async () => {
		for (const name of ["adopted", "discovered"]) fs.mkdirSync(path.join(root, name));
		await touchWorkspace(cwd, { name: "adopted", source: "tool" }, agentDir);
		await touchWorkspace(cwd, { name: "automatic", source: "guard" }, agentDir);
		await touchWorkspace(cwd, { name: "old" }, agentDir);
		const entries = await syncWorkspaces(cwd, undefined, agentDir);
		expect(entries).toHaveLength(4);
		for (const entry of entries) {
			expect(entry.managedId).toBeUndefined();
			expect(entry.disposable).toBeUndefined();
			expect(entry.ttlMs).toBe(0);
			if (entry.name === "old") fs.rmdirSync(entry.path);
			const touched = await managed(entry.name);
			expect(touched.managedId).toBeUndefined();
			expect(touched.disposable).toBeUndefined();
			write(touched.path, "result");
			expect(await inspectWorkspaceSafety(touched)).toMatchObject({ status: "REVIEW", sizeBytes: 1 });
		}
	});

	it("never retrofits a legacy creation identity on touch, release or sweep, even for an empty directory", async () => {
		const original = await managed("legacy");
		delete original.disposable;
		fs.writeFileSync(registryFilePath(cwd), JSON.stringify([original]));
		const touched = await managed(original.name);
		expect(touched.managedId).toBe(original.managedId);
		expect(touched.disposable).toBeUndefined();
		const release = await releaseAndCollectWorkspace({ cwd, agentDir, name: original.name });
		expect(release).toMatchObject({ removed: false, report: { status: "REVIEW", sizeBytes: 0 } });
		expect(release?.report.removalBlocked).toBeUndefined();
		expect((await runWorkspaceGc({ cwd, agentDir })).removed).toEqual([]);
		expect(fs.existsSync(original.path)).toBe(true);
		const confirmed = await runWorkspaceGc({ cwd, agentDir, confirmReview: async () => "remove" });
		expect(confirmed.removed).toMatchObject([{ entry: { name: "legacy" }, status: "REVIEW" }]);
		expect(fs.existsSync(original.path)).toBe(false);
	});

	it.each(["replaced", "missing"])("does not transfer managed status to a %s directory on re-touch", async (change) => {
		const original = await managed();
		fs.renameSync(original.path, path.join(sandbox, "old"));
		if (change === "replaced") fs.mkdirSync(original.path);
		const touched = await managed();
		expect(directoryIdentity(touched.path)).not.toBe(original.managedId);
		const [synced] = await syncWorkspaces(cwd, undefined, agentDir);
		expect(synced.managedId).toBe(original.managedId);
		expect(synced.disposable).toBeUndefined();
		expect(await inspectWorkspaceSafety(synced)).toMatchObject({ status: "REVIEW", removalBlocked: true });
		write(synced.path, "keep");
		await expectReview(synced, /changed/);
	});

	it("keeps managed cleanup when a copy moves the birthtime back", async () => {
		const original = await managed();
		write(original.path, "result");
		backdate(original.path);
		const touched = await managed();
		expect(touched.managedId).toBe(original.managedId);
		expect(await inspectWorkspaceSafety(touched)).toMatchObject({ status: "SAFE", sizeBytes: 1 });
		const gc = await runWorkspaceGc({ cwd, agentDir });
		expect(gc.removed).toMatchObject([{ entry: { name: original.name, disposable: true } }]);
		expect(fs.existsSync(path.join(root, ".recovery"))).toBe(false);
		expect(fs.existsSync(original.path)).toBe(false);
	});

	it("rejects malformed persisted identities, invalid markers and markers without a matching identity", async () => {
		const entry = await managed();
		for (const invalid of [
			...[undefined, null, true, "", "1:2", "1:2:3:4"].map((managedId) => ({ managedId })),
			...[null, false, "true", 1].map((disposable) => ({ disposable })),
			{ directoryId: "1:2:3" },
		]) {
			const raw = JSON.stringify([{ ...entry, ...invalid }]);
			fs.writeFileSync(registryFilePath(cwd), raw);
			await expect(runWorkspaceGc({ cwd, agentDir })).rejects.toThrow(/invalid workspace records/);
			expect(fs.readFileSync(registryFilePath(cwd), "utf8")).toBe(raw);
			expect(fs.existsSync(entry.path)).toBe(true);
		}
	});
});

describe("managed safety", () => {
	it("counts all scratch data without changing the source or creating a backup", async () => {
		const entry = await managed();
		write(entry.path, "node_modules/data", "abc");
		write(entry.path, "output\nname", "é");
		const before = await inspectWorkspaceSafety(entry);
		expect(before).toMatchObject({ status: "SAFE", sizeBytes: 5, plan: { sizeBytes: 5, worktrees: [] } });
		expect(await inspectWorkspaceSafety(entry)).toEqual(before);
		expect(fs.readFileSync(path.join(entry.path, "output\nname"), "utf8")).toBe("é");
		const gc = await runWorkspaceGc({ cwd, agentDir });
		expect(summarizeGc(gc)).toEqual({ counts: { SAFE: 1, REVIEW: 0, ACTIVE: 0, PINNED: 0 }, bytesFreed: 5, reviewBytes: 0 });
		expect(fs.existsSync(entry.path)).toBe(false);
		expect(fs.existsSync(path.join(root, ".recovery"))).toBe(false);
	});

	it("stops the initial scan before entering a mount point", async () => {
		const entry = await managed();
		mount = path.join(entry.path, "mount");
		write(mount, "outside");
		const origRun = removalWorker.run;
		vi.spyOn(removalWorker, "run").mockImplementation(async (task, signal) => {
			if (task.op !== "scan") return origRun(task, signal);
			return scanTreeSync(task.base, task.root, {
				lstatSync: (target) => {
					const stat = fs.lstatSync(target);
					if (target === mount) Object.assign(stat, { dev: -1n });
					return stat;
				},
				readdirSync: (target) => {
					if (target === mount) enteredMount = true;
					return fs.readdirSync(target);
				},
			}) as never;
		});
		const report = await inspectWorkspaceSafety(entry);
		expect(enteredMount).toBe(false);
		expect(report).toMatchObject({ status: "REVIEW", removalBlocked: true });
		expect(report.reasons.join()).toMatch(/mount/);
	});

	it.each(["clone", "worktree"])("allows ignored directories, unusual names and local commits in a %s", async (kind) => {
		const entry = await managed();
		seed(cwd);
		if (kind === "clone") git(cwd, "clone", cwd, entry.path);
		else git(cwd, "worktree", "add", "-b", "side", entry.path);
		write(entry.path, ".env", "local");
		write(entry.path, "outputs/ignored", "saved");
		write(entry.path, " result \n");
		write(entry.path, "node_modules/pkg/data", "discard");
		const report = await inspectWorkspaceSafety(entry);
		expect(report.status).toBe("SAFE");
		expect(report.plan?.worktrees).toHaveLength(kind === "worktree" ? 1 : 0);
		expect(await inspectWorkspaceSafety(entry)).toEqual(report);
		git(entry.path, "commit", "--allow-empty", "-m", "local commit");
		expect((await inspectWorkspaceSafety(entry)).status).toBe("SAFE");
	});

	it("removes a detached clone with unpublished commits and no remote", async () => {
		const entry = await managed();
		seed(cwd);
		git(cwd, "clone", cwd, entry.path);
		git(entry.path, "checkout", "--detach");
		git(entry.path, "commit", "--allow-empty", "-m", "unreferenced");
		git(entry.path, "remote", "remove", "origin");
		expect((await runWorkspaceGc({ cwd, agentDir })).removed).toMatchObject([{ status: "SAFE" }]);
		expect(fs.existsSync(entry.path)).toBe(false);
	});

	it("allows tracked edits, staged renames, untracked files and stashes", async () => {
		const entry = await managed();
		seed(cwd);
		git(cwd, "clone", cwd, entry.path);
		write(entry.path, "untracked");
		write(entry.path, "tracked", "edit");
		git(entry.path, "update-index", "--assume-unchanged", "tracked");
		expect((await inspectWorkspaceSafety(entry)).status).toBe("SAFE");
		git(entry.path, "update-index", "--no-assume-unchanged", "tracked");
		git(entry.path, "stash", "push");
		git(entry.path, "mv", "tracked", "?? new\nname");
		expect((await runWorkspaceGc({ cwd, agentDir })).removed).toMatchObject([{ status: "SAFE" }]);
		expect(fs.existsSync(entry.path)).toBe(false);
	});

	it("allows nested clones and ignored repositories but blocks invalid and redirected Git roots", async () => {
		const entry = await managed();
		write(entry.path, ".git", "invalid");
		await expectReview(entry, /\.git/);
		seed(cwd);
		const nested = await managed("nested");
		git(cwd, "clone", cwd, path.join(nested.path, "repo"));
		expect((await inspectWorkspaceSafety(nested)).status).toBe("SAFE");
		const clone = await managed("clone");
		git(cwd, "clone", cwd, clone.path);
		git(clone.path, "config", "core.worktree", cwd);
		await expectReview(clone, /worktree path/);
		git(clone.path, "config", "--unset", "core.worktree");
		git(clone.path, "init", "node_modules/repo");
		expect((await inspectWorkspaceSafety(clone)).status).toBe("SAFE");
	});
});
