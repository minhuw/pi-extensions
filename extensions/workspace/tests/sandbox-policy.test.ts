import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GroupHold, SandboxOperation } from "../../sandbox-contract.ts";
import {
	allowProjectPath, denyProjectPath, evaluatePathAccess, policyFilePath, readProjectPolicy, workspacesDir,
} from "../policy.ts";
import { readRegistry, registryFilePath, registryLockFilePath, releaseWorkspace, withRegistryLock } from "../registry.ts";
import { inspectApproval } from "../sandbox-grants.ts";
import { createSandboxPolicy, effectiveProjectGrants, isCurrentGrant, type SandboxGrant } from "../sandbox-policy.ts";
import { touchAuthorizedWorkspace } from "../sandbox-registry.ts";
import { backdate } from "./support/backdate.ts";
import { profileAllows } from "./support/profile.ts";

const session = (id: string) => ({ id, owner: `owner-${id}`, grants: new Map<string, SandboxGrant>() });
let root: string, cwd: string, outside: string;
let current: ReturnType<typeof session>, peer: ReturnType<typeof session>;
let activeSessionIds: Set<string>;
const select = vi.fn<(title: string, choices: string[]) => Promise<string | undefined>>();
const bash = (command = "python3 experiment.py"): SandboxOperation => ({ kind: "bash", command, cwd });
function resolver(chain = [current], interactive = false, assertCurrent = () => {}) {
	return createSandboxPolicy({
		ctx: { cwd, ui: { select } } as unknown as ExtensionContext,
		owner: chain[0]!.owner, sessions: () => chain, activeSessionIds,
		projectSessions: () => [current.grants, peer.grants], interactive: () => interactive, assertCurrent,
	});
}
/** What the workspace tool's create action does for the current session. */
async function own(name: string) {
	const { entry } = await touchAuthorizedWorkspace(cwd, { name, source: "tool" }, { sessions: [current], activeSessionIds });
	return entry.path;
}

beforeEach(() => {
	root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-sandbox-policy-")));
	vi.stubEnv("PI_CODING_AGENT_DIR", path.join(root, "agent"));
	cwd = path.join(root, "project");
	outside = path.join(root, "outside");
	fs.mkdirSync(cwd);
	fs.mkdirSync(outside);
	current = session("current");
	peer = session("peer");
	activeSessionIds = new Set([current.id, peer.id]);
	select.mockReset();
});

afterEach(() => {
	vi.unstubAllEnvs();
	fs.rmSync(root, { recursive: true, force: true });
});

