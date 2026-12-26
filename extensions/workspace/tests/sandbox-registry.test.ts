import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GroupHold } from "../../sandbox-contract.ts";
import { releaseAndCollectWorkspace, runWorkspaceGc } from "../gc.ts";
import * as policy from "../policy.ts";
import {
	directoryIdentity, heldWorkspaceNames, isPidAlive, markSessionWorkspacesClosed, outsideRegistryLock, projectsIndexFilePath,
	readRegistry, readRegistryState, recordWorkspaceSweep, registryFilePath, registryLockFilePath,
	setWorkspacePin, syncWorkspaces, touchWorkspace, withRegistryLock, WorkspaceQuotaError, writeRegistry,
} from "../registry.ts";
import {
	authorizedWorkspaceRoots, commitWorkspaceLaunch, reopenOwnedWorkspaces, touchAuthorizedWorkspace, WorkspaceClaimRequiredError,
	type WorkspaceAccess, type WorkspaceRoots,
} from "../sandbox-registry.ts";
import { backdate } from "./support/backdate.ts";

let cwd: string;
let store: string;
let activeSessionIds: Set<string>;
const parent = { id: "parent", owner: "parent-file" };
const child = { id: "child", owner: "child-file" };
const stranger = { id: "other", owner: "other-file" };
const access = (...sessions: typeof parent[]): WorkspaceAccess => ({ sessions, activeSessionIds });
const touch = (name: string, ...sessions: typeof parent[]) => touchAuthorizedWorkspace(cwd, { name, source: "guard" }, access(...sessions));
const create = (name: string) => touchAuthorizedWorkspace(cwd, { name, source: "tool", ttlMs: 0 }, access(parent));
async function register(...names: string[]) {
	for (const name of names) await touch(name, parent);
	return authorizedWorkspaceRoots(cwd, access(parent));
}
const workspace = (name: string) => path.join(store, name);
const launch = (prepared: WorkspaceRoots) => commitWorkspaceLaunch(cwd, prepared, access(parent), (hold) => hold!);
async function claim(name: string) {
	const input = { name, source: "tool" } as const;
	await expect(touchAuthorizedWorkspace(cwd, input, access(parent))).rejects.toBeInstanceOf(WorkspaceClaimRequiredError);
	return touchAuthorizedWorkspace(cwd, input, access(parent), true);
}
const release = (name: string) => releaseAndCollectWorkspace({ cwd, name, sessionId: parent.id, owner: parent.owner, activeSessionIds });

beforeEach(() => {
	cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-sandbox-registry-")));
	store = policy.workspacesDir(cwd);
	vi.stubEnv("PI_CODING_AGENT_DIR", path.join(cwd, "agent"));
	activeSessionIds = new Set([parent.id, child.id, stranger.id]);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fs.rmSync(cwd, { recursive: true, force: true });
});

