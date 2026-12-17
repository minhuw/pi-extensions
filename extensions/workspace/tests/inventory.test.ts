import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inspectManagedInventory, parsePorcelainV1Z } from "../inventory.ts";

describe("parsePorcelainV1Z", () => {
	it("consumes rename and copy sources as paths, even when they look like other records", () => {
		expect(parsePorcelainV1Z("R  to\nname\0?? from\0 C copied\0!! source/old\0??  result \0!! dir/\0")).toEqual([
			{ kind: "tracked", code: "R ", path: "to\nname", originalPath: "?? from" },
			{ kind: "tracked", code: " C", path: "copied", originalPath: "!! source/old" },
			{ kind: "untracked", code: "??", path: " result " },
			{ kind: "ignored", code: "!!", path: "dir/" },
		]);
	});

	it("separates conflicts from staged and unstaged changes", () => {
		const conflicts = ["DD", "AU", "UD", "UA", "DU", "AA", "UU"];
		const tracked = [" M", "M ", " T", "MM", "AM", " D", "D "];
		const records = parsePorcelainV1Z([...conflicts, ...tracked].map((code) => `${code} name\0`).join(""));
		expect(records.filter((record) => record.kind === "conflict").map((record) => record.code)).toEqual(conflicts);
		expect(records.filter((record) => record.kind === "tracked").map((record) => record.code)).toEqual(tracked);
		expect(parsePorcelainV1Z("")).toEqual([]);
	});

	it.each(["?? missing nul", "!! \0", "R  missing source\0", "C  to\0\0", "??xname\0", "xx file\0", "?? a\0\0"])(
		"rejects malformed status %j",
		(raw) => expect(() => parsePorcelainV1Z(raw)).toThrow(),
	);
});

