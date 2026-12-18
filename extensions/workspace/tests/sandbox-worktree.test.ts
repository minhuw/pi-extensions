import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepare } from "../../processes/src/sandbox/backend.ts";
import { allowProjectPath, denyProjectPath, policyFilePath, workspacesDir } from "../policy.ts";
import { withRegistryLock } from "../registry.ts";
import { inspectApproval } from "../sandbox-grants.ts";
import { createSandboxPolicy, effectiveProjectGrants, type SandboxGrant } from "../sandbox-policy.ts";

let root: string, main: string, common: string, outside: string;
let env: NodeJS.ProcessEnv;

function git(cwd: string, ...args: string[]) {
	return execFileSync("git", ["-C", cwd, ...args], { env, encoding: "utf8", stdio: "pipe" }).trimEnd();
}

function checkout(kind: "main" | "linked" | "herder") {
	if (kind === "main") return main;
	const dir = kind === "linked" ? path.join(workspacesDir(main), "linked") : path.join(common, "herder/worktrees/run/slot");
	git(main, "worktree", "add", "--detach", dir);
	return dir;
}

function session(root: string, id = root) {
	return { id, root, owner: `owner-${id}`, grants: new Map<string, SandboxGrant>() };
}

function resolver(caller: ReturnType<typeof session>, ...parents: ReturnType<typeof session>[]) {
	const chain = [caller, ...parents];
	return createSandboxPolicy({
		ctx: { cwd: caller.root } as ExtensionContext, owner: caller.owner, sessions: () => chain,
		activeSessionIds: new Set(chain.map(({ id }) => id)), interactive: () => false, assertCurrent() {},
	});
}

const bash = (cwd: string, command = "sh script.sh") => ({ kind: "bash" as const, command, cwd });

