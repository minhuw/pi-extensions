import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runWorkspaceGc } from "../gc.ts";
import { allowProjectPath, denyProjectPath, ensureWorkspacesClosure, policyFilePath, readProjectPolicy } from "../policy.ts";
import {
	directoryIdentity,
	inspectWorkspaceSafety,
	markSessionWorkspacesClosed,
	readRegistry,
	registryFilePath,
	syncWorkspaces,
	touchWorkspace,
	type WorkspaceEntry,
} from "../registry.ts";
import { backdate } from "./support/backdate.ts";

// Simulate a mount without needing privileges, and observe whether the first scan descended into it.
let mount: string | undefined;
let enteredMount = false;
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		lstat: async (...args: Parameters<typeof actual.lstat>) => {
			const stat = await actual.lstat(...args);
			if (args[0] === mount && stat) Object.assign(stat, { dev: -1n });
			return stat;
		},
		readdir: async (...args: Parameters<typeof actual.readdir>) => {
			if (args[0] === mount) enteredMount = true;
			return actual.readdir(...args);
		},
	};
});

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
	expect(report.inventory).toBeUndefined();
}

describe("managed registration", () => {
	it("records a fresh tool directory once and retains it for 24 hours from session close by default", async () => {
		const { entry } = await touchWorkspace(cwd, { name: "new", source: "tool", sessionId: "owner", now: new Date(0) }, agentDir);
		const st = fs.lstatSync(entry.path, { bigint: true });
		expect(entry.managedId).toBe(`${st.dev}:${st.ino}:${st.birthtimeNs}`);
		expect(entry.ttlMs).toBe(24 * 3600_000);
		write(entry.path, "output", "result");
		const touched = await touchWorkspace(cwd, { name: entry.name, source: "guard", now: new Date(100) }, agentDir);
		expect(touched.entry.managedId).toBe(entry.managedId);
		await markSessionWorkspacesClosed(cwd, "owner", new Date(1000), agentDir);
		const [closed] = await syncWorkspaces(cwd, undefined, agentDir);
		const expires = 1000 + entry.ttlMs;
		expect(await inspectWorkspaceSafety(closed, { now: expires - 1 })).toMatchObject({ status: "ACTIVE" });
		expect(await inspectWorkspaceSafety(closed, { now: expires })).toMatchObject({
			status: "SAFE", inventory: { files: ["output"], preserveBytes: 6 },
		});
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
			expect(entry.ttlMs).toBe(0);
			if (entry.name === "old") fs.rmdirSync(entry.path);
			const touched = await managed(entry.name);
			expect(touched.managedId).toBeUndefined();
			write(touched.path, "result");
			await expectReview(touched, /non-git/);
		}
	});

	it.each(["replaced", "missing"])("does not transfer managed status to a %s directory on re-touch", async (change) => {
		const original = await managed();
		fs.renameSync(original.path, path.join(sandbox, "old"));
		if (change === "replaced") fs.mkdirSync(original.path);
		const touched = await managed();
		expect(directoryIdentity(touched.path)).not.toBe(original.managedId);
		const [synced] = await syncWorkspaces(cwd, undefined, agentDir);
		expect(synced.managedId).toBe(original.managedId);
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
		expect(await inspectWorkspaceSafety(touched)).toMatchObject({ status: "SAFE", inventory: { files: ["result"] } });
		const gc = await runWorkspaceGc({ cwd, agentDir });
		expect(gc.removed).toMatchObject([{ entry: { name: original.name }, recoveryId: expect.any(String) }]);
		expect(fs.existsSync(original.path)).toBe(false);
	});

	it("rejects malformed persisted identities", async () => {
		const entry = await managed();
		for (const managedId of [null, true, "", "1:2", "1:2:3:4"]) {
			fs.writeFileSync(registryFilePath(cwd), JSON.stringify([{ ...entry, managedId }]));
			await expect(readRegistry(cwd)).rejects.toThrow(/invalid workspace records/);
		}
	});
});