describe("protected workspace authorization", () => {
	it("reads the baseline without creating state and registers only within the quota", async () => {
		expect(await authorizedWorkspaceRoots(cwd, access(parent))).toEqual({ roots: [], identities: [] });
		expect(fs.existsSync(store)).toBe(false);
		await touch("a", parent);
		expect(await touch("b", parent)).toMatchObject({ acquired: true, held: ["a", "b"], projectTotal: 2 });
		expect((await register("a", "c")).roots).toEqual(["a", "b", "c"].map(workspace));
		const entries = await readRegistry(cwd);
		for (const entry of entries) {
			expect(entry).toMatchObject({ sessionId: parent.id, owner: parent.owner, directoryId: directoryIdentity(entry.path) });
			expect(entry.managedId).toBeUndefined();
			expect(entry.disposable).toBeUndefined();
		}
		await expect(touch("d", parent)).rejects.toBeInstanceOf(WorkspaceQuotaError);
		expect(await readRegistry(cwd)).toEqual(entries);
		expect(fs.existsSync(workspace("d"))).toBe(false);
	});

	it("keeps authorized ancestor pins and leases, excluding unrelated and same-ID imported sessions", async () => {
		const original = await touchAuthorizedWorkspace(cwd, { name: "shared", source: "tool", purpose: "parent" }, access(parent));
		expect(original.entry.managedId).toBe(original.entry.directoryId);
		expect(original.entry.disposable).toBe(true);
		expect(original.entry.ttlMs).toBe(24 * 3600_000);
		await setWorkspacePin(cwd, "shared", true);
		await touch("foreign", stranger);
		const root = workspace("shared");
		const inherited = access(child, parent);
		await touch("mine", child, parent);
		expect((await authorizedWorkspaceRoots(cwd, inherited)).roots).toEqual([root, workspace("mine")]);
		const result = await touchAuthorizedWorkspace(cwd, { name: "shared", source: "tool", purpose: "changed", ttlMs: 1 }, inherited);
		expect(result).toMatchObject({ acquired: false, ownedByOther: true, held: ["mine"],
			entry: { pinned: true, owner: parent.owner, sessionId: parent.id, purpose: "parent", ttlMs: 24 * 3600_000 } });
		const copy = { ...parent, owner: "copy" };
		expect((await authorizedWorkspaceRoots(cwd, access(copy))).roots).toEqual([]);
		await expect(setWorkspacePin(cwd, "shared", false, undefined, copy.owner)).rejects.toThrow(/another session/);
		await expect(touchAuthorizedWorkspace(cwd, { name: "shared", source: "tool" }, access(copy), true)).rejects.toThrow(/pinned/);
		await setWorkspacePin(cwd, "shared", false, undefined, parent.owner);
		await expect(releaseAndCollectWorkspace({ cwd, name: "shared", sessionId: copy.id, owner: copy.owner, activeSessionIds })).rejects.toThrow(/another active/);
		await markSessionWorkspacesClosed(cwd, copy.id, undefined, undefined, copy.owner);
		expect((await register()).roots).toEqual([root]);
		await expect(touchAuthorizedWorkspace(cwd, { name: "shared", source: "tool" }, access(copy), true)).rejects.toThrow(/active/);
		activeSessionIds.delete(parent.id);
		expect((await authorizedWorkspaceRoots(cwd, inherited)).roots).toEqual([workspace("mine")]);
	});

	it("claims old roots only after explicit confirmation", async () => {
		await register("owned");
		await setWorkspacePin(cwd, "owned", true);
		const legacy = await touchWorkspace(cwd, { name: "old", sessionId: parent.id, pid: process.pid, source: "tool" });
		delete legacy.entry.disposable;
		await writeRegistry(cwd, (await readRegistry(cwd)).map((entry) => entry.name === "old" ? legacy.entry : entry));
		fs.mkdirSync(workspace("unowned"));
		const before = fs.readFileSync(registryFilePath(cwd));
		for (const name of ["old", "unowned"]) {
			await expect(register(name)).rejects.toBeInstanceOf(WorkspaceClaimRequiredError);
			await expect(touchAuthorizedWorkspace(cwd, { name, source: "guard" }, access(parent), true)).rejects.toThrow(/claim/);
		}
		expect(fs.readFileSync(registryFilePath(cwd))).toEqual(before);
		const claimed = await claim("unowned");
		expect(claimed.entry.managedId).toBeUndefined();
		expect(claimed.entry.disposable).toBeUndefined();
		expect(claimed.entry.directoryId).toBe(directoryIdentity(workspace("unowned")));
		const old = await claim("old");
		expect(old.entry.managedId).toBe(legacy.entry.managedId);
		expect(old.entry.disposable).toBeUndefined();
		await markSessionWorkspacesClosed(cwd, parent.id, undefined, undefined, parent.owner);
		expect((await register()).roots).toEqual([]);
		await expect(register("old")).rejects.toBeInstanceOf(WorkspaceClaimRequiredError);
	});

	it("does not transfer a disposal marker when a replacement is claimed", async () => {
		const { entry } = await create("replaced");
		await markSessionWorkspacesClosed(cwd, parent.id, undefined, undefined, parent.owner);
		fs.renameSync(entry.path, path.join(cwd, "previous"));
		fs.mkdirSync(entry.path);
		const claimed = await claim(entry.name);
		expect(claimed.entry.managedId).toBe(entry.managedId);
		expect(claimed.entry.directoryId).toBe(directoryIdentity(entry.path));
		expect(claimed.entry.disposable).toBeUndefined();
		expect(await release(entry.name)).toMatchObject({ removed: false, report: { status: "REVIEW", removalBlocked: true } });
		expect(fs.existsSync(entry.path)).toBe(true);
	});

	it("requires a prior check of the same claim input and caller", async () => {
		await policy.ensureWorkspacesClosure(cwd);
		fs.mkdirSync(workspace("take"));
		const input = { name: "take", source: "tool" as const, purpose: "original" };
		await expect(touchAuthorizedWorkspace(cwd, input, access(parent), true)).rejects.toThrow(/claim/);
		await expect(touchAuthorizedWorkspace(cwd, input, access(parent))).rejects.toBeInstanceOf(WorkspaceClaimRequiredError);
		await expect(touchAuthorizedWorkspace(cwd, { ...input }, access(parent), true)).rejects.toThrow(/claim/);
		await expect(touchAuthorizedWorkspace(cwd, input, access(stranger), true)).rejects.toThrow(/changed/);
		await expect(touchAuthorizedWorkspace(cwd, input, access(parent))).rejects.toBeInstanceOf(WorkspaceClaimRequiredError);
		input.purpose = "changed";
		await expect(touchAuthorizedWorkspace(cwd, input, access(parent), true)).rejects.toThrow(/changed/);
		expect(await readRegistry(cwd)).toEqual([]);
	});

	it("rejects a changed claim target, a symlink and a pre-existing directory", async () => {
		await policy.ensureWorkspacesClosure(cwd);
		const input = { name: "take", source: "tool" } as const;
		const dir = workspace("take");
		fs.mkdirSync(dir);
		await expect(touchAuthorizedWorkspace(cwd, input, access(parent))).rejects.toBeInstanceOf(WorkspaceClaimRequiredError);
		fs.renameSync(dir, workspace("original"));
		fs.mkdirSync(dir);
		await expect(touchAuthorizedWorkspace(cwd, input, access(parent), true)).rejects.toThrow(/changed/);
		fs.symlinkSync(dir, workspace("sym"));
		await expect(register("sym")).rejects.toThrow(/invalid workspace directory/);
		fs.mkdirSync(workspace("race"));
		await expect(register("race")).rejects.toBeInstanceOf(WorkspaceClaimRequiredError);
		expect(await readRegistry(cwd)).toEqual([]);
	});

	it("rechecks the complete root set and original identities at commit, including legitimate name reuse", async () => {
		const spawn = vi.fn();
		const empty = await register();
		await create("a");
		const roots = await register();
		await expect(commitWorkspaceLaunch(cwd, empty, access(parent), spawn)).rejects.toThrow(/changed/);
		expect((await release("a"))?.removed).toBe(true);
		const replacement = await register("a");
		await expect(commitWorkspaceLaunch(cwd, roots, access(parent), spawn)).rejects.toThrow(/changed/);
		await expect(commitWorkspaceLaunch(cwd, structuredClone(roots), access(parent), spawn)).rejects.toThrow(/changed/);
		fs.renameSync(workspace("a"), workspace("old"));
		fs.mkdirSync(workspace("a"));
		await expect(commitWorkspaceLaunch(cwd, replacement, access(parent), spawn)).rejects.toThrow(/changed/);
		await expect(register("a")).rejects.toThrow(/changed/);
		expect(spawn).not.toHaveBeenCalled();
	});
});