describe("typed Workspace approvals", () => {
	it("uses only independently approved paths on the current chain, even for opaque commands", async () => {
		const caller = resolver();
		await caller.allow(outside, "session");
		const independent = resolver([peer]);
		expect((await independent.authorize(bash())).policy.writableDirectories).not.toContain(outside);
		const child = resolver([peer, current]);
		const permit = await child.authorize(bash());
		expect(permit.policy.writableDirectories).toEqual(expect.arrayContaining([cwd, outside, fs.realpathSync.native("/tmp")]));
		activeSessionIds.delete(current.id);
		const spawn = vi.fn();
		await expect(permit.commit(spawn)).rejects.toThrow(/changed/);
		expect(spawn).not.toHaveBeenCalled();
	});

	it("reads the local typed project policy once for a same-cwd chain without requiring Git", async () => {
		await resolver().allow(outside, "project");
		const chain = [{ ...peer, root: cwd }, { ...current, root: cwd }];
		expect(effectiveProjectGrants(cwd, chain)).toEqual([inspectApproval(outside)]);
		expect((await resolver(chain).authorize(bash())).policy.writableDirectories).toContain(outside);
		await resolver().deny(outside);
		expect(effectiveProjectGrants(cwd, chain)).toEqual([]);
	});

	it("skips legacy strings, migrates an approved path, and serializes typed and legacy edits", async () => {
		const guard = resolver();
		await allowProjectPath(cwd, outside);
		expect((await guard.authorize(bash())).policy.writableDirectories).not.toContain(outside);
		const sibling = path.join(root, "sibling");
		fs.mkdirSync(sibling);
		await Promise.all([allowProjectPath(cwd, sibling), guard.allow(outside, "project")]);
		const policy = await readProjectPolicy(cwd);
		expect(policy.allowedPaths).toEqual([sibling]);
		expect(policy.grants).toEqual([inspectApproval(outside)]);
		expect(current.grants.size).toBe(0);
		await expect(resolver([peer]).paths()).resolves.toEqual([outside]);
		await guard.deny(sibling);
		expect((await readProjectPolicy(cwd)).allowedPaths).toEqual([]);
		await denyProjectPath(cwd, outside);
		expect(await guard.paths()).toEqual([]);
	});

	it("revokes only matching project entries and all descendant session approvals for this project", async () => {
		const file = path.join(outside, "report");
		fs.writeFileSync(file, "old");
		const guard = resolver();
		await guard.allow(outside, "project");
		await guard.allow(file, "project");
		await guard.allow(outside, "session");
		await resolver([peer]).allow(file, "session");
		await guard.deny(outside);
		expect(current.grants.size + peer.grants.size).toBe(0);
		expect(await guard.paths()).toEqual([file]);
	});

	it("shares exact file checks with the direct guard and rejects unknown types, links and replacement directories", async () => {
		const file = path.join(outside, "a");
		fs.writeFileSync(file, "old");
		const guard = resolver();
		await guard.allow(file, "project");
		const { grants } = await readProjectPolicy(cwd);
		const check = (targetPath: string) => evaluatePathAccess({ cwd, targetPath, literal: true, grants }).allowed;
		const first = (await guard.authorize(bash())).policy;
		expect(first.writableFiles).toEqual([file]);
		expect(first.writableDirectories).not.toContain(outside);
		expect(check(file)).toBe(true);
		expect(check(`${file}/child`)).toBe(false);
		expect(check(`${file}-other`)).toBe(false);
		const unknown = { ...grants![0], kind: "subtree" };
		expect(isCurrentGrant(unknown)).toBe(false);
		fs.writeFileSync(policyFilePath(cwd), JSON.stringify({ grants: [unknown] }));
		expect(await guard.paths()).toEqual([]);
		fs.unlinkSync(file);
		fs.writeFileSync(file, "new");
		expect(check(file)).toBe(true);
		fs.unlinkSync(file);
		fs.mkdirSync(file);
		expect(check(file)).toBe(false);
		fs.rmdirSync(file);
		fs.symlinkSync(cwd, file);
		expect(isCurrentGrant(grants![0])).toBe(false);
		fs.renameSync(outside, `${outside}-moved`);
		fs.mkdirSync(outside);
		fs.writeFileSync(file, "new parent");
		expect(check(file)).toBe(false);
	});

	it("keeps saved and pending approvals when a copy moves birthtimes back, but not for a replacement", async () => {
		const guard = resolver([current], true);
		const cache = path.join(root, "cache");
		const file = path.join(outside, "report");
		fs.mkdirSync(cache);
		fs.writeFileSync(file, "old");
		await guard.allow(cache, "project");
		await guard.allow(file, "session");
		const { grants } = await readProjectPolicy(cwd);
		for (const dir of [cache, outside]) backdate(dir);
		expect(evaluatePathAccess({ cwd, targetPath: `${cache}/x`, literal: true, grants }).allowed).toBe(true);
		const { policy } = await guard.authorize(bash());
		expect(policy.writableDirectories).toContain(cache);
		expect(policy.writableFiles).toEqual([file]);
		const created = path.join(outside, "new");
		select.mockImplementationOnce(async (_title, choices) => {
			for (const dir of [cwd, outside]) backdate(dir, 2019);
			return choices.find((choice) => choice.startsWith("Create"));
		});
		await guard.allow(created, "session");
		expect(await guard.paths()).toEqual([cache, created, file]);
		fs.renameSync(cache, `${cache}-old`);
		fs.mkdirSync(cache);
		backdate(cache, 2018);
		expect(await guard.paths()).toEqual([created, file]);
	});

	it("refuses the filesystem root and an absent or changed parent", async () => {
		const guard = resolver([current], true);
		await expect(guard.allow("/", "project")).rejects.toThrow();
		await expect(guard.allow(`${outside}/missing/file`, "project")).rejects.toThrow();
		select.mockImplementationOnce(async (_title, choices) => {
			fs.renameSync(outside, `${outside}-old`);
			fs.mkdirSync(outside);
			return choices.find((choice) => choice.startsWith("Create"));
		});
		await expect(guard.allow(`${outside}/child`, "project")).rejects.toThrow(/changed/);
		expect(fs.existsSync(`${outside}/child`)).toBe(false);
		expect(await guard.paths()).toEqual([]);
	});

	it("keeps direct file approvals literal and reuses the identity observed before the direct prompt", async () => {
		const guard = resolver([current], true);
		const file = path.join(outside, "$HOME ");
		fs.writeFileSync(file, "old");
		const observed = inspectApproval(file);
		await guard.allow(file, "project", { literal: true, kind: "file", observed });
		expect((await guard.authorize(bash())).policy.writableFiles).toEqual([file]);
		fs.renameSync(outside, `${outside}-original`);
		fs.mkdirSync(outside);
		fs.writeFileSync(file, "replaced");
		await expect(guard.allow(file, "session", { literal: true, kind: "file", observed })).rejects.toThrow(/changed/);
		expect(select).not.toHaveBeenCalled();
	});

	it("requires explicit directory creation and rejects a raced name", async () => {
		const guard = resolver([current], true);
		const create = "Create and allow this directory and its contents";
		select.mockResolvedValueOnce(create);
		await guard.allow(path.join(outside, "reports"), "session");
		expect(select).toHaveBeenCalledTimes(1);
		expect(fs.statSync(path.join(outside, "reports")).isDirectory()).toBe(true);
		select.mockImplementationOnce(async () => {
			fs.mkdirSync(path.join(outside, "race"));
			return create;
		});
		await expect(guard.allow(path.join(outside, "race"), "project")).rejects.toThrow(/changed/);
		expect(await guard.paths()).toEqual([path.join(outside, "reports")]);
	});

	it.skipIf(process.platform !== "darwin")("allows only a missing regular filename", async () => {
		const guard = resolver([current], true);
		const regular = "Allow only this regular file";
		select.mockResolvedValueOnce(regular);
		await guard.allow(path.join(outside, "report"), "project");
		const permit = await guard.authorize(bash());
		expect(select).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("report"),
			[regular, "Create and allow this directory and its contents", "Deny"]);
		expect(permit.policy.writableFiles).toEqual([path.join(outside, "report")]);
		expect(permit.policy.writableDirectories).not.toContain(outside);
		fs.writeFileSync(path.join(outside, "report"), "raced");
		await expect(permit.commit(() => 1)).rejects.toThrow(/changed/);
	});
});