describe("managed safety", () => {
	it("previews all scratch files without discarding dependency-shaped data or changing the source", async () => {
		const entry = await managed();
		write(entry.path, "node_modules/data", "abc");
		write(entry.path, "output\nname", "é");
		const before = await inspectWorkspaceSafety(entry);
		expect(before).toMatchObject({ status: "SAFE", sizeBytes: 5, inventory: {
			files: ["node_modules/data", "output\nname"], artifacts: [], preserveBytes: 5, discardBytes: 0,
		} });
		expect(await inspectWorkspaceSafety(entry)).toEqual(before);
		expect(fs.readFileSync(path.join(entry.path, "output\nname"), "utf8")).toBe("é");
	});

	it("stops the initial scan before entering a mount point", async () => {
		const entry = await managed();
		mount = path.join(entry.path, "mount");
		write(mount, "outside");
		const report = await inspectWorkspaceSafety(entry);
		expect(enteredMount).toBe(false);
		expect(report).toMatchObject({ status: "REVIEW", removalBlocked: true });
		expect(report.reasons.join()).toMatch(/mount/);
	});

	it.each(["clone", "worktree"])("classifies ignored directories and NUL-delimited names in a %s", async (kind) => {
		const entry = await managed();
		seed(cwd);
		if (kind === "clone") git(cwd, "clone", cwd, entry.path);
		else git(cwd, "worktree", "add", "-b", "side", entry.path);
		write(entry.path, ".env", "local");
		write(entry.path, "outputs/ignored", "saved");
		write(entry.path, " result \n");
		write(entry.path, "node_modules/pkg/data", "discard");
		const report = await inspectWorkspaceSafety(entry);
		expect(report).toMatchObject({ status: "SAFE", isWorktree: kind === "worktree", inventory: {
			files: [" result \n", ".env", "outputs/ignored"], artifacts: ["node_modules"], head: git(cwd, "rev-parse", "HEAD"),
			preserveBytes: 11, discardBytes: 7,
		} });
		expect(await inspectWorkspaceSafety(entry)).toEqual(report);
		git(entry.path, "commit", "--allow-empty", "-m", "local commit");
		await expectReview(entry, /unpushed/);
	});

	it("protects detached clone commits and local repositories without remotes", async () => {
		const entry = await managed();
		seed(cwd);
		git(cwd, "clone", cwd, entry.path);
		git(entry.path, "checkout", "--detach");
		git(entry.path, "commit", "--allow-empty", "-m", "unreferenced");
		await expectReview(entry, /unpushed/);
		git(entry.path, "remote", "remove", "origin");
		await expectReview(entry, /no remote/);
	});

	it("keeps edits, staged renames and stashes even with recoverable files", async () => {
		const entry = await managed();
		seed(cwd);
		git(cwd, "clone", cwd, entry.path);
		write(entry.path, "untracked");
		write(entry.path, "tracked", "edit");
		await expectReview(entry, /tracked changes/);
		git(entry.path, "update-index", "--assume-unchanged", "tracked");
		await expectReview(entry, /cannot verify tracked/);
		git(entry.path, "update-index", "--no-assume-unchanged", "tracked");
		git(entry.path, "restore", "tracked");
		git(entry.path, "mv", "tracked", "?? new\nname");
		await expectReview(entry, /tracked changes/);
		git(entry.path, "stash", "push");
		await expectReview(entry, /stash/);
	});

	it("rejects an invalid Git root, nested clones and repositories inside ignored artifacts", async () => {
		const entry = await managed();
		write(entry.path, ".git", "invalid");
		expect(await inspectWorkspaceSafety(entry)).toMatchObject({ status: "REVIEW", removalBlocked: true });
		seed(cwd);
		const nested = await managed("nested");
		git(cwd, "clone", cwd, path.join(nested.path, "repo"));
		await expectReview(nested, /nested|layout/);
		const clone = await managed("clone");
		git(cwd, "clone", cwd, clone.path);
		git(clone.path, "config", "core.worktree", cwd);
		await expectReview(clone, /worktree path/);
		git(clone.path, "config", "--unset", "core.worktree");
		git(clone.path, "init", "node_modules/repo");
		await expectReview(clone, /nested|layout/);
	});
});
