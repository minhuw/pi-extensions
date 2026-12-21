import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { workspacesDir } from "../policy.ts";
import { createSandboxPolicy, type SandboxGrant } from "../sandbox-policy.ts";

let root: string, library: string, main: string, common: string, sub: string, modules: string, admin: string;

function git(cwd: string, ...args: string[]) {
	return execFileSync("git", ["-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "protocol.file.allow=always", ...args], {
		env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "C" }, encoding: "utf8", stdio: "pipe",
	}).trimEnd();
}

function repository(dir: string) {
	fs.mkdirSync(path.join(dir, "src"), { recursive: true });
	git(dir, "init", "-q");
	fs.writeFileSync(path.join(dir, "src/tracked"), "original");
	git(dir, "add", ".");
	git(dir, "commit", "-qm", "base");
	return dir;
}

function separate() {
	const dir = path.join(root, "separate");
	const metadata = path.join(root, "metadata");
	fs.mkdirSync(path.join(dir, "src"), { recursive: true });
	git(root, "init", "-q", "--separate-git-dir", metadata, dir);
	return { dir, metadata };
}

function session(root: string) {
	return { id: root, root, owner: `owner-${root}`, grants: new Map<string, SandboxGrant>() };
}

function resolver(caller: ReturnType<typeof session>, ...parents: ReturnType<typeof session>[]) {
	const chain = [caller, ...parents];
	return createSandboxPolicy({
		ctx: { cwd: caller.root } as ExtensionContext, owner: caller.owner, sessions: () => chain,
		activeSessionIds: new Set(chain.map(({ id }) => id)), interactive: () => false, assertCurrent() {},
	});
}

const bash = (cwd: string, command = "true") => ({ kind: "bash" as const, command, cwd });