describe("resuming protected leases", () => {
	const reopen = () => reopenOwnedWorkspaces(cwd, access(parent));
	const close = () => markSessionWorkspacesClosed(cwd, parent.id, undefined, undefined, parent.owner);

	it("does not create a registry or restore ancestors, copied sessions or unknown owners", async () => {
		await reopen();
		expect(fs.existsSync(store)).toBe(false);
		await register("owned", "unknown");
		await close();
		const entries = await readRegistry(cwd);
		delete entries[1].closedAt; // Neither a close nor a known dead pid.
		await writeRegistry(cwd, entries);
		const before = await readRegistry(cwd);
		await reopenOwnedWorkspaces(cwd, access(child, parent));
		await reopenOwnedWorkspaces(cwd, access({ ...parent, owner: "copy" }));
		expect(await readRegistry(cwd)).toEqual(before);
		await touchWorkspace(cwd, { name: "legacy", source: "tool", sessionId: parent.id, pinned: true });
		await close();
		const legacy = (await readRegistry(cwd))[2];
		await reopen();
		expect((await register()).roots).toEqual([workspace("owned")]);
		const after = await readRegistry(cwd);
		expect(after[1]).toEqual(before[1]);
		expect(after[2]).toEqual({ ...legacy, pid: process.pid, pidStart: after[2].pidStart, closedAt: undefined });
		expect(after[2].owner).toBeUndefined();
	});

	it("reopens only eligible ownerless entries without granting access", async () => {
		for (const name of ["valid", "identified", "released", "other", "held", "moved", "replaced", "missing", "link", "live", "unknown"]) {
			await touchWorkspace(cwd, { name, sessionId: parent.id, pinned: true });
		}
		await close();
		const entries = await readRegistry(cwd);
		const byName = (name: string) => entries.find((entry) => entry.name === name)!;
		byName("identified").directoryId = directoryIdentity(workspace("identified"));
		byName("released").releasedAt = byName("released").closedAt;
		byName("other").sessionId = stranger.id;
		byName("held").directoryId = directoryIdentity(workspace("held"));
		byName("held").holds = [{ id: "hold", hostPid: process.pid }];
		byName("moved").path = workspace("valid");
		byName("replaced").directoryId = directoryIdentity(workspace("replaced"));
		fs.renameSync(workspace("replaced"), path.join(cwd, "old"));
		fs.mkdirSync(workspace("replaced"));
		fs.rmdirSync(workspace("missing"));
		fs.rmdirSync(workspace("link"));
		fs.symlinkSync(workspace("valid"), workspace("link"));
		delete byName("live").closedAt;
		byName("live").pid = process.ppid;
		delete byName("unknown").closedAt;
		await writeRegistry(cwd, entries);
		await reopen();
		const after = await readRegistry(cwd);
		for (const name of ["valid", "identified"]) {
			const entry = after.find((item) => item.name === name)!;
			expect(entry.pid).toBe(process.pid);
			expect(entry.closedAt).toBeUndefined();
			expect(entry.owner).toBeUndefined();
		}
		expect(after.slice(2)).toEqual(entries.slice(2));
		expect((await register()).roots).toEqual([]);
	});

	it("checks the caller after waiting for the registry lock and never reopens a deactivated session", async () => {
		await register("saved");
		await close();
		const before = await readRegistry(cwd);
		let pending!: Promise<void>;
		await withRegistryLock(cwd, async () => {
			pending = outsideRegistryLock(reopen);
			activeSessionIds.delete(parent.id);
		});
		await expect(pending).rejects.toThrow(/no longer active/);
		expect(await readRegistry(cwd)).toEqual(before);
	});

	it("requires a confirmed dead host and cannot close or claim a live foreign lease, even on a legacy pin", async () => {
		const host = spawn("/bin/sleep", ["20"], { stdio: "ignore" });
		const exit = once(host, "exit");
		try {
			await once(host, "spawn");
			await register("saved");
			const [entry] = await readRegistry(cwd);
			await writeRegistry(cwd, [{ ...entry, pid: host.pid }]);
			await touchWorkspace(cwd, { name: "old", sessionId: parent.id, pid: host.pid, pinned: true });
			const before = await readRegistry(cwd);
			await reopen();
			await close();
			expect(await readRegistry(cwd)).toEqual(before);
			for (const name of ["saved", "old"]) {
				await expect(touchAuthorizedWorkspace(cwd, { name, source: "tool" }, access(parent))).rejects.toThrow(/active/);
			}
		} finally {
			host.kill();
			await exit;
		}
		const kill = process.kill;
		const probe = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
			if (pid === host.pid) throw Object.assign(new Error("unknown owner"), { code: "EIO" });
			return kill(pid, signal);
		});
		await reopen();
		expect((await register()).roots).toEqual([]);
		probe.mockRestore();
		await reopen();
		expect((await register()).roots).toEqual([workspace("saved")]);
		expect(await claim("old")).toMatchObject({ acquired: false, held: ["saved"], entry: { pinned: true, owner: parent.owner } });
	});

	it("never revives relocated or contested grants after inventory repair", async () => {
		await register("moved", "contested", "stale");
		await close();
		const entries = await readRegistry(cwd);
		entries[0].path = path.join(cwd, "elsewhere");
		entries[2].directoryId = entries[1].directoryId;
		await writeRegistry(cwd, entries);
		await reopen();
		expect(await readRegistry(cwd)).toEqual(entries);
		await syncWorkspaces(cwd);
		await reopen();
		expect((await register()).roots).toEqual([]);
	});

	it("excludes unrelated missing and replaced roots while still rejecting explicit writes and old permits", async () => {
		await register("keep");
		await setWorkspacePin(cwd, "keep", true);
		const original = await register("gone", "swapped");
		fs.rmdirSync(workspace("gone"));
		fs.renameSync(workspace("swapped"), workspace("moved"));
		fs.mkdirSync(workspace("swapped"));
		await expect(launch(original)).rejects.toThrow(/changed/);
		const current = await register("keep");
		expect(current.roots).toEqual([workspace("keep")]);
		await (await launch(current)).finish("not-started");
		await expect(register("gone")).rejects.toThrow(/disappeared/);
		await expect(register("swapped")).rejects.toThrow(/changed/);
		await close();
		await reopen();
		expect((await register()).roots).toEqual([workspace("keep")]);
		await expect(register("moved")).rejects.toBeInstanceOf(WorkspaceClaimRequiredError);
	});

	it("keeps access, old permits, release and GC when a copy moves birthtimes back", async () => {
		for (const name of ["released", "collected"]) {
			await touchAuthorizedWorkspace(cwd, { name, source: "tool", ttlMs: 0 }, access(parent));
		}
		const prepared = await register();
		const roots = ["released", "collected"].map(workspace);
		for (const root of roots) backdate(root);
		const hold = await launch(prepared);
		// Without the sandbox, the owner can touch a root that its own command still holds.
		await hold.started(process.pid);
		await touchWorkspace(cwd, { name: "released", sessionId: parent.id, pid: process.pid });
		await hold.finish("gone");
		expect(await register("released", "collected")).toEqual(prepared);
		await close();
		await reopen();
		expect(await register()).toEqual(prepared);
		expect(await release("released")).toMatchObject({ removed: true, report: { status: "SAFE" } });
		await close();
		activeSessionIds.delete(parent.id);
		expect((await runWorkspaceGc({ cwd, activeSessionIds })).removed.map(({ entry }) => entry.name)).toEqual(["collected"]);
		for (const root of roots) expect(fs.existsSync(root)).toBe(false);
	});

	it("never revives a grant contested by a record from after its birthtime moved back", async () => {
		await register("first");
		fs.renameSync(workspace("first"), workspace("second"));
		backdate(workspace("second"));
		await claim("second");
		fs.renameSync(workspace("second"), workspace("first"));
		await close();
		const before = await readRegistry(cwd);
		await reopen();
		expect(await readRegistry(cwd)).toEqual(before);
		expect((await register()).roots).toEqual([]);
	});

	it("reserves quota for already open roots and resumes pins outside the limit", async () => {
		await register("a", "b", "c");
		await setWorkspacePin(cwd, "a", true);
		await setWorkspacePin(cwd, "b", true);
		await register("d", "open");
		await close();
		await setWorkspacePin(cwd, "b", false);
		const entries = await readRegistry(cwd);
		entries[4].pid = process.pid;
		delete entries[4].closedAt;
		await writeRegistry(cwd, entries);
		await reopen();
		await reopen();
		expect((await register()).roots).toEqual(["a", "b", "c", "open"].map(workspace));
		await expect(register("extra")).rejects.toBeInstanceOf(WorkspaceQuotaError);
	});

	it("applies the existing resume quota to ownerless entries and still reopens pins", async () => {
		await register("a", "b", "c");
		await touchWorkspace(cwd, { name: "legacy", sessionId: parent.id, pinned: true });
		await touchWorkspace(cwd, { name: "pin", sessionId: parent.id, pinned: true });
		await close();
		const entries = await readRegistry(cwd);
		entries.find((entry) => entry.name === "legacy")!.pinned = false;
		await writeRegistry(cwd, entries);
		const held = heldWorkspaceNames(entries, parent.id);
		await reopen();
		const after = await readRegistry(cwd);
		expect(heldWorkspaceNames(after, parent.id)).toEqual(held);
		expect(after.find((entry) => entry.name === "legacy")).toEqual(entries.find((entry) => entry.name === "legacy"));
		expect(after.find((entry) => entry.name === "pin")).toMatchObject({ pid: process.pid });
		expect(after.find((entry) => entry.name === "pin")!.closedAt).toBeUndefined();
		expect((await register()).roots).toEqual(["a", "b", "c"].map(workspace));
	});

	it("preserves running and uncertain holds through close and resume until confirmed exit", async () => {
		const hold = await launch(await register("busy"));
		const service = spawn("/bin/sleep", ["20"], { stdio: "ignore", detached: true });
		const exit = once(service, "exit");
		try {
			await once(service, "spawn");
			await hold.started(service.pid!);
			await close();
			const before = await readRegistry(cwd);
			await reopen();
			expect(await readRegistry(cwd)).toEqual(before);
			await expect(register("busy")).rejects.toThrow(/held/);
			await hold.finish("unknown");
			await reopen();
			expect((await register()).roots).toEqual([]);
			expect((await readRegistry(cwd))[0].holds).toMatchObject([{ uncertain: true }]);
		} finally {
			service.kill();
			await exit;
		}
		await reopen();
		expect((await register()).roots).toEqual([workspace("busy")]);
	});
});