describe("protected launches", () => {
	it("restricts where a command starts", async () => {
		const guard = resolver();
		const nested = path.join(cwd, "nested");
		fs.mkdirSync(nested);
		await guard.authorize({ kind: "start", command: "true", cwd: nested });
		await guard.authorize({ kind: "restart", command: "true", cwd: "/tmp" });
		await expect(guard.authorize({ ...bash(), cwd: nested })).rejects.toThrow(/cwd/);
		await expect(guard.authorize({ kind: "start", command: "true", cwd: "/usr" })).rejects.toThrow(/cwd/);
	});

	it("never reads the paths a command names", async () => {
		const guard = resolver([current], true);
		const { policy } = await guard.authorize(bash("true"));
		for (const command of [
			'cd /; D=/tmp/x; rm -rf "$D"', "cd /tmp && cd - >/dev/null && rm -rf build", "find . -path ./.git -prune -o -type f -print",
			"touch /etc/hosts ../outside/file", "mkdir -p .pi/workspaces/new", "rm -rf .pi/workspaces", "echo '{}' > .pi/workspaces/policy.json",
			"echo 'unterminated",
		]) expect((await guard.authorize(bash(command))).policy, command).toEqual(policy);
		expect(select).not.toHaveBeenCalled();
		expect(await readRegistry(cwd)).toEqual([]);
		expect(fs.readdirSync(workspacesDir(cwd))).toEqual([".gitignore"]);
	});

	it("keeps protected stores closed under broad grants, nested projects and environment temp overrides", async () => {
		const store = workspacesDir(cwd);
		const own = path.join(store, "own");
		const other = path.join(store, "peer");
		fs.mkdirSync(own, { recursive: true });
		fs.mkdirSync(other);
		vi.stubEnv("TMPDIR", other);
		cwd = own;
		const guard = resolver();
		await guard.allow(root, "project");
		await expect(guard.allow(other, "session")).rejects.toThrow(/protected/);
		const permit = await guard.authorize(bash());
		expect(permit.policy.readOnly).toContain(store);
		expect(permit.policy.writableDirectories).toContain(own);
		expect(permit.policy.writableDirectories).not.toContain(other);
		expect(profileAllows(permit.policy, path.join(own, "x"))).toBe(true);
		for (const file of ["peer/x", ".recovery/copy"]) expect(profileAllows(permit.policy, path.join(store, file)), file).toBe(false);
	});

	it("does not use a linked policy or write through a linked workspace .gitignore", async () => {
		const guard = resolver();
		const store = workspacesDir(cwd);
		fs.mkdirSync(store, { recursive: true });
		const file = path.join(outside, "untouched");
		fs.writeFileSync(file, "{}");
		fs.symlinkSync(file, policyFilePath(cwd));
		await expect(guard.authorize(bash())).rejects.toThrow(/policy/);
		fs.unlinkSync(policyFilePath(cwd));
		fs.symlinkSync(file, path.join(store, ".gitignore"));
		await expect(guard.authorize(bash())).rejects.toThrow(/gitignore/);
		expect(fs.readFileSync(file, "utf8")).toBe("{}");
	});

	it("keeps Workspace state read-only and holds the caller's workspaces through launch", async () => {
		const guard = resolver();
		const store = workspacesDir(cwd);
		const workspace = await own("side");
		const permit = await guard.authorize(bash());
		expect(permit.policy.readOnly).toContain(store);
		expect(permit.policy.fixed).toEqual(expect.arrayContaining([cwd, path.dirname(store), store, workspace]));
		expect(profileAllows(permit.policy, path.join(workspace, "build"))).toBe(true);
		for (const file of [
			policyFilePath(cwd), registryFilePath(cwd), registryLockFilePath(cwd),
			...[".gitignore", ".recovery/id/files/f", "unowned/f"].map((name) => path.join(store, name)),
		]) expect(profileAllows(permit.policy, file), file).toBe(false);
		let hold: GroupHold | undefined;
		expect(await permit.commit((group) => {
			expect(fs.existsSync(registryLockFilePath(cwd))).toBe(true);
			hold = group;
			return 42;
		})).toBe(42);
		await expect(permit.commit(() => 1)).rejects.toThrow(/consumed/);
		expect(hold).toBeDefined();
		await hold!.finish("not-started");
		expect((await resolver([peer]).authorize(bash())).policy.writableDirectories).not.toContain(workspace);
	});

	it("launches with no writable workspaces while GC holds the lock, and still rejects a revoked approval", async () => {
		const guard = resolver();
		await guard.allow(outside, "project");
		let acquired!: () => void, release!: () => void;
		const inLock = new Promise<void>((resolve) => { acquired = resolve; });
		const unblock = new Promise<void>((resolve) => { release = resolve; });
		const lock = withRegistryLock(cwd, async () => { acquired(); await unblock; });
		await inLock;
		try {
			const permit = await guard.authorize(bash("true"));
			expect(permit.policy.readOnly).toContain(workspacesDir(cwd));
			expect(await permit.commit((hold) => {
				expect(hold).toBeUndefined();
				expect(fs.existsSync(registryLockFilePath(cwd))).toBe(true);
				return 42;
			})).toBe(42);
			const stale = await guard.authorize(bash("true"));
			fs.writeFileSync(policyFilePath(cwd), "{}");
			const spawn = vi.fn();
			await expect(stale.commit(spawn)).rejects.toThrow(/changed/);
			expect(spawn).not.toHaveBeenCalled();
			expect(await readRegistry(cwd)).toEqual([]);
		} finally {
			release();
			await lock;
		}
	});

	it("never adds newly acquired roots to a prepared read-only workspace policy", async () => {
		const guard = resolver();
		const permit = await guard.authorize(bash("true"));
		const root = await own("new");
		const later = await guard.authorize(bash("true"));
		expect(later.policy.writableDirectories).toContain(root);
		await permit.commit((hold) => {
			expect(hold).toBeUndefined();
			expect(permit.policy.writableDirectories).not.toContain(root);
			expect(permit.policy.readOnly).toContain(workspacesDir(cwd));
		});
	});

	it("rereads disk after the final lock wait and refuses changed inputs, bindings and directory identities", async () => {
		let valid = true;
		const guard = resolver([current], false, () => { if (!valid) throw new Error("Inactive"); });
		await own("owned");
		await guard.allow(outside, "project");
		const permit = await guard.authorize(bash());
		const spawn = vi.fn();
		let acquired!: () => void, release!: () => void;
		const inLock = new Promise<void>((resolve) => { acquired = resolve; });
		const unblock = new Promise<void>((resolve) => { release = resolve; });
		const lock = withRegistryLock(cwd, async () => {
			acquired();
			await unblock;
			fs.writeFileSync(policyFilePath(cwd), "{}");
		});
		await inLock;
		const commit = permit.commit(spawn);
		release();
		await lock;
		await expect(commit).rejects.toThrow(/changed/);
		const op = bash();
		const changed = await guard.authorize(op);
		op.command = "pwd";
		await expect(changed.commit(spawn)).rejects.toThrow(/changed/);
		await guard.allow(outside, "session");
		const replaced = await guard.authorize(bash());
		fs.renameSync(outside, `${outside}-old`);
		fs.mkdirSync(outside);
		await expect(replaced.commit(spawn)).rejects.toThrow(/changed/);
		const stale = await guard.authorize(bash());
		valid = false;
		await expect(stale.commit(spawn)).rejects.toThrow(/Inactive/);
		expect(spawn).not.toHaveBeenCalled();
	});
});