beforeEach(() => {
	root = fs.realpathSync.native(fs.mkdtempSync("/tmp/pi-sandbox-submodule-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", path.join(root, "agent"));
	library = repository(path.join(root, "library"));
	main = repository(path.join(root, "main"));
	common = path.join(main, ".git");
	modules = path.join(common, "modules/mods");
	for (const name of ["sub", "sibling"]) git(main, "submodule", "--quiet", "add", library, `mods/${name}`);
	git(main, "commit", "-qm", "submodules");
	sub = path.join(main, "mods/sub");
	admin = path.join(modules, "sub");
});

afterEach(() => {
	vi.unstubAllEnvs();
	fs.rmSync(root, { recursive: true, force: true });
});

describe("submodule checkouts", () => {
	it("opens only the submodule's own metadata at its root", async () => {
		const guard = resolver(session(sub));
		const permit = await guard.authorize(bash(sub));
		expect(permit.policy.writableDirectories).toEqual(expect.arrayContaining([sub, admin]));
		expect(permit.policy.readOnly).toContain(path.join(sub, ".git"));
		expect(permit.policy.readOnly).not.toContain(admin);
		for (const dir of [main, common, modules, path.join(modules, "sibling")]) expect(permit.policy.writableDirectories).not.toContain(dir);
		await guard.check(bash(sub, `touch src/new ${admin}/index.lock`));
		for (const file of ["HEAD", "config", "modules/mods/sibling/HEAD"]) {
			await expect(guard.check(bash(sub, `touch ${common}/${file}`)), file).rejects.toThrow(/workspace allow/);
		}
		await expect(guard.check(bash(sub, "touch .git"))).rejects.toThrow(/protected/);
		expect(await permit.commit(() => 42)).toBe(42);
	});

	it("keeps superproject metadata closed when its directory is approved", async () => {
		const guard = resolver(session(sub));
		await guard.allow(main, "session");
		const { policy } = await guard.authorize(bash(sub, `touch ../../out ${admin}/index.lock`));
		expect(policy.writableDirectories).toEqual(expect.arrayContaining([main, sub, admin]));
		expect(policy.readOnly).toContain(common);
		for (const file of ["HEAD", "modules/mods/sibling/HEAD"]) {
			await expect(guard.check(bash(sub, `touch ${common}/${file}`)), file).rejects.toThrow(/protected/);
		}
	});

	it("keeps the checkout and its metadata closed below the root until the checkout is approved", async () => {
		const cwd = path.join(sub, "src");
		const guard = resolver(session(cwd));
		const { policy } = await guard.authorize(bash(cwd, "touch here"));
		expect(policy.readOnly).toEqual(expect.arrayContaining([sub, admin]));
		expect(policy.writableDirectories).toContain(cwd);
		for (const dir of [sub, admin, common]) expect(policy.writableDirectories).not.toContain(dir);
		await expect(guard.check(bash(cwd, `touch ${admin}/index.lock`))).rejects.toThrow(/protected.*workspace allow/);
		await guard.allow(sub, "session");
		const approved = await guard.authorize(bash(cwd, `touch ../new ${admin}/index.lock`));
		expect(approved.policy.writableDirectories).toEqual(expect.arrayContaining([sub, admin]));
		expect(approved.policy.writableDirectories).not.toContain(common);
		expect(approved.policy.readOnly).toContain(path.join(sub, ".git"));
	});

	it("rechecks the recorded checkout at launch", async () => {
		const guard = resolver(session(sub));
		const permit = await guard.authorize(bash(sub));
		git(sub, "config", "core.worktree", path.join(main, "mods/sibling"));
		const spawn = vi.fn();
		await expect(permit.commit(spawn)).rejects.toThrow(/changed/);
		expect(spawn).not.toHaveBeenCalled();
		const { policy } = await guard.authorize(bash(sub));
		expect(policy.writableDirectories).not.toContain(admin);
		expect(policy.readOnly).toContain(admin);
	});

	it("covers only the files of an approved submodule in another project", async () => {
		const cwd = path.join(root, "ordinary");
		fs.mkdirSync(cwd);
		const guard = resolver(session(cwd));
		await guard.allow(sub, "project");
		const { policy } = await guard.authorize(bash(cwd, `touch ${sub}/src/new`));
		expect(policy.writableDirectories).toContain(sub);
		for (const dir of [admin, common]) expect(policy.writableDirectories).not.toContain(dir);
		expect(policy.readOnly).toEqual(expect.arrayContaining([admin, path.join(sub, ".git")]));
		for (const file of [path.join(admin, "HEAD"), path.join(sub, ".git")]) {
			await expect(guard.check(bash(cwd, `touch ${file}`)), file).rejects.toThrow(/protected/);
		}
	});

	it("shares project approvals with its linked worktrees, not with its superproject or a copied pointer", async () => {
		const outside = path.join(root, "reports");
		const linked = path.join(root, "linked");
		const copy = path.join(root, "copy");
		fs.mkdirSync(outside);
		fs.mkdirSync(copy);
		git(sub, "worktree", "add", "--detach", linked);
		fs.writeFileSync(path.join(copy, ".git"), `gitdir: ${admin}\n`);
		await resolver(session(sub)).allow(outside, "project");
		expect(await resolver(session(linked), session(sub)).paths()).toEqual([outside]);
		expect(await resolver(session(main), session(sub)).paths()).toEqual([]);
		expect(await resolver(session(copy), session(sub)).paths()).toEqual([]);
		await resolver(session(main)).allow(library, "project");
		expect(await resolver(session(sub), session(main)).paths()).toEqual([outside]);
	});

	it("opens its metadata inside an outer workspace and a Herder worktree, never their peers", async () => {
		const store = workspacesDir(root);
		const outer = path.join(store, "project");
		const slot = path.join(outer, ".git/herder/worktrees/run/slot");
		fs.mkdirSync(store, { recursive: true });
		git(root, "clone", "-q", "--recurse-submodules", main, outer);
		git(outer, "worktree", "add", "--detach", slot);
		git(slot, "submodule", "--quiet", "update", "--init");
		for (const top of [outer, slot]) {
			const cwd = path.join(top, "mods/sub");
			const own = git(cwd, "rev-parse", "--absolute-git-dir");
			const guard = resolver(session(cwd));
			const { policy } = await guard.authorize(bash(cwd, `touch src/new ${own}/index.lock`));
			expect(policy.writableDirectories).toEqual(expect.arrayContaining([cwd, own]));
			expect(policy.writableDirectories).not.toContain(path.join(outer, ".git"));
			expect(policy.readOnly).toContain(store);
			if (top === slot) expect(policy.readOnly).toContain(path.join(outer, ".git/herder"));
			for (const file of [path.join(store, "peer/file"), path.join(outer, ".git/HEAD"), path.join(slot, "../peer/file")]) {
				await expect(guard.check(bash(cwd, `touch ${file}`)), file).rejects.toThrow(/protected/);
			}
		}
	});
});

describe("unverified standalone metadata", () => {
	it("launches in a separate-git-dir checkout but keeps its metadata read-only until it names the checkout", async () => {
		const { dir, metadata } = separate();
		const guard = resolver(session(dir));
		await guard.allow(root, "project");
		const permit = await guard.authorize(bash(dir, "mkdir -p build && touch src/new"));
		expect(permit.policy.writableDirectories).toContain(dir);
		expect(permit.policy.writableDirectories).not.toContain(metadata);
		expect(permit.policy.readOnly).toEqual(expect.arrayContaining([metadata, path.join(dir, ".git")]));
		expect(permit.policy.readOnly).not.toContain(dir);
		expect(await permit.commit(() => 42)).toBe(42);
		await expect(guard.check(bash(dir, `touch ${metadata}/index.lock`))).rejects.toThrow(/protected/);
		await expect(guard.allow(metadata, "session")).rejects.toThrow(/protected/);

		const below = path.join(dir, "src");
		const nested = resolver(session(below));
		await nested.allow(dir, "session");
		const { policy } = await nested.authorize(bash(below, "touch ../new"));
		expect(policy.writableDirectories).toEqual(expect.arrayContaining([below, dir]));
		expect(policy.readOnly).toContain(metadata);

		git(dir, "config", "core.worktree", dir);
		const verified = await guard.authorize(bash(dir, `touch ${metadata}/index.lock`));
		expect(verified.policy.writableDirectories).toContain(metadata);
		expect(verified.policy.readOnly).not.toContain(metadata);
	});

	it("grants no write access through a forged pointer to another repository", async () => {
		const forged = path.join(root, "forged");
		fs.mkdirSync(forged);
		const guard = resolver(session(forged));
		for (const target of [path.join(library, ".git"), admin]) {
			fs.writeFileSync(path.join(forged, ".git"), `gitdir: ${target}\n`);
			const { policy } = await guard.authorize(bash(forged, "touch here"));
			expect(policy.writableDirectories).toContain(forged);
			expect(policy.writableDirectories).not.toContain(target);
			expect(policy.readOnly).toContain(target);
			await expect(guard.check(bash(forged, `touch ${target}/HEAD`)), target).rejects.toThrow(/protected/);
		}
		fs.rmSync(path.join(library, ".git/objects"), { recursive: true });
		fs.writeFileSync(path.join(forged, ".git"), `gitdir: ${library}/.git\n`);
		await expect(guard.authorize(bash(forged))).rejects.toThrow();
	});

	it("does not close this checkout's metadata or open a peer workspace through a side workspace pointer", async () => {
		const store = workspacesDir(sub);
		const side = path.join(store, "side");
		const guard = resolver(session(sub));
		await guard.authorize(bash(sub, "mkdir .pi/workspaces/side"));
		fs.writeFileSync(path.join(side, ".git"), `gitdir: ${admin}\n`);
		const { policy } = await guard.authorize(bash(sub, "touch .pi/workspaces/side/out"));
		expect(policy.writableDirectories).toEqual(expect.arrayContaining([admin, side]));
		expect(policy.readOnly).not.toContain(admin);

		const peer = path.join(store, "peer");
		fs.rmSync(path.join(side, ".git"));
		git(root, "init", "-q", "--separate-git-dir", peer, side);
		git(side, "config", "core.worktree", side);
		const owned = await guard.authorize(bash(sub, "touch .pi/workspaces/side/out"));
		expect(owned.policy.writableDirectories).toContain(side);
		expect(owned.policy.writableDirectories).not.toContain(peer);
		expect(owned.policy.readOnly).toContain(store);
	});

	it("rejects a Herder worktree whose pointer skips its registration", async () => {
		const slot = path.join(common, "herder/worktrees/run/slot");
		fs.mkdirSync(slot, { recursive: true });
		fs.writeFileSync(path.join(slot, ".git"), `gitdir: ${common}\n`);
		await expect(resolver(session(slot)).authorize(bash(slot))).rejects.toThrow(/Unverified Herder worktree/);
	});
});
