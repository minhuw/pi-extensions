import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { releaseAndCollectWorkspace, runWorkspaceGc, summarizeGc } from "../gc.ts";
import { ensureWorkspacesClosure } from "../policy.ts";
import {
	directoryIdentity,
	readRegistry,
	registryFilePath,
	registryLockFilePath,
	setWorkspacePin,
	touchWorkspace,
	WorkspaceOwnershipError,
} from "../registry.ts";
import { removalWorker } from "../removal.ts";

// Interrupt one filesystem read deterministically, including on systems where chmod cannot deny access.
let beforeRead: ((dir: string) => Promise<void>) | undefined;
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		get open() { return fs.promises.open; },
		get readFile() { return fs.promises.readFile; },
	};
});

let sandbox: string;
let cwd: string;
let agentDir: string;
let root: string;

beforeEach(async () => {
	const origRun = removalWorker.run;
	vi.spyOn(removalWorker, "run").mockImplementation(async (task, signal) => {
		if (task.op === "scan") await beforeRead?.(task.base);
		return origRun(task, signal);
	});
	sandbox = fs.realpathSync(await mkdtemp(path.join(os.tmpdir(), "pi-gc-safety-")));
	cwd = path.join(sandbox, "test project");
	agentDir = path.join(sandbox, "agent");
	root = await ensureWorkspacesClosure(cwd);
	vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
	vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
});

afterEach(async () => {
	beforeRead = undefined;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await rm(sandbox, { recursive: true, force: true });
});

function git(...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });
}

function seed(): void {
	if (fs.existsSync(path.join(cwd, ".git"))) return;
	git("init");
	fs.writeFileSync(path.join(cwd, "tracked"), "committed\n");
	git("add", "tracked");
	git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "seed");
}

function worktree(name: string): string {
	seed();
	const dir = path.join(root, name);
	git("worktree", "add", "--detach", dir, "HEAD");
	return dir;
}

async function disposable(name: string) {
	return (await touchWorkspace(cwd, { name, source: "tool", ttlMs: 0 }, agentDir)).entry;
}

async function disposableWorktree(name: string) {
	await disposable(name);
	return worktree(name);
}

function stash(dir: string, message: string): void {
	fs.writeFileSync(path.join(dir, "tracked"), `${message}\n`);
	git("-C", dir, "-c", "user.name=Test", "-c", "user.email=test@example.com", "stash", "push", "-m", message);
}

/** Fail just the requested git subcommand. All other calls run real Git on the fixture. */
function failGit(command: string): void {
	const bin = path.join(sandbox, "bin");
	const binary = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	fs.mkdirSync(bin);
	fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh
if [ "$1" = "-C" ]; then
  case "$3 $4" in
    "${command}"*) echo 'fixture failure' >&2; exit 71 ;;
  esac