describe("workspace process group holds", () => {
	it("writes before synchronous spawn, rolls back throws, skips the index and preserves sweep metadata", async () => {
		await create("a");
		const roots = await register("b");
		await recordWorkspaceSweep(cwd, new Date(123));
		const before = await readRegistryState(cwd);
		fs.unlinkSync(projectsIndexFilePath());
		fs.mkdirSync(projectsIndexFilePath());
		let rollback!: GroupHold;
		await expect(commitWorkspaceLaunch(cwd, roots, access(parent), (hold) => {
			rollback = hold!;
			expect(fs.existsSync(registryLockFilePath(cwd))).toBe(true);
			const entries = JSON.parse(fs.readFileSync(registryFilePath(cwd), "utf8")).workspaces;
			expect(entries[0].holds[0].hostPid).toBe(process.pid);
			expect(entries[0].holds).toEqual(entries[1].holds);
			throw new Error("spawn refused");
		})).rejects.toThrow("spawn refused");
		await rollback.finish("not-started");
		expect(await readRegistryState(cwd)).toEqual(before);
		const hold = await launch(structuredClone(roots));
		await hold.finish("not-started");
		expect(await readRegistryState(cwd)).toEqual(before);
		const running = await launch(roots);
		expect((await release("a"))?.removed).toBe(false);
		await markSessionWorkspacesClosed(cwd, parent.id, undefined, undefined, parent.owner);
		await running.finish("gone");
		expect((await runWorkspaceGc({ cwd, activeSessionIds })).removed.map((report) => report.entry.name)).toEqual(["a"]);
	});

	it("does not spawn on registry failure, and removes the new empty directory after a failed creation", async () => {
		const roots = await register("existing");
		const before = await readRegistry(cwd);
		const spawn = vi.fn();
		const write = policy.writeJsonAtomicSync;
		vi.spyOn(policy, "writeJsonAtomicSync").mockImplementation((file, value) => {
			if (file === registryFilePath(cwd)) throw new Error("registry unavailable");
			write(file, value);
		});
		await expect(commitWorkspaceLaunch(cwd, roots, access(parent), spawn)).rejects.toThrow(/unavailable/);
		expect(spawn).not.toHaveBeenCalled();
		await expect(register("x")).rejects.toThrow(/unavailable/);
		expect(await readRegistry(cwd)).toEqual(before);
		expect(fs.existsSync(workspace("x"))).toBe(false);
	});

	it("serializes early exits and late starts without inheriting the launch lock or resurrecting holds", async () => {
		const roots = await register("fast");
		await commitWorkspaceLaunch(cwd, roots, access(parent), (hold) => Promise.all([
			hold!.finish("gone"), hold!.started(process.pid), hold!.finish("gone"),
		]));
		expect((await readRegistry(cwd))[0].holds).toBeUndefined();
		const hold = await launch(roots);
		let update!: Promise<void>;
		await withRegistryLock(cwd, async () => {
			update = hold.finish("not-started");
			await new Promise((resolve) => setTimeout(resolve, 15));
			expect((await readRegistry(cwd))[0].holds).toHaveLength(1);
		});
		await update;
		expect((await readRegistry(cwd))[0].holds).toBeUndefined();
	});

	it("immediately returns quota on release but keeps a root until the last independent group finishes", async () => {
		await create("a");
		const roots = await register("b", "c");
		const before = await readRegistry(cwd);
		const [one, two] = await Promise.all([launch(roots), launch(roots)]);
		const services = [one, two].map(() => spawn("/bin/sleep", ["20"], { stdio: "ignore", detached: true }));
		const exits = services.map((service) => once(service, "exit"));
		try {
			await Promise.all(services.map((service) => once(service, "spawn")));
			await Promise.all([one.started(services[0].pid!), two.started(services[1].pid!)]);
			await expect(writeRegistry(cwd, before)).rejects.toThrow(/holds/);
			const outcome = await release("a");
			expect(outcome).toMatchObject({ removed: false, report: { status: "ACTIVE" } });
			expect(outcome?.entry.holds).toHaveLength(2);
			expect(heldWorkspaceNames(await readRegistry(cwd), parent.id)).toEqual(["b", "c"]);
			expect((await register("d")).roots).toEqual([workspace("b"), workspace("c"), workspace("d")]);
			services[1].kill("SIGKILL");
			await exits[1];
			await two.finish("gone");
			expect((await readRegistry(cwd))[0].holds).toHaveLength(1);
			await expect(touchAuthorizedWorkspace(cwd, { name: "a", source: "tool" }, access(stranger), true)).rejects.toThrow(/held/);
			await expect(touchWorkspace(cwd, { name: "a", sessionId: stranger.id })).rejects.toThrow(/held/);
			expect((await runWorkspaceGc({ cwd, activeSessionIds, checkPid: false })).removed).toEqual([]);
			await one.finish("unknown");
			expect((await runWorkspaceGc({ cwd, activeSessionIds })).kept[0]).toMatchObject({ status: "REVIEW", removalBlocked: true });
		} finally {
			for (const service of services) if (!service.killed) service.kill("SIGKILL");
			await Promise.all(exits);
		}
		expect((await runWorkspaceGc({ cwd, activeSessionIds })).removed.map((item) => item.entry.name)).toEqual(["a"]);
	});

	it("keeps missing or uncertain groups for REVIEW, even across name replacement and forced review", async () => {
		const hold = await launch(await register("root"));
		const confirmReview = vi.fn(async () => "remove" as const);
		expect(await release("root")).toMatchObject({ removed: false, report: { status: "REVIEW", removalBlocked: true } });
		await hold.finish("unknown");
		fs.renameSync(workspace("root"), workspace("moved"));
		fs.mkdirSync(workspace("root"));
		const gc = await runWorkspaceGc({ cwd, checkPid: false, confirmReview });
		expect(gc.removed).toEqual([]);
		expect(gc.kept).toHaveLength(2);
		expect(gc.kept.every((item) => item.removalBlocked && item.status === "REVIEW")).toBe(true);
		expect(confirmReview).not.toHaveBeenCalled();
		await expect(touchAuthorizedWorkspace(cwd, { name: "moved", source: "tool" }, access(stranger), true)).rejects.toThrow(/held/);
		await hold.finish("gone");
	});

	it("follows a held root through a rename and a birthtime moved back, whichever name was recorded first", async () => {
		const hold = await launch(await register("first"));
		fs.renameSync(workspace("first"), workspace("second"));
		backdate(workspace("second"));
		await expect(touchAuthorizedWorkspace(cwd, { name: "second", source: "tool" }, access(stranger))).rejects.toThrow(/held/);
		await expect(touchWorkspace(cwd, { name: "second" })).rejects.toThrow(/held/);
		expect((await runWorkspaceGc({ cwd, checkPid: false })).removed).toEqual([]);
		await hold.finish("gone");
		await claim("second");
		const later = await launch(await register("second"));
		fs.renameSync(workspace("second"), workspace("first"));
		await expect(register()).rejects.toThrow(/held/);
		await later.finish("gone");
		expect((await register()).roots).toEqual([workspace("first")]);
	});

	it("finishes a long hold after a copy moves the birthtime of the store back", async () => {
		const hold = await launch(await register("busy"));
		backdate(store);
		await hold.finish("gone");
		expect((await readRegistry(cwd))[0].holds).toBeUndefined();
	});

	it("rechecks new holds under lock after an interactive GC confirmation", async () => {
		const { entry } = await touchWorkspace(cwd, { name: "review" });
		const file = path.join(entry.path, "keep");
		fs.writeFileSync(file, "sentinel");
		let hold!: GroupHold;
		const gc = await runWorkspaceGc({ cwd, confirmReview: async () => {
			await claim(entry.name);
			hold = await launch(await register());
			expect((await release(entry.name))?.removed).toBe(false);
			return "remove";
		} });
		expect(gc.removed).toEqual([]);
		expect(gc.kept).toMatchObject([{ status: "REVIEW", removalBlocked: true }]);
		expect(gc.kept[0].reasons.join()).toMatch(/process group/);
		expect(fs.readFileSync(file, "utf8")).toBe("sentinel");
		await hold.finish("not-started");
	});

	it("refuses malformed hold records without mutating or collecting their roots", async () => {
		const prepared = await register("bad");
		const [entry] = await readRegistry(cwd);
		const spawn = vi.fn();
		for (const malformed of [
			{ directoryId: "invalid" }, { owner: "" }, { holds: {} },
			{ holds: [{ id: "launch", hostPid: process.pid, groupPid: -1 }] },
			{ holds: [{ id: "launch", hostPid: 0 }] },
			{ holds: [{ id: "launch", hostPid: process.pid, hostStart: 1 }] }, { pidStart: { pid: process.pid } },
		]) {
			const raw = JSON.stringify({ workspaces: [{ ...entry, ...malformed }] });
			fs.writeFileSync(registryFilePath(cwd), raw);
			await expect(commitWorkspaceLaunch(cwd, prepared, access(parent), spawn)).rejects.toThrow(/invalid workspace records/);
			await expect(runWorkspaceGc({ cwd })).rejects.toThrow(/invalid workspace records/);
			expect(fs.readFileSync(registryFilePath(cwd), "utf8")).toBe(raw);
		}
		expect(fs.existsSync(prepared.roots[0])).toBe(true);
		expect(spawn).not.toHaveBeenCalled();
	});

	it("retains a dead host's group after the shell exits, then reclaims it when the last descendant exits", async () => {
		const module = new URL("../sandbox-registry.ts", import.meta.url).href;
		const registry = new URL("../registry.ts", import.meta.url).href;
		const worker = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
			import { spawn } from "node:child_process";
			import { once } from "node:events";
			import { authorizedWorkspaceRoots, commitWorkspaceLaunch, touchAuthorizedWorkspace } from ${JSON.stringify(module)};
			import { releaseWorkspace } from ${JSON.stringify(registry)};
			const cwd = process.argv[1];
			const access = { sessions: [{ id: "host", owner: "host-file" }], activeSessionIds: new Set(["host"]) };
			await touchAuthorizedWorkspace(cwd, { name: "orphan", source: "tool" }, access);
			const roots = await authorizedWorkspaceRoots(cwd, access);
			await commitWorkspaceLaunch(cwd, roots, access, (hold) => {
				const shell = spawn("/bin/sh", ["-c", "sleep 20 </dev/null >/dev/null 2>&1 &"], { detached: true, stdio: "ignore" });
				return Promise.all([once(shell, "exit"), hold.started(shell.pid)]);
			});
			await releaseWorkspace(cwd, "orphan", undefined, undefined, { sessionId: "host", owner: "host-file" });
		`, cwd], { encoding: "utf8", timeout: 10000 });
		expect(worker.status, worker.stderr).toBe(0);
		const hold = (await readRegistry(cwd))[0].holds![0];
		const pgid = hold.groupPid!;
		try {
			expect(isPidAlive(hold.hostPid)).toBe(false);
			expect(isPidAlive(pgid)).toBe(false);
			expect(process.kill(-pgid, 0)).toBe(true);
			await expect(touchAuthorizedWorkspace(cwd, { name: "orphan", source: "tool" }, access(parent), true)).rejects.toThrow(/held/);
			const gc = await runWorkspaceGc({ cwd, checkPid: false });
			expect(gc.kept).toMatchObject([{ status: "ACTIVE" }]);
			expect(gc.removed).toEqual([]);
		} finally {
			process.kill(-pgid, "SIGKILL");
		}
		await vi.waitFor(async () => expect((await syncWorkspaces(cwd))[0].holds).toBeUndefined(), { timeout: 3000 });
		expect((await runWorkspaceGc({ cwd })).removed.map((item) => item.entry.name)).toEqual(["orphan"]);
	}, 15000);
});