describe("inspectManagedInventory", () => {
	let root: string;
	beforeEach(() => {
		root = mkdtempSync(path.join(os.tmpdir(), "pi-workspace-inventory-"));
	});
	afterEach(() => {
		vi.restoreAllMocks();
		rmSync(root, { recursive: true, force: true });
	});

	function git(...args: string[]): string {
		return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
			cwd: root,
			encoding: "utf8",
			stdio: "pipe",
			env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1" },
		});
	}

	function write(name: string, contents = "x"): void {
		const file = path.join(root, name);
		mkdirSync(path.dirname(file), { recursive: true });
		writeFileSync(file, contents);
	}

	function init(ignore: string, ...tracked: string[]): void {
		git("init");
		write(".gitignore", ignore);
		for (const file of tracked) write(file);
		git("add", "-f", ".gitignore", ...tracked);
		git("commit", "-m", "seed");
	}

	function metadata(dir = root) {
		return {
			status: parsePorcelainV1Z(git("-C", dir, "status", "--porcelain=v1", "-z", "--ignored=matching", "--untracked-files=all")),
			tracked: git("-C", dir, "ls-files", "-z").split("\0").slice(0, -1),
		};
	}

	it("preserves ignored and ordinary files while counting only confirmed top-level artifacts", async () => {
		init("node_modules/\ntarget/\n.env\ndist/\n", "package-lock.json", "Cargo.toml", "src/tracked");
		write("node_modules/pkg/cli", "cli");
		write("node_modules/.cache/data", "cache");
		write("target/debug/out", "bin");
		mkdirSync(path.join(root, "node_modules/.bin"));
		symlinkSync("../pkg/cli", path.join(root, "node_modules/.bin/cli"));
		symlinkSync("../../.git", path.join(root, "node_modules/pkg/link"));
		symlinkSync("missing", path.join(root, ".git/must-not-walk"));
		write(".env", "é");
		write(".hidden/.file");
		write("dist/.cache/data");
		write("dist/result\nname");
		write("nested/node_modules/file");
		write("outputs/ result \n");
		const before = metadata();
		expect(await inspectManagedInventory(root, before)).toEqual({
			eligible: true,
			files: [".env", ".hidden/.file", "dist/.cache/data", "dist/result\nname", "nested/node_modules/file", "outputs/ result \n"],
			artifacts: ["node_modules", "target"],
			preserveBytes: 7,
			discardBytes: 11,
		});
		expect(metadata()).toEqual(before);
	});

	it("accepts the root Git file of a linked worktree with only ignored artifacts", async () => {
		init("node_modules/\n", "pnpm-lock.yaml");
		const tree = path.join(root, "linked");
		git("worktree", "add", "--detach", tree);
		write("linked/node_modules/pkg/file");
		expect(await inspectManagedInventory(tree, metadata(tree))).toEqual({
			eligible: true, files: [], artifacts: ["node_modules"], preserveBytes: 0, discardBytes: 1,
		});
	});

	it("does not accept a tracked symlink as proof of a Node lockfile", async () => {
		init("node_modules/\n", "other");
		symlinkSync("other", path.join(root, "package-lock.json"));
		git("add", "package-lock.json");
		git("commit", "-m", "linked lockfile");
		write("node_modules/local");
		expect(await inspectManagedInventory(root, metadata())).toEqual({
			eligible: true, files: ["node_modules/local"], artifacts: [], preserveBytes: 1, discardBytes: 0,
		});
	});

	it("keeps ignored children when the directory itself is not ignored or the root proof is absent", async () => {
		init("node_modules/*\ntarget/\n", "yarn.lock", "nested/Cargo.toml");
		write("Cargo.toml");
		write("node_modules/pkg/index");
		write("target/out");
		expect(await inspectManagedInventory(root, metadata())).toEqual({
			eligible: true, files: ["Cargo.toml", "node_modules/pkg/index", "target/out"], artifacts: [], preserveBytes: 3, discardBytes: 0,
		});
	});

	it("never discards a tree containing tracked files, even with a collapsed ignored record", async () => {
		init("node_modules/\n", "pnpm-lock.yaml", "node_modules/tracked");
		write("node_modules/.local");
		const gitData = metadata();
		for (const status of [gitData.status, parsePorcelainV1Z("!! node_modules/\0")]) {
			expect(await inspectManagedInventory(root, { ...gitData, status })).toEqual({
				eligible: true, files: ["node_modules/.local"], artifacts: [], preserveBytes: 1, discardBytes: 0,
			});
		}
	});

	it("blocks real renames, tracked edits and conflicts without treating the source as a separate file", async () => {
		init("", "old \nname", "edit");
		git("mv", "old \nname", "new \nname");
		write("edit", "changed");
		const data = metadata();
		expect(data.status).toContainEqual({ kind: "tracked", code: "R ", path: "new \nname", originalPath: "old \nname" });
		expect(data.status).toContainEqual({ kind: "tracked", code: " M", path: "edit" });
		for (const status of [...data.status, ...parsePorcelainV1Z("UU edit\0")]) {
			expect(await inspectManagedInventory(root, { ...data, status: [status] })).toMatchObject({ eligible: false });
		}
	});

	it("blocks uninitialized submodules even without .gitmodules or any status changes", async () => {
		init("");
		mkdirSync(path.join(root, "child"));
		git("update-index", "--add", "--cacheinfo", `160000,${git("rev-parse", "HEAD").trim()},child`);
		git("commit", "-m", "gitlink");
		const data = metadata();
		expect(data.status).toEqual([]);
		expect(await inspectManagedInventory(root, data)).toMatchObject({ eligible: false, reason: expect.stringMatching(/submodule/i) });
	});

	it.each(["node_modules/pkg", "dist/sub", "output/repo"])("blocks nested repositories under %s", async (dir) => {
		init("node_modules/\ndist/\n", "package-lock.json");
		git("init", dir);
		expect(await inspectManagedInventory(root, metadata())).toMatchObject({ eligible: false });
	});

	it("detects bare repositories even under ignored artifacts", async () => {
		init("target/\n", "Cargo.toml");
		git("init", "--bare", "target/backup");
		expect(await inspectManagedInventory(root, metadata())).toMatchObject({ eligible: false });
	});

	it.each(["target", "dist/.hidden", ".env", "dangling"])("blocks links in recovery paths and artifact roots (%s)", async (name) => {
		init("target\ndist/\n.env\n", "Cargo.toml");
		mkdirSync(path.join(root, "dist"));
		symlinkSync("missing", path.join(root, name));
		expect(await inspectManagedInventory(root, metadata())).toMatchObject({ eligible: false });
	});

	it("stops at mount boundaries inside a confirmed artifact", async () => {
		init("target/\n", "Cargo.toml");
		write("target/mount/file");
		const lstat = fs.lstat;
		vi.spyOn(fs, "lstat").mockImplementation(async (target, options) => {
			const stat = await lstat(target, options);
			if (target === path.join(root, "target/mount") && stat) Object.assign(stat, { dev: -1 });
			return stat;
		});
		expect(await inspectManagedInventory(root, metadata())).toMatchObject({ eligible: false, reason: expect.stringMatching(/mount/) });
	});

	it("blocks missing and unexpected paths when the Git snapshot goes stale", async () => {
		init("");
		const before = metadata();
		write("late");
		expect(await inspectManagedInventory(root, before)).toMatchObject({ eligible: false });
		const after = metadata();
		rmSync(path.join(root, "late"));
		expect(await inspectManagedInventory(root, after)).toMatchObject({ eligible: false });
	});

	it("finds additions inside a collapsed directory even when Git's status is unchanged", async () => {
		init("outputs/\n");
		write("outputs/first");
		const before = metadata();
		expect(await inspectManagedInventory(root, before)).toMatchObject({ eligible: true, files: ["outputs/first"] });
		write("outputs/.late", "");
		const after = metadata();
		expect(after).toEqual(before);
		expect(await inspectManagedInventory(root, after)).toMatchObject({
			eligible: true, files: ["outputs/.late", "outputs/first"], preserveBytes: 1,
		});
	});

	it("keeps all ordinary scratch files, including dotfiles and dependency-shaped trees", async () => {
		write("package-lock.json");
		write("node_modules/.cache/file");
		write(".hidden/ result\n", "");
		expect(await inspectManagedInventory(root)).toEqual({
			eligible: true, files: [".hidden/ result\n", "node_modules/.cache/file", "package-lock.json"],
			artifacts: [], preserveBytes: 2, discardBytes: 0,
		});
	});

	it.skipIf(process.platform === "win32")("blocks names that recovery cannot safely represent", async () => {
		write("output/notes:1");
		expect(await inspectManagedInventory(root)).toMatchObject({ eligible: false });
	});

	it("blocks Git markers in scratch directories, including a linked worktree marker", async () => {
		write("deep/sub/project/.git", "gitdir: nowhere\n");
		expect(await inspectManagedInventory(root)).toMatchObject({ eligible: false });
	});

	it("blocks missing roots, symbolic links and hard links", async () => {
		const alias = path.join(root, "alias");
		expect(await inspectManagedInventory(alias)).toMatchObject({ eligible: false });
		symlinkSync(".", alias);
		expect(await inspectManagedInventory(alias)).toMatchObject({ eligible: false });
		expect(await inspectManagedInventory(root)).toMatchObject({ eligible: false });
		rmSync(alias);
		write("file");
		linkSync(path.join(root, "file"), alias);
		expect(await inspectManagedInventory(root)).toMatchObject({ eligible: false });
	});

	it.skipIf(process.platform === "win32")("blocks special files without opening them", async () => {
		execFileSync("mkfifo", [path.join(root, "pipe")]);
		expect(await inspectManagedInventory(root)).toMatchObject({ eligible: false });
	});
});