beforeEach(() => {
	root = fs.realpathSync.native(fs.mkdtempSync("/tmp/pi-sandbox-worktree-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", path.join(root, "agent"));
	env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "C" };
	main = path.join(root, "main");
	common = path.join(main, ".git");
	outside = path.join(root, "reports");
	fs.mkdirSync(outside);
	fs.mkdirSync(path.join(main, "sub"), { recursive: true });
	git(main, "init", "-q");
	for (const value of ["original", "kept"]) {
		fs.writeFileSync(path.join(main, "sentinel"), value);
		fs.writeFileSync(path.join(main, "sub/tracked"), value);
		git(main, "add", "sentinel", "sub/tracked");
		git(main, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", value);
	}
});

afterEach(() => {
	vi.unstubAllEnvs();
	fs.rmSync(root, { recursive: true, force: true });
});

describe("worktree project approvals", () => {
	it.each(["linked", "herder"] as const)("shares only current typed approvals with a verified %s child and rechecks after waiting", async (kind) => {
		const parent = session(main);
		const child = session(checkout(kind));
		const guard = resolver(child, parent);
		const target = bash(child.root, `touch ${outside}/output`);
		await allowProjectPath(main, outside);
		await expect(guard.check(target)).rejects.toThrow(/workspace allow/);
		await resolver(parent).allow(outside, "project");
		expect(effectiveProjectGrants(child.root, [child, parent])).toEqual([inspectApproval(outside)]);
		await guard.check(target);
		await guard.authorize(bash(child.root, "mkdir .pi/workspaces/owned"));
		const permit = await guard.authorize(bash(child.root));
		expect(permit.policy.writableDirectories).toContain(outside);
		expect(fs.existsSync(policyFilePath(child.root))).toBe(false);
		expect(child.grants.size + parent.grants.size).toBe(0);
		await expect(resolver(child).check(target)).rejects.toThrow(/workspace allow/);

		const spawn = vi.fn();
		let entered!: () => void, release!: () => void;
		const acquired = new Promise<void>((resolve) => { entered = resolve; });
		const unblock = new Promise<void>((resolve) => { release = resolve; });
		const lock = withRegistryLock(child.root, async () => {
			entered();
			await unblock;
			await denyProjectPath(main, outside);
		});
		await acquired;
		const committed = permit.commit(spawn);
		release();
		await lock;
		await expect(committed).rejects.toThrow(/changed/);
		expect(spawn).not.toHaveBeenCalled();
		expect(effectiveProjectGrants(child.root, [child, parent])).toEqual([]);
		await expect(guard.authorize(target)).rejects.toThrow(/workspace allow/);
	});

	it("stops at a different project or scratch cwd, and preserves independently approved session entries", async () => {
		const parent = session(main);
		const child = session(checkout("linked"));
		const unrelated = session(path.join(root, "other"));
		fs.mkdirSync(unrelated.root);
		git(unrelated.root, "init", "-q");
		await resolver(parent).allow(outside, "project");
		expect(await resolver(unrelated, parent).paths()).toEqual([]);
		expect(await resolver(child, unrelated, parent).paths()).toEqual([]);
		expect(await resolver(session(path.join(main, "sub")), parent).paths()).toEqual([]);
		const grandchild = session(checkout("herder"));
		const guard = resolver(grandchild, child, parent);
		expect(await guard.paths()).toEqual([outside]);
		await resolver(parent).allow(outside, "session");
		await denyProjectPath(main, outside);
		expect(await guard.paths()).toEqual([outside]);
		await resolver(parent).deny(outside);
		expect(await guard.paths()).toEqual([]);
	});

	it("protects a linked parent's policy even when shared temp or a broad grant covers its store", async () => {
		const parent = session(path.join(root, "external-linked"));
		git(main, "worktree", "add", "--detach", parent.root);
		await resolver(parent).allow(root, "project");
		const child = session(checkout("herder"));
		const guard = resolver(child, parent);
		const { policy } = await guard.authorize(bash(child.root));
		expect(policy.readOnly).toContain(workspacesDir(parent.root));
		expect(policy.fixed).toContain(path.join(parent.root, ".pi"));
		await expect(guard.check(bash(child.root, `touch ${policyFilePath(parent.root)}`))).rejects.toThrow(/protected/);
	});

	it.each(["linked", "herder"] as const)("allows a verified %s slot and its own common directory within an outer workspace", async (kind) => {
		const outer = workspacesDir(root);
		fs.mkdirSync(outer, { recursive: true });
		const slot = path.join(outer, "project");
		fs.renameSync(main, slot);
		main = slot;
		common = path.join(main, ".git");
		const child = session(checkout(kind));
		const guard = resolver(child, session(main));
		const { policy } = await guard.authorize(bash(child.root));
		expect(policy.writableDirectories).toEqual(expect.arrayContaining([child.root, common]));
		expect(policy.writableDirectories).not.toContain(main);
		expect(policy.readOnly).toContain(outer);
		await expect(guard.check(bash(child.root, `touch ${outer}/peer/file`))).rejects.toThrow(/protected/);
	});

	it("rejects a stale grant, a replaced parent registration, and a copied pointer", async () => {
		const parent = session(checkout("linked"));
		const child = session(checkout("herder"));
		const guard = resolver(child, parent);
		await resolver(parent).allow(outside, "project");
		const permit = await guard.authorize(bash(child.root));
		const pointer = path.join(parent.root, ".git");
		fs.renameSync(pointer, `${pointer}.old`);
		fs.copyFileSync(`${pointer}.old`, pointer);
		const spawn = vi.fn();
		await expect(permit.commit(spawn)).rejects.toThrow(/changed/);
		expect(spawn).not.toHaveBeenCalled();
		fs.renameSync(outside, `${outside}-old`);
		fs.mkdirSync(outside);
		expect(effectiveProjectGrants(child.root, [child, parent])).toEqual([]);
		fs.copyFileSync(pointer, path.join(child.root, ".git"));
		expect(() => effectiveProjectGrants(child.root, [child, parent])).toThrow(/does not match/);
	});
});

describe("secondary native protections", () => {
	it("keeps missing stores in the static guard, preserves empty worktrees and rechecks presence at launch", async () => {
		const guard = resolver(session(main));
		const store = workspacesDir(main);
		const nested = path.join(store, "owned/.pi/workspaces");
		const herder = path.join(common, "herder");
		const fresh = await guard.authorize(bash(main, "mkdir .pi/workspaces/owned"));
		expect(fresh.policy.readOnly).toContain(store);
		expect(fresh.policy.fixed).toEqual(expect.arrayContaining([store, path.dirname(store)]));
		expect(fs.readdirSync(path.join(store, "owned"))).toEqual([]);
		expect(fs.existsSync(herder)).toBe(false);
		for (const target of [herder, nested]) {
			expect(fresh.policy.readOnly.includes(target)).toBe(process.platform !== "linux");
			await expect(guard.check(bash(main, `mkdir -p ${target}`))).rejects.toThrow(/protected|nested/);
		}
		if (process.platform === "linux") {
			for (const target of Object.values(fresh.policy).flat()) expect(fs.existsSync(target), target).toBe(true);
		}
		const spawn = vi.fn();
		fs.mkdirSync(nested, { recursive: true });
		await expect(fresh.commit(spawn)).rejects.toThrow(/changed/);
		const present = await guard.authorize(bash(main));
		expect(present.policy.readOnly).toContain(nested);
		expect(present.policy.fixed).toContain(path.dirname(nested));
		fs.mkdirSync(herder);
		await expect(present.commit(spawn)).rejects.toThrow(/changed/);
		const both = await guard.authorize(bash(main));
		expect(both.policy.readOnly).toEqual(expect.arrayContaining([herder, nested]));
		fs.rmdirSync(herder);
		await expect(both.commit(spawn)).rejects.toThrow(/changed/);
		expect(spawn).not.toHaveBeenCalled();
	});

	it("refuses linked or non-directory secondary protections even inside shared temp", async () => {
		const guard = resolver(session(main));
		const owned = path.join(workspacesDir(main), "owned");
		await guard.authorize(bash(main, "mkdir .pi/workspaces/owned"));
		for (const dir of [path.join(common, "herder"), path.join(owned, ".pi"), workspacesDir(owned)]) {
			fs.mkdirSync(path.dirname(dir), { recursive: true });
			fs.symlinkSync(outside, dir);
			await expect(guard.authorize(bash(main))).rejects.toThrow(/real directory/);
			fs.unlinkSync(dir);
			fs.writeFileSync(dir, "unsafe");
			await expect(guard.authorize(bash(main))).rejects.toThrow(/real directory/);
			fs.unlinkSync(dir);
		}
	});
});

describe("starting below the Git top", () => {
	it.each(["main", "linked", "herder"] as const)("keeps the %s checkout and Git metadata closed under shared temp and broad grants", async (kind) => {
		const top = checkout(kind);
		const cwd = path.join(top, "sub");
		const admin = git(top, "rev-parse", "--absolute-git-dir");
		const guard = resolver(session(cwd));
		fs.mkdirSync(workspacesDir(top), { recursive: true });
		await guard.allow(root, "project");
		const { policy } = await guard.authorize(bash(cwd, "touch here"));
		expect(policy.readOnly).toEqual(expect.arrayContaining([top, common, admin, workspacesDir(top)]));
		expect(policy.fixed).toContain(path.join(top, ".pi"));
		expect(policy.readOnly.includes(path.join(common, "herder"))).toBe(kind === "herder" || process.platform !== "linux");
		expect(policy.writableDirectories).toEqual(expect.arrayContaining([cwd, root, fs.realpathSync.native("/tmp")]));
		for (const dir of [common, admin, top]) expect(policy.writableDirectories).not.toContain(dir);
		for (const target of ["../sentinel", `${admin}/index.lock`, `${common}/config`]) {
			await expect(guard.check(bash(cwd, `touch ${target}`))).rejects.toThrow(/protected.*workspace allow/);
		}
		await expect(guard.allow(admin, "session")).rejects.toThrow(/protected/);
		await guard.allow(top, "session");
		const approved = await guard.authorize(bash(cwd, "touch ../sentinel"));
		expect(approved.policy.writableDirectories).toEqual(expect.arrayContaining([top, admin, common]));
		expect(approved.policy.readOnly).toContain(workspacesDir(top));
		await expect(guard.check(bash(cwd, "touch ../.pi/workspaces/policy.json"))).rejects.toThrow(/protected/);
		if (kind !== "main") expect(approved.policy.readOnly).toContain(path.join(top, ".git"));
		if (kind !== "herder") expect(fs.existsSync(path.join(common, "herder"))).toBe(false);
		await guard.deny(top);
		await expect(approved.commit(() => 1)).rejects.toThrow(/protected|changed/);
	});

	it("does not reopen the parent common directory through an owned linked workspace", async () => {
		const cwd = path.join(main, "sub");
		const guard = resolver(session(cwd));
		const nested = path.join(workspacesDir(cwd), "owned");
		await guard.authorize(bash(cwd, "mkdir .pi/workspaces/owned"));
		git(main, "worktree", "add", "--detach", nested);
		const { policy } = await guard.authorize(bash(cwd, "touch .pi/workspaces/owned/out"));
		expect(policy.writableDirectories).toContain(nested);
		expect(policy.writableDirectories).not.toContain(common);
		expect(policy.writableDirectories).not.toContain(git(nested, "rev-parse", "--absolute-git-dir"));
		expect(policy.readOnly).toContain(path.join(nested, ".git"));
		expect(fs.existsSync(workspacesDir(nested))).toBe(false);
	});

	it.runIf(process.platform === "darwin" && process.env.PI_SANDBOX !== "seatbelt").each(["main", "linked", "herder"] as const)(
		"preserves HEAD, index and tracked files on a real %s reset until the full checkout is approved", async (kind) => {
			const top = checkout(kind);
			const cwd = path.join(top, "sub");
			const admin = git(top, "rev-parse", "--absolute-git-dir");
			const guard = resolver(session(cwd));
			await guard.allow(root, "project");
			async function run(command: string) {
				const permit = await guard.authorize(bash(cwd, command));
				const launch = prepare(permit.policy, { file: "/bin/sh", args: ["-ec", command], env });
				return permit.commit(() => spawnSync(launch.file, launch.args, { cwd, env: launch.env, encoding: "utf8", timeout: 5000 }));
			}
			const snapshot = () => ({
				head: git(top, "rev-parse", "HEAD"), index: fs.readFileSync(path.join(admin, "index")),
				outside: fs.readFileSync(path.join(top, "sentinel"), "utf8"), inside: fs.readFileSync(path.join(cwd, "tracked"), "utf8"),
			});
			const before = snapshot();
			const previous = git(top, "rev-parse", "HEAD~1");
			const command = "git reset --hard HEAD~1";
			expect(await run("touch local")).toMatchObject({ status: 0 });
			expect(await run(command)).toMatchObject({ status: 128, stderr: expect.stringMatching(/index\.lock.*(not permitted|denied)/i) });
			expect(snapshot()).toEqual(before);
			await guard.allow(top, "project");
			expect(await run(command)).toMatchObject({ status: 0 });
			expect(snapshot()).toMatchObject({ head: previous, outside: "original", inside: "original" });
		},
	);
});
