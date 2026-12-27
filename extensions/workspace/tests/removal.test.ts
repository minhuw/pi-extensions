import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { devNull, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inspectRemoval, removalWorker, removeWorkspaceDirectory } from "../removal.ts";
import { scanTreeSync } from "../removal-worker.mjs";

let mountInfo: string | undefined;
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		get lstat() { return fs.promises.lstat; },
		readFile: async (...args: Parameters<typeof actual.readFile>) =>
			mountInfo && args[0] === "/proc/self/mountinfo" ? mountInfo : actual.readFile(...args),
	};
});

let sandbox: string;
let repo: string;
let root: string;

beforeEach(() => {
	sandbox = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "pi-removal-")));
	repo = join(sandbox, "main");
	root = join(sandbox, "work space");
	fs.mkdirSync(root);
});

afterEach(() => {
	mountInfo = undefined;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fs.rmSync(sandbox, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "protocol.file.allow=always", ...args], {
		cwd, encoding: "utf8", stdio: "pipe",
		env: { PATH: process.env.PATH, HOME: sandbox, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" },
	}).trim();
}

function seed(dir = repo): void {
	git(sandbox, "init", dir);
	fs.writeFileSync(join(dir, "tracked"), "seed");
	git(dir, "add", "tracked");
	git(dir, "commit", "-m", "local");
}

function link(dir: string, main = repo): string {
	git(main, "worktree", "add", "--detach", dir);
	return git(dir, "rev-parse", "--absolute-git-dir");
}

async function remove(): Promise<void> {
	await removeWorkspaceDirectory(root, await inspectRemoval(root));
	expect(fs.existsSync(root)).toBe(false);
}

describe("workspace deletion boundaries", () => {
	it("treats empty regular .git files at any depth as ordinary files and never follows links", async () => {
		const cache = join(root, "a/b/c");
		fs.mkdirSync(cache, { recursive: true });
		for (const dir of [root, cache]) fs.writeFileSync(join(dir, ".git"), "");
		fs.writeFileSync(join(cache, "result"), "done");
		fs.mkdirSync(repo);
		fs.writeFileSync(join(repo, ".git"), "outside");
		fs.symlinkSync(repo, join(cache, "link"));
		fs.symlinkSync("missing", join(root, "dangling"));
		expect(await inspectRemoval(root)).toEqual({ sizeBytes: 4, worktrees: [] });
		await remove();
		expect(fs.readFileSync(join(repo, ".git"), "utf8")).toBe("outside");
	});

	it.each(["broken", "gitdir: missing\n", "gitdir: .\ntrailing data\n", "\n"])("reports the path of an invalid marker %j", async (text) => {
		fs.mkdirSync(join(root, "nested"));
		fs.writeFileSync(join(root, "nested/.git"), text);
		await expect(inspectRemoval(root)).rejects.toThrow("nested/.git");
	});

	it("refuses linked roots and marker symlinks", async () => {
		fs.symlinkSync(root, repo);
		await expect(inspectRemoval(repo)).rejects.toThrow(/directory/);
		await expect(removeWorkspaceDirectory(repo, { sizeBytes: 0, worktrees: [] })).rejects.toThrow(/directory/);
		fs.symlinkSync("missing", join(root, ".git"));
		await expect(inspectRemoval(root)).rejects.toThrow(/\.git/);
		expect(fs.lstatSync(repo).isSymbolicLink()).toBe(true);
	});

	it.runIf(process.platform === "linux")("detects a same-device bind mount with an escaped space", async () => {
		mountInfo = `12 34 0:1 / ${root.replaceAll(" ", "\\040")}/mounted rw - tmpfs tmpfs rw\n`;
		await expect(inspectRemoval(root)).rejects.toThrow(/mount point.*work space\/mounted/);
	});

	it.each(["workspace", "Git registration"])("stops at a mount point in the %s", async (kind) => {
		seed();
		const mount = join(kind === "workspace" ? root : link(root), "mount");
		fs.mkdirSync(mount);
		const origRun = removalWorker.run;
		vi.spyOn(removalWorker, "run").mockImplementation(async (task, signal) => {
			if (task.op !== "scan") return origRun(task, signal);
			return scanTreeSync(task.base, task.root, {
				lstatSync: (target) => {
					const stat = fs.lstatSync(target);
					if (target === mount) Object.assign(stat, { dev: -1 });
					return stat;
				},
				readdirSync: (dir) => fs.readdirSync(dir),
			}) as never;
		});
		await expect(inspectRemoval(root)).rejects.toThrow(/mount point/);
	});
});

describe("Git registration and dependency checks", () => {
	it("unregisters dirty nested and root worktrees in order, leaving unrelated registrations intact", async () => {
		seed();
		const outer = link(root);
		const nested = join(root, "deep/side checkout");
		const inner = link(nested);
		const other = link(join(sandbox, "other"));
		fs.writeFileSync(join(root, "tracked"), "dirty");
		fs.writeFileSync(join(nested, "new"), "dirty");
		const plan = await inspectRemoval(root);
		expect(plan.worktrees.map(({ admin }) => admin)).toEqual([inner, outer]);
		expect(await inspectRemoval(root)).toEqual(plan);
		await removeWorkspaceDirectory(root, plan);
		for (const dir of [root, outer, inner]) expect(fs.existsSync(dir)).toBe(false);
		expect(fs.existsSync(other)).toBe(true);
		expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(root);
	});

	it("keeps a locked nested worktree and its container", async () => {
		seed();
		const nested = join(root, "deep/child");
		link(nested);
		git(repo, "worktree", "lock", "--reason", "keep\nfor now", nested);
		await expect(inspectRemoval(root)).rejects.toThrow(/locked.*child/);
		git(repo, "worktree", "unlock", nested);
		await remove();
	});

	it.skipIf(process.platform === "win32")("respects a lock acquired as Git receives the single --force and never falls back", async () => {
		seed();
		const admin = link(root);
		const plan = await inspectRemoval(root);
		const bin = join(sandbox, "bin");
		fs.mkdirSync(bin);
		fs.writeFileSync(join(bin, "git"), `#!/bin/sh
PATH=\${PATH#*:}
if [ "$3 $4" = 'worktree remove' ]; then
  printf '%s\\n' "$@" > "$2/attempt"
  git -C "$2" worktree lock "$7" || exit 1
fi
exec git "$@"
`, { mode: 0o755 });
		vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
		await expect(removeWorkspaceDirectory(root, plan)).rejects.toThrow(/worktree remove/);
		const common = join(repo, ".git");
		expect(fs.readFileSync(join(common, "attempt"), "utf8").trim().split("\n")).toEqual([
			"-C", common, "worktree", "remove", "--force", "--", root,
		]);
		expect(fs.existsSync(join(admin, "locked"))).toBe(true);
		expect(fs.existsSync(join(root, "tracked"))).toBe(true);
		vi.unstubAllEnvs();
		git(repo, "worktree", "unlock", root);
		await remove();
	});

	it("rejects copied pointers and bogus backlinks to another checkout", async () => {
		seed();
		const other = join(sandbox, "other");
		const admin = link(other);
		fs.copyFileSync(join(other, ".git"), join(root, ".git"));
		await expect(inspectRemoval(root)).rejects.toThrow(/worktree path/);
		fs.writeFileSync(join(root, ".git"), `gitdir: ${join(repo, ".git")}\n`);
		await expect(inspectRemoval(root)).rejects.toThrow(/external.*\.git/);
		fs.unlinkSync(join(root, ".git"));
		const local = link(root);
		fs.copyFileSync(join(admin, "gitdir"), join(local, "gitdir"));
		await expect(inspectRemoval(root)).rejects.toThrow(/worktree path/);
		expect(fs.readFileSync(join(other, "tracked"), "utf8")).toBe("seed");
	});

	it("ignores inherited Git paths and configuration and never discovers a repository from a configured main checkout", async () => {
		seed();
		const admin = link(root);
		const other = join(sandbox, "other");
		seed(other);
		git(repo, "config", "core.worktree", other);
		for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE"]) vi.stubEnv(key, join(other, ".git"));
		vi.stubEnv("GIT_CONFIG_COUNT", "invalid");
		vi.stubEnv("GIT_TRACE", join(other, "trace"));
		await remove();
		expect(fs.existsSync(admin)).toBe(false);
		expect(fs.existsSync(join(other, "trace"))).toBe(false);
		expect(fs.readFileSync(join(other, "tracked"), "utf8")).toBe("seed");
	});

	it.each(["clone", "bare"])("keeps a nested %s with an external worktree and removes it with only local dependents", async (kind) => {
		seed();
		const owned = join(root, "deep/repository");
		git(sandbox, "clone", ...(kind === "bare" ? ["--bare"] : []), repo, owned);
		const other = join(sandbox, "other");
		link(other, owned);
		link(join(root, "local"), owned);
		await expect(inspectRemoval(root)).rejects.toThrow(/external.*worktree/);
		expect(fs.existsSync(join(other, "tracked"))).toBe(true);
		git(owned, "worktree", "remove", other);
		await remove();
	});

	it.each(["clone", "linked worktree"])("allows self-contained submodules in a %s after checking their own dependents", async (kind) => {
		seed();
		const child = join(sandbox, "child");
		seed(child);
		git(repo, "submodule", "add", child, "mods/sub");
		git(repo, "commit", "-m", "submodule");
		if (kind === "clone") git(sandbox, "clone", repo, root);
		else link(root);
		git(root, "submodule", "update", "--init");
		const sub = join(root, "mods/sub");
		const other = join(sandbox, "external");
		link(other, sub);
		await expect(inspectRemoval(root)).rejects.toThrow(/external.*worktree/);
		git(sub, "worktree", "remove", other);
		fs.writeFileSync(join(sub, "tracked"), "edited");
		await remove();
		expect(fs.existsSync(join(child, "tracked"))).toBe(true);
	});
});