function git(dir: string, ...args: string[]) {
	return execFileSync("git", ["-C", dir, ...args], {
		env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" }, encoding: "utf8", stdio: "pipe",
	});
}
function initGit() {
	git(cwd, "init", "-q");
	git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "base", "--allow-empty");
}

describe("verified Git worktrees", () => {
	it("keeps a linked side checkout's pointer read-only and its root in place, and rechecks its registration", async () => {
		initGit();
		const guard = resolver();
		const side = await own("side");
		git(cwd, "worktree", "add", "--detach", side);
		const admin = git(side, "rev-parse", "--absolute-git-dir").trim();
		const permit = await guard.authorize(bash());
		expect(permit.policy.writableDirectories).toEqual(expect.arrayContaining([side, admin, path.join(cwd, ".git")]));
		expect(permit.policy.readOnly).toContain(path.join(side, ".git"));
		expect(permit.policy.fixed).toEqual(expect.arrayContaining([side, path.join(side, ".git"), admin, path.join(cwd, ".git")]));
		fs.writeFileSync(path.join(admin, "gitdir"), path.join(outside, ".git"));
		await expect(permit.commit(() => 1)).rejects.toThrow();
	});

	it("names the workspace to release after a command deleted its contents", async () => {
		initGit();
		const guard = resolver();
		const side = await own("side");
		git(cwd, "clone", "-q", ".", side);
		await guard.authorize(bash());
		// `rm -rf` under the profile leaves only the fixed directories.
		fs.rmSync(path.join(side, ".git"), { recursive: true });
		fs.mkdirSync(path.join(side, ".git"));
		await expect(guard.authorize(bash())).rejects.toThrow(`workspace "${side}". If a command deleted its contents, release it`);
		await releaseWorkspace(cwd, "side", undefined, undefined, { sessionId: current.id, owner: current.owner });
		expect((await guard.authorize(bash())).policy.writableDirectories).not.toContain(side);
	});

	it("protects Herder peers and the main checkout's workspace store even under shared temp", async () => {
		initGit();
		const store = workspacesDir(cwd);
		const common = path.join(cwd, ".git");
		const herder = path.join(common, "herder");
		const slot = path.join(herder, "worktrees", "run", "slot");
		fs.mkdirSync(store, { recursive: true });
		git(cwd, "worktree", "add", "--detach", slot);
		cwd = slot;
		const guard = resolver();
		const { policy } = await guard.authorize(bash());
		expect(policy.readOnly).toEqual(expect.arrayContaining([store, herder, path.join(slot, ".git")]));
		expect(policy.writableDirectories).toEqual(expect.arrayContaining([slot, common]));
		for (const file of [path.join(slot, "../peer/secret"), path.join(store, "other/file")]) expect(profileAllows(policy, file), file).toBe(false);
	});

	it("does not turn external approvals or copied pointers into implicit Git grants", async () => {
		initGit();
		git(cwd, "worktree", "add", "--detach", outside);
		const original = cwd;
		cwd = path.join(root, "ordinary");
		fs.mkdirSync(cwd);
		const guard = resolver();
		await guard.allow(outside, "project");
		const { policy } = await guard.authorize(bash());
		expect(policy.writableDirectories).not.toContain(path.join(original, ".git"));
		expect(policy.readOnly).toEqual(expect.arrayContaining([path.join(outside, ".git"), path.join(original, ".git")]));
		expect(profileAllows(policy, path.join(outside, ".git"))).toBe(false);
		fs.copyFileSync(path.join(outside, ".git"), path.join(cwd, ".git"));
		await expect(guard.authorize(bash())).rejects.toThrow(/does not match/);
	});
});
