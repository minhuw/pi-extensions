import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { releaseAndCollectWorkspace, runWorkspaceGc, summarizeGc } from "../gc.ts";
import { ensureWorkspacesClosure } from "../policy.ts";
import {
	inspectWorkspaceSafety,
	readRegistry,
	registryFilePath,
	registryLockFilePath,
	setWorkspacePin,
	touchWorkspace,
	WorkspaceOwnershipError,
} from "../registry.ts";

// Interrupt one filesystem read deterministically, including on systems where chmod cannot deny access.
let beforeRead: ((dir: string) => Promise<void>) | undefined;
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		get lstat() { return fs.promises.lstat; },
		readdir: async (...args: Parameters<typeof actual.readdir>) => {
			await beforeRead?.(String(args[0]));
			return actual.readdir(...args);
		},
	};
});

let sandbox: string;
let cwd: string;
let agentDir: string;
let root: string;

beforeEach(async () => {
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

function clone(name: string): string {
	seed();
	const dir = path.join(root, name);
	git("clone", cwd, dir);
	return dir;
}

function stash(dir: string, message: string): void {
	fs.writeFileSync(path.join(dir, "tracked"), `${message}\n`);
	git("-C", dir, "-c", "user.name=Test", "-c", "user.email=test@example.com", "stash", "push", "-m", message);
}

/** Fail just the requested git subcommand. All other calls run real Git on the fixture. */
function failGit(command: string): void {
	const bin = path.join(sandbox, "bin");
	fs.mkdirSync(bin);
	fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh
if [ "$1" = "-C" ]; then
  case "$3 $4" in
    "${command}"*) echo 'fixture failure' >&2; exit 71 ;;
  esac
fi
PATH="$ORIGINAL_PATH" exec git "$@"
`, { mode: 0o755 });
	vi.stubEnv("ORIGINAL_PATH", process.env.PATH);
	vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
}

const confirmRemove = async () => "remove" as const;

describe("Git worktree removal", () => {
	it("matches the actual NUL-delimited worktree path and never offers a locked tree for removal", async () => {
		const locked = worktree("side tree");
		const clean = worktree("side tree copy");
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
		const dir = worktree("collect");
		const stale = worktree("stale");
		await rm(stale, { recursive: true });
		await runWorkspaceGc({ cwd, agentDir });
		expect(fs.existsSync(dir)).toBe(false);
		expect(git("worktree", "list", "--porcelain", "-z")).toContain(stale);
	});

	it("retains data and the record on remove failure, reports no freed bytes and continues collecting", async () => {
		const dir = worktree("failed");
		await mkdir(path.join(root, "ok"));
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
		const dir = worktree("wt");
		stash(cwd, "from main");
		stash(dir, "from worktree");
		const preview = await runWorkspaceGc({ cwd, agentDir, dryRun: true });
		expect(preview.removed).toMatchObject([{ entry: { path: dir }, status: "SAFE", isWorktree: true }]);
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

	it.each([
		["worktree list", worktree],
		["status", worktree],
		["stash list", clone],
		["for-each-ref", worktree],
		["rev-list", worktree],
	])("blocks manual deletion if git %s fails", async (command, create) => {
		const dir = create("wt");
		failGit(command);
		const confirmReview = vi.fn(confirmRemove);
		const result = await runWorkspaceGc({ cwd, agentDir, confirmReview });
		expect(result.kept).toMatchObject([{ status: "REVIEW", removalBlocked: true }]);
		expect(result.kept[0]?.reasons.join()).toContain(command);
		expect(confirmReview).not.toHaveBeenCalled();
		expect(fs.existsSync(dir)).toBe(true);
	});
});

describe("GC revalidation", () => {
	it.each(["scratch", "worktree"])("keeps an equal-stat rewrite in a reviewed %s and removes it on unchanged retry", async (kind) => {
		const dir = kind === "worktree" ? worktree("draft") : (await touchWorkspace(cwd, { name: "draft" }, agentDir)).entry.path;
		const file = path.join(dir, "draft");
		await writeFile(file, "old");
		// Simulate both writes landing in one filesystem clock tick, for path and descriptor checks alike.
		const { lstat, open } = fs.promises;
		const before = await lstat(file, { bigint: true });
		vi.spyOn(fs.promises, "lstat").mockImplementation(async (target, options) =>
			target === file && options?.bigint ? before : lstat(target, options));
		const reads: boolean[] = [];
		vi.spyOn(fs.promises, "open").mockImplementation(async (target, flags, mode) => {
			const handle = await open(target, flags, mode);
			if (target === file) {
				reads.push(fs.existsSync(registryLockFilePath(cwd)));
				vi.spyOn(handle, "stat").mockResolvedValue(before);
			}
			return handle;
		});

		const result = await runWorkspaceGc({ cwd, agentDir, confirmReview: async () => {
			await writeFile(file, "new");
			return "remove";
		} });
		expect(result.removed).toEqual([]);
		expect(result.kept).toMatchObject([{ status: "REVIEW", removalBlocked: true }]);
		expect(reads).toEqual([false, true]);
		expect(await readFile(file, "utf8")).toBe("new");
		expect(await readRegistry(cwd)).toMatchObject([{ name: "draft" }]);
		const retry = await runWorkspaceGc({ cwd, agentDir, confirmReview: confirmRemove });
		expect(retry.removed).toMatchObject([{ entry: { name: "draft" } }]);
		expect(fs.existsSync(dir)).toBe(false);
	});

	it("only reads contents for interactive review and blocks removal if the file cannot be read", async () => {
		const { entry } = await touchWorkspace(cwd, { name: "draft" }, agentDir);
		const file = path.join(entry.path, "notes");
		await writeFile(file, "keep");
		const open = fs.promises.open;
		const reads = vi.fn();
		vi.spyOn(fs.promises, "open").mockImplementation(async (target, flags, mode) => {
			if (target === file) {
				reads();
				throw new Error("fixture open failure");
			}
			return open(target, flags, mode);
		});
		const confirmReview = vi.fn(confirmRemove);
		expect((await inspectWorkspaceSafety(entry)).status).toBe("REVIEW");
		await runWorkspaceGc({ cwd, agentDir });
		await runWorkspaceGc({ cwd, agentDir, dryRun: true, confirmReview });
		expect(reads).not.toHaveBeenCalled();
		const result = await runWorkspaceGc({ cwd, agentDir, confirmReview });
		expect(result.kept).toMatchObject([{ removalBlocked: true }]);
		expect(result.kept[0].reasons.join()).toContain("fixture open failure");
		expect(confirmReview).not.toHaveBeenCalled();
		expect(await readFile(file, "utf8")).toBe("keep");
	});

	it("reviews links without opening their targets and refuses special files", async () => {
		const { entry } = await touchWorkspace(cwd, { name: "links" }, agentDir);
		const { entry: special } = await touchWorkspace(cwd, { name: "special" }, agentDir);
		const fifo = path.join(special.path, "pipe");
		execFileSync("mkfifo", [fifo]);
		const link = path.join(entry.path, "link");
		await symlink(fifo, link);
		const open = vi.spyOn(fs.promises, "open");
		const confirmReview = vi.fn(confirmRemove);
		const result = await runWorkspaceGc({ cwd, agentDir, confirmReview });
		expect(open.mock.calls.some(([file]) => file === fifo || file === link)).toBe(false);
		expect(confirmReview).toHaveBeenCalledTimes(1);
		expect(result.removed).toMatchObject([{ entry: { name: "links" } }]);
		expect(result.kept).toMatchObject([{ entry: { name: "special" }, removalBlocked: true }]);
		expect(fs.lstatSync(fifo).isFIFO()).toBe(true);
	});

	it("keeps a file added during the locked content check", async () => {
		const { entry } = await touchWorkspace(cwd, { name: "draft" }, agentDir);
		const file = path.join(entry.path, "first");
		const late = path.join(entry.path, "late");
		await writeFile(file, "draft");
		const open = fs.promises.open;
		vi.spyOn(fs.promises, "open").mockImplementation(async (target, flags, mode) => {
			if (target === file && fs.existsSync(registryLockFilePath(cwd))) await writeFile(late, "keep");
			return open(target, flags, mode);
		});
		const result = await runWorkspaceGc({ cwd, agentDir, confirmReview: confirmRemove });
		expect(result.kept).toMatchObject([{ removalBlocked: true }]);
		expect(await readFile(late, "utf8")).toBe("keep");
	});

	it.each(["pin", "owner", "pid", "TTL", "content", "replacement", "missing record"])("skips a changed %s after confirmation", async (change) => {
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
			if (change === "content") await writeFile(file, "new");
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
		const { entry } = await touchWorkspace(cwd, { name: "empty", sessionId: "old" }, agentDir);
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
		const { entry } = await touchWorkspace(cwd, { name: "empty" }, agentDir);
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
		const { entry } = await touchWorkspace(cwd, { name: "empty" }, agentDir);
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

	it("never drops a new same-name registration while processing later entries", async () => {
		await touchWorkspace(cwd, { name: "first" }, agentDir);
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