fi
exec "${binary}" "$@"
`, { mode: 0o755 });
	vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
}

const confirmRemove = async () => "remove" as const;

describe("Git worktree removal", () => {
	it("matches the actual NUL-delimited worktree path and never offers a locked tree for removal", async () => {
		const locked = await disposableWorktree("side tree");
		const clean = await disposableWorktree("side tree copy");
		git("worktree", "lock", "--reason", "hold\nfor review", locked);
		const confirmReview = vi.fn(confirmRemove);
		for (const options of [{ dryRun: true }, { confirmReview }, {}]) {
			const result = await runWorkspaceGc({ cwd, agentDir, ...options });
			expect(result.kept).toMatchObject([{ entry: { path: locked }, status: "REVIEW", removalBlocked: true }]);
			expect(result.kept[0]!.reasons.join()).toMatch(/locked/i);
		}
		expect(confirmReview).not.toHaveBeenCalled();
		expect(fs.existsSync(clean)).toBe(false);
		expect(await releaseAndCollectWorkspace({ cwd, agentDir, name: "side tree" })).toMatchObject({
			removed: false, report: { status: "REVIEW", removalBlocked: true },
		});
		expect(await readFile(path.join(locked, "tracked"), "utf8")).toBe("committed\n");
		git("worktree", "unlock", locked);
		expect((await releaseAndCollectWorkspace({ cwd, agentDir, name: "side tree" }))?.removed).toBe(true);
	});

	it("rechecks Git locks after review and still honors an unchanged ordinary review", async () => {
		const dir = worktree("wt");
		await writeFile(path.join(dir, "draft"), "draft");
		const result = await runWorkspaceGc({ cwd, agentDir, confirmReview: async () => {
			git("worktree", "lock", dir);
			return "remove";
		} });
		expect(result.kept[0]?.reasons.join()).toMatch(/locked/i);
		expect(fs.existsSync(path.join(dir, "draft"))).toBe(true);
		git("worktree", "unlock", dir);
		const retry = await runWorkspaceGc({ cwd, agentDir, confirmReview: confirmRemove });
		expect(retry.removed).toMatchObject([{ entry: { name: "wt" } }]);
		expect(git("worktree", "list", "--porcelain", "-z")).not.toContain(dir);
	});

	it("blocks deletion if Git no longer lists the directory under its actual path", async () => {
		const old = worktree("previous");
		const moved = path.join(root, "moved");
		await rename(old, moved);
		const confirmReview = vi.fn(confirmRemove);
		const result = await runWorkspaceGc({ cwd, agentDir, confirmReview });
		expect(result.kept).toMatchObject([{ status: "REVIEW", removalBlocked: true }]);
		expect(result.kept[0]?.reasons.join()).toMatch(/worktree path/i);
		expect(confirmReview).not.toHaveBeenCalled();
		expect(fs.existsSync(path.join(moved, "tracked"))).toBe(true);
	});

	it("does not prune unrelated stale worktrees after a successful removal", async () => {
		const dir = await disposableWorktree("collect");
		const stale = worktree("stale");
		await rm(stale, { recursive: true });
		await runWorkspaceGc({ cwd, agentDir });
		expect(fs.existsSync(dir)).toBe(false);
		expect(git("worktree", "list", "--porcelain", "-z")).toContain(stale);
	});

	it("retains data and the record on remove failure, reports no freed bytes and continues collecting", async () => {
		const dir = await disposableWorktree("failed");
		await disposable("ok");
		failGit("worktree remove");
		const result = await runWorkspaceGc({ cwd, agentDir });
		expect(result.removed.map((r) => r.entry.name)).toEqual(["ok"]);
		expect(summarizeGc(result).bytesFreed).toBe(0);
		expect(result.kept[0]?.reasons.join()).toMatch(/worktree remove/i);
		const outcome = await releaseAndCollectWorkspace({ cwd, agentDir, name: "failed" });
		expect(outcome?.removed).toBe(false);
		expect(outcome?.report.reasons.join()).toMatch(/worktree remove/i);
		expect(await readRegistry(cwd)).toMatchObject([{ name: "failed" }]);
		expect(fs.existsSync(path.join(dir, "tracked"))).toBe(true);
		expect(git("worktree", "list", "--porcelain", "-z")).toContain(dir);
	});

	it("collects a clean worktree despite stashes and leaves them in the repository", async () => {
		const dir = await disposableWorktree("wt");
		stash(cwd, "from main");
		stash(dir, "from worktree");
		const preview = await runWorkspaceGc({ cwd, agentDir, dryRun: true });
		expect(preview.removed).toMatchObject([{ entry: { path: dir }, status: "SAFE", plan: { worktrees: [{ root: dir }] } }]);
		const result = await runWorkspaceGc({ cwd, agentDir });
		expect(result.removed).toMatchObject([{ entry: { path: dir }, status: "SAFE" }]);
		expect(fs.existsSync(dir)).toBe(false);
		expect(git("stash", "list")).toMatch(/from worktree\n.*from main\n$/);
	});

	it("does not count a stash made in the main checkout during review as a worktree change", async () => {
		const dir = worktree("wt");
		await writeFile(path.join(dir, "draft"), "draft");
		const result = await runWorkspaceGc({ cwd, agentDir, confirmReview: async () => {
			stash(cwd, "from main");
			return "remove";
		} });
		expect(result.removed).toMatchObject([{ entry: { path: dir }, status: "REVIEW" }]);
		expect(fs.existsSync(dir)).toBe(false);
		expect(git("stash", "list")).toContain("from main");
	});

	it("blocks manual deletion if git worktree list fails", async () => {
		const dir = worktree("wt");
		failGit("worktree list");
		const confirmReview = vi.fn(confirmRemove);
		const result = await runWorkspaceGc({ cwd, agentDir, confirmReview });
		expect(result.kept).toMatchObject([{ status: "REVIEW", removalBlocked: true }]);
		expect(result.kept[0]?.reasons.join()).toContain("git worktree list");
		expect(confirmReview).not.toHaveBeenCalled();
		expect(fs.existsSync(dir)).toBe(true);
	});
});

describe("GC revalidation", () => {
	it("does not scan retained workspaces, even if a safety check would fail", async () => {
		for (const input of [
			{ name: "pinned", pinned: true }, { name: "session", sessionId: "open" },
			{ name: "pid", pid: process.ppid }, { name: "ttl", ttlMs: 60_000 },
		]) {
			const { entry } = await touchWorkspace(cwd, { source: "tool", ttlMs: 0, ...input }, agentDir);
			await writeFile(path.join(entry.path, ".git"), "broken");
		}
		const scans: string[] = [];
		beforeRead = async (dir) => { if (dir !== root) scans.push(dir); };
		const confirmReview = vi.fn(confirmRemove);
		const gc = await runWorkspaceGc({ cwd, agentDir, activeSessionIds: new Set(["open"]), confirmReview });
		expect(gc.kept.map((report) => report.status)).toEqual(["PINNED", "ACTIVE", "ACTIVE", "ACTIVE"]);
		expect(gc.kept.every((r) => r.sizeUnknown && !r.plan && r.sizeBytes === 0)).toBe(true);
		expect(scans).toEqual([]);
		expect(confirmReview).not.toHaveBeenCalled();
	});

	it.each(["scratch", "worktree"])("reviews a %s by plan without reading or hashing ordinary files", async (kind) => {
		const dir = kind === "worktree" ? worktree("draft") : (await touchWorkspace(cwd, { name: "draft" }, agentDir)).entry.path;
		const file = path.join(dir, "draft");
		await writeFile(file, "old");
		// The spies see this thread only. Without read permission, a read in the worker fails too and blocks the removal (except as root).
		await chmod(file, 0o200);
		const open = vi.spyOn(fs.promises, "open");
		const read = vi.spyOn(fs.promises, "readFile");
		const scans: boolean[] = [];
		beforeRead = async (target) => {
			if (target === dir) scans.push(fs.existsSync(registryLockFilePath(cwd)));
		};
		const result = await runWorkspaceGc({ cwd, agentDir, confirmReview: async () => {
			// The removal plan and logical byte count do not depend on the bytes of this file.
			await writeFile(file, "new");
			return "remove";
		} });
		expect(scans).toEqual([false, true]);
		expect(open.mock.calls.some(([target]) => target === file)).toBe(false);
		expect(read.mock.calls.some(([target]) => target === file)).toBe(false);
		expect(result.removed).toMatchObject([{ entry: { name: "draft" }, status: "REVIEW" }]);
		expect(fs.existsSync(dir)).toBe(false);
	});

	it("never opens a link or FIFO during review or removal", async () => {
		const { entry } = await touchWorkspace(cwd, { name: "links" }, agentDir);
		const fifo = path.join(entry.path, "pipe");
		execFileSync("mkfifo", [fifo]);
		const link = path.join(entry.path, "link");
		const outside = path.join(sandbox, "outside");
		await writeFile(outside, "keep");
		await symlink(outside, link);
		// The spy sees this thread only. In the worker, opening the FIFO never returns, and reading through the link fails (except as root).
		await chmod(outside, 0o200);
		const open = vi.spyOn(fs.promises, "open");
		const confirmReview = vi.fn(confirmRemove);
		const result = await runWorkspaceGc({ cwd, agentDir, confirmReview });
		expect(open.mock.calls.some(([file]) => file === fifo || file === link || file === outside)).toBe(false);
		expect(confirmReview).toHaveBeenCalledTimes(1);
		expect(result.removed).toMatchObject([{ entry: { name: "links" } }]);
		await chmod(outside, 0o600);
		expect(await readFile(outside, "utf8")).toBe("keep");
	});

	it("refuses a changed plan during the locked scan, even without a review prompt", async () => {
		const entry = await disposable("draft");
		const late = path.join(entry.path, "late");
		beforeRead = async (dir) => {
			if (dir === entry.path && fs.existsSync(registryLockFilePath(cwd))) await writeFile(late, "keep");
		};
		const result = await runWorkspaceGc({ cwd, agentDir });
		expect(result.kept).toMatchObject([{ removalBlocked: true }]);
		expect(result.kept[0].reasons.join()).toMatch(/plan changed/);
		expect(await readFile(late, "utf8")).toBe("keep");
	});

	it.each(["pin", "owner", "pid", "TTL", "size", "replacement", "missing record"])("skips a changed %s after confirmation", async (change) => {
		const name = "draft";
		const { entry } = await touchWorkspace(cwd, { name }, agentDir);
		const file = path.join(entry.path, "draft");
		await writeFile(file, "old");
		const result = await runWorkspaceGc({ cwd, agentDir, activeSessionIds: new Set(["next"]), confirmReview: async () => {
			expect(fs.existsSync(registryLockFilePath(cwd))).toBe(false);
			if (change === "pin") await setWorkspacePin(cwd, name, true, agentDir);
			if (change === "owner") await touchWorkspace(cwd, { name, sessionId: "next" }, agentDir);
			if (change === "pid") await touchWorkspace(cwd, { name, pid: process.ppid }, agentDir);
			if (change === "TTL") await touchWorkspace(cwd, { name, ttlMs: 60_000 }, agentDir);
			if (change === "size") await writeFile(file, "longer");
			if (change === "replacement") {
				await rename(entry.path, path.join(sandbox, "old"));
				await mkdir(entry.path);
				await writeFile(file, "new");
			}
			if (change === "missing record") await rm(registryFilePath(cwd));
			return "remove";
		} });
		expect(result.removed).toEqual([]);
		expect(result.kept).toHaveLength(1);
		expect(fs.existsSync(file)).toBe(true);
		expect(await readRegistry(cwd)).toHaveLength(change === "missing record" ? 0 : 1);
	});

	it.each(["gc", "release"])("keeps a freshly acquired record during %s even with zero TTL", async (mode) => {
		const { entry } = await touchWorkspace(cwd, { name: "empty", sessionId: "old", source: "tool", ttlMs: 0 }, agentDir);
		beforeRead = async (dir) => {
			if (dir !== entry.path) return;
			beforeRead = undefined;
			await touchWorkspace(cwd, { name: "empty", sessionId: "next", ttlMs: 0 }, agentDir);
		};
		if (mode === "release") {
			expect((await releaseAndCollectWorkspace({ cwd, agentDir, name: "empty", sessionId: "old" }))?.removed).toBe(false);
		} else {
			expect((await runWorkspaceGc({ cwd, agentDir })).removed).toEqual([]);
		}
		expect(await readRegistry(cwd)).toMatchObject([{ sessionId: "next" }]);
		expect(fs.existsSync(entry.path)).toBe(true);
	});

	it.each(["gc", "release"])("refuses a symlink replacement during non-interactive %s", async (mode) => {
		const entry = await disposable("empty");
		const target = path.join(sandbox, "outside");
		await mkdir(target);
		beforeRead = async (dir) => {
			if (dir !== entry.path) return;
			beforeRead = undefined;
			await rename(dir, path.join(sandbox, "original"));
			await symlink(target, dir);
		};
		if (mode === "release") {
			expect(await releaseAndCollectWorkspace({ cwd, agentDir, name: "empty" })).toMatchObject({
				removed: false, report: { status: "REVIEW", removalBlocked: true },
			});
		} else {
			expect((await runWorkspaceGc({ cwd, agentDir })).kept).toMatchObject([{ status: "REVIEW", removalBlocked: true }]);
		}
		expect(fs.lstatSync(entry.path).isSymbolicLink()).toBe(true);
		expect(fs.existsSync(target)).toBe(true);
	});

	it("checks the latest registration after the final filesystem scan under the lock", async () => {
		const entry = await disposable("empty");
		let scans = 0;
		beforeRead = async (dir) => {
			if (dir !== entry.path || ++scans !== 2) return;
			expect(fs.existsSync(registryLockFilePath(cwd))).toBe(true);
			// An external writer does not participate in the extension's lock.
			await writeFile(registryFilePath(cwd), JSON.stringify([{ ...entry, pinned: true }]));
		};
		const result = await runWorkspaceGc({ cwd, agentDir });
		expect(result.kept).toMatchObject([{ status: "PINNED" }]);
		expect(fs.existsSync(entry.path)).toBe(true);
		expect(await readRegistry(cwd)).toMatchObject([{ pinned: true }]);
	});

	it("detects an alias with a live process hold introduced during the final scan", async () => {
		const entry = await disposable("unheld");
		beforeRead = async (dir) => {
			if (dir !== entry.path || !fs.existsSync(registryLockFilePath(cwd))) return;
			const alias = { ...entry, name: "held", path: path.join(root, "held"), directoryId: directoryIdentity(dir),
				holds: [{ id: "launch", hostPid: process.pid }] };
			await writeFile(registryFilePath(cwd), JSON.stringify([entry, alias]));
		};
		const result = await runWorkspaceGc({ cwd, agentDir });
		expect(result.kept).toMatchObject([{ status: "REVIEW", removalBlocked: true }]);
		expect(result.kept[0].reasons.join()).toMatch(/another name/);
		expect(fs.existsSync(entry.path)).toBe(true);
		expect(await readRegistry(cwd)).toHaveLength(2);
	});

	it("does not pin a replacement directory after confirmation", async () => {
		const { entry } = await touchWorkspace(cwd, { name: "draft" }, agentDir);
		const result = await runWorkspaceGc({ cwd, agentDir, confirmReview: async () => {
			await rename(entry.path, path.join(sandbox, "moved"));
			await mkdir(entry.path);
			return "pin";
		} });
		expect(result.pinned).toEqual([]);
		expect(result.kept).toMatchObject([{ status: "REVIEW", removalBlocked: true }]);
		expect(await readRegistry(cwd)).toEqual([entry]);
	});

	it("never drops a new same-name registration while processing later entries", async () => {
		await disposable("first");
		const { entry } = await touchWorkspace(cwd, { name: "later" }, agentDir);
		await writeFile(path.join(entry.path, "draft"), "keep");
		await runWorkspaceGc({ cwd, agentDir, confirmReview: async () => {
			await touchWorkspace(cwd, { name: "first", sessionId: "new" }, agentDir);
			return "skip";
		} });
		expect(await readRegistry(cwd)).toContainEqual(expect.objectContaining({ name: "first", sessionId: "new" }));
	});

	it("does not allow anonymous release to bypass a live PID, active session or pin", async () => {
		await touchWorkspace(cwd, { name: "pid", pid: process.ppid }, agentDir);
		await touchWorkspace(cwd, { name: "session", sessionId: "live" }, agentDir);
		await touchWorkspace(cwd, { name: "pin", pinned: true }, agentDir);
		for (const name of ["pid", "session"]) {
			await expect(releaseAndCollectWorkspace({ cwd, agentDir, name, activeSessionIds: new Set(["live"]) })).rejects.toThrow(WorkspaceOwnershipError);
		}
		expect(await releaseAndCollectWorkspace({ cwd, agentDir, name: "pin" })).toMatchObject({ removed: false, report: { status: "PINNED" } });
		expect(await readRegistry(cwd)).toHaveLength(3);
	});

	it("treats read failures and invalid Git markers as inconclusive", async () => {
		const { entry } = await touchWorkspace(cwd, { name: "unreadable" }, agentDir);
		const { entry: broken } = await touchWorkspace(cwd, { name: "broken" }, agentDir);
		await writeFile(path.join(broken.path, ".git"), "broken\n");
		beforeRead = async (dir) => {
			if (dir === entry.path) throw new Error("fixture read failure");
		};
		const confirmReview = vi.fn(confirmRemove);
		const result = await runWorkspaceGc({ cwd, agentDir, confirmReview });
		expect(result.kept.map((r) => r.status)).toEqual(["REVIEW", "REVIEW"]);
		expect(result.kept.every((r) => r.removalBlocked && r.sizeUnknown && !r.plan && !r.sizeBytes)).toBe(true);
		expect(result.kept[0]!.reasons.join()).toContain("fixture read failure");
		expect(confirmReview).not.toHaveBeenCalled();
		expect(result.removed).toEqual([]);
	});

	it("accepts an absent registry but never overwrites corrupt metadata", async () => {
		expect(await readRegistry(cwd)).toEqual([]);
		const { entry } = await touchWorkspace(cwd, { name: "protected", pinned: true }, agentDir);
		const file = registryFilePath(cwd);
		for (const text of [
			"{", "{}", "[null]", JSON.stringify([entry, entry]), JSON.stringify([{ ...entry, pinned: "yes" }]),
			JSON.stringify([{ ...entry, pinned: false, pid: process.ppid, releasedAt: entry.createdAt }]),
		]) {
			await writeFile(file, text);
			await expect(runWorkspaceGc({ cwd, agentDir })).rejects.toThrow(/registry/i);
			await expect(releaseAndCollectWorkspace({ cwd, agentDir, name: "protected" })).rejects.toThrow(/registry/i);
			expect(await readFile(file, "utf8")).toBe(text);
			expect(fs.existsSync(entry.path)).toBe(true);
		}
	});
});
