import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { processStart, processStartSync } from "../../process-start.ts";
import { runWorkspaceGc } from "../gc.ts";
import { holdRetention, pruneStaleHolds, type WorkspaceHold } from "../holds.ts";
import {
	markSessionWorkspacesClosed, outsideRegistryLock, readRegistry, releaseWorkspace, setWorkspacePin, syncWorkspaces,
	touchWorkspace, withRegistryLock, workspaceRetention, writeRegistry, type WorkspaceEntry,
} from "../registry.ts";
import {
	authorizedWorkspaceRoots, commitWorkspaceLaunch, reopenOwnedWorkspaces, touchAuthorizedWorkspace, WorkspaceClaimRequiredError,
	type WorkspaceAccess,
} from "../sandbox-registry.ts";

// A test cannot make the kernel reuse a pid. A live child recorded with a start that is not its own stands in for one.
const EARLIER = "1";
const NONE = path.join(os.tmpdir(), "pi-no-such-directory");
const session = { id: "session", owner: "session-file" };
const access: WorkspaceAccess = { sessions: [session], activeSessionIds: new Set([session.id]) };

let cwd: string;
const children: ChildProcess[] = [];

/** A process that leads its own group, as every launched command does. */
async function group() {
	const child = spawn("/bin/sleep", ["30"], { stdio: "ignore", detached: true });
	children.push(child);
	await once(child, "spawn");
	return child;
}

async function end(child: ChildProcess) {
	if (child.exitCode !== null || child.signalCode !== null) return;
	const exit = once(child, "exit");
	child.kill("SIGKILL");
	await exit;
}

const exitedPid = () => spawnSync(process.execPath, ["-e", ""]).pid;
const dir = (name: string) => path.join(cwd, ".pi", "workspaces", name);
const entry = async (name = "root") => (await readRegistry(cwd)).find((item) => item.name === name)!;
const register = (name = "root") => touchAuthorizedWorkspace(cwd, { name, source: "tool", ttlMs: 0 }, access);
const roots = async () => (await authorizedWorkspaceRoots(cwd, access)).roots;
const launch = async () => commitWorkspaceLaunch(cwd, await authorizedWorkspaceRoots(cwd, access), access, (hold) => hold!);

beforeEach(() => {
	cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-stale-processes-")));
	vi.stubEnv("PI_CODING_AGENT_DIR", path.join(cwd, "agent"));
});

afterEach(async () => {
	vi.unstubAllEnvs();
	for (const child of children.splice(0)) await end(child);
	fs.rmSync(cwd, { recursive: true, force: true });
});

describe("workspace holds", () => {
	type State = "stale" | "ACTIVE" | "REVIEW";
	function state(hold: Omit<WorkspaceHold, "id">): State {
		const held = { name: "held", holds: [{ id: "launch", ...hold }] } as WorkspaceEntry;
		const status = holdRetention(held)?.status;
		expect(pruneStaleHolds(held)).toBe(status === undefined);
		return (status as State | undefined) ?? "stale";
	}

	it("forgets an uncertain hold once its group is gone, although its host still runs", async () => {
		const [host, service] = [(await group()).pid!, await group()];
		const groupPid = service.pid!;
		expect(state({ hostPid: host, groupPid, uncertain: true })).toBe("REVIEW");
		await end(service);
		expect(state({ hostPid: host, groupPid, uncertain: true })).toBe("stale");
		expect(state({ hostPid: process.pid, groupPid, uncertain: true })).toBe("stale");
		// Its launcher has not finished this one yet.
		expect(state({ hostPid: host, groupPid })).toBe("REVIEW");
		expect(state({ hostPid: process.pid, groupPid })).toBe("REVIEW");
	});

	it("takes a group whose pid now belongs to a later process for gone", async () => {
		const [host, groupPid, dead] = [(await group()).pid!, (await group()).pid!, exitedPid()];
		const reused = { groupPid, groupStart: EARLIER };
		expect(state({ hostPid: dead, ...reused })).toBe("stale");
		expect(state({ hostPid: host, ...reused, uncertain: true })).toBe("stale");
		expect(state({ hostPid: process.pid, ...reused, uncertain: true })).toBe("stale");
		expect(state({ hostPid: host, ...reused })).toBe("REVIEW");
		const groupStart = await processStart(groupPid);
		expect(groupStart).toBeDefined();
		expect(state({ hostPid: dead, groupPid, groupStart })).toBe("ACTIVE");
		expect(state({ hostPid: host, groupPid, groupStart, uncertain: true })).toBe("REVIEW");
	});

	it("takes a host whose pid now belongs to a later process for gone", async () => {
		const [hostPid, dead] = [(await group()).pid!, exitedPid()];
		const hostStart = await processStart(hostPid);
		expect(state({ hostPid, hostStart: EARLIER, groupPid: dead })).toBe("stale");
		expect(state({ hostPid: process.pid, hostStart: EARLIER, groupPid: dead })).toBe("stale");
		expect(state({ hostPid, hostStart, groupPid: dead })).toBe("REVIEW");
		expect(state({ hostPid, hostStart: EARLIER, groupPid: hostPid, groupStart: hostStart })).toBe("ACTIVE");
	});

	it("forgets a hold that never got its group once its host is gone", async () => {
		const hostPid = (await group()).pid!;
		expect(state({ hostPid: exitedPid() })).toBe("stale");
		expect(state({ hostPid: exitedPid(), uncertain: true })).toBe("stale");
		expect(state({ hostPid, hostStart: EARLIER })).toBe("stale");
		expect(state({ hostPid })).toBe("REVIEW");
		expect(state({ hostPid, uncertain: true })).toBe("REVIEW");
		expect(state({ hostPid: process.pid })).toBe("REVIEW");
	});

	it("keeps a hold with no recorded start", async () => {
		const [hostPid, dead] = [(await group()).pid!, exitedPid()];
		expect(state({ hostPid: dead, groupPid: hostPid })).toBe("ACTIVE");
		expect(state({ hostPid, groupPid: dead })).toBe("REVIEW");
	});

	it("keeps a group whose leader has exited, so that its start can no longer be read", async () => {
		const shell = spawn("/bin/sh", ["-c", "sleep 30 </dev/null >/dev/null 2>&1 &"], { detached: true, stdio: "ignore" });
		const groupPid = shell.pid!;
		const groupStart = processStartSync(groupPid);
		try {
			await once(shell, "exit");
			expect(groupStart).toBeDefined();
			expect(processStartSync(groupPid)).toBeUndefined();
			expect(state({ hostPid: exitedPid(), groupPid, groupStart })).toBe("ACTIVE");
		} finally {
			process.kill(-groupPid, "SIGKILL");
		}
	});

	it.skipIf(process.platform === "linux")("keeps a hold while ps fails", async () => {
		const [hostPid, dead] = [(await group()).pid!, exitedPid()];
		const own = processStartSync(process.pid);
		vi.stubEnv("PATH", NONE);
		expect(processStartSync(hostPid)).toBeUndefined();
		// Read once, so later launches of this process do not run ps for it.
		expect(processStartSync(process.pid)).toBe(own);
		expect(own).toBeDefined();
		expect(state({ hostPid: dead, groupPid: hostPid, groupStart: EARLIER })).toBe("ACTIVE");
		expect(state({ hostPid, hostStart: EARLIER, groupPid: dead })).toBe("REVIEW");
	});

	it("records when the host and the group started, reading the group before it waits for the registry lock", async () => {
		await register();
		const hold = await launch();
		const hostStart = await processStart(process.pid);
		expect(hostStart).toBeDefined();
		expect((await entry()).holds).toMatchObject([{ hostPid: process.pid, hostStart }]);
		const service = await group();
		const groupStart = await processStart(service.pid!);
		let started!: Promise<void>;
		await withRegistryLock(cwd, async () => {
			started = outsideRegistryLock(() => hold.started(service.pid!));
			await end(service);
		});
		await started;
		expect((await entry()).holds).toMatchObject([{ hostPid: process.pid, hostStart, groupPid: service.pid, groupStart }]);
		await hold.finish("gone");
	});

	it("collects a released workspace whose command was still stopping when its launcher gave up", async () => {
		await register();
		const hold = await launch();
		const service = await group();
		await hold.started(service.pid!);
		await hold.finish("unknown");
		await releaseWorkspace(cwd, "root", undefined, undefined, { sessionId: session.id, owner: session.owner });
		expect((await runWorkspaceGc({ cwd })).kept).toMatchObject([{ status: "REVIEW", removalBlocked: true }]);
		await end(service);
		expect((await syncWorkspaces(cwd))[0]!.holds).toBeUndefined();
		expect((await runWorkspaceGc({ cwd })).removed.map((report) => report.entry.name)).toEqual(["root"]);
	});
});

describe("workspace leases", () => {
	/** The lease of a process that crashed. `pid` now belongs to a later one. */
	async function crashed(pid: number, start = EARLIER, name = "root") {
		await register(name);
		const entries = await readRegistry(cwd);
		const lease = entries.find((item) => item.name === name)!;
		await writeRegistry(cwd, entries.map((item) => item === lease ? { ...item, pid, pidStart: { pid, start } } : item));
		return entry(name);
	}

	it("records the owner's start with its pid and drops both together", async () => {
		const own = { pid: process.pid, pidStart: { pid: process.pid, start: await processStart(process.pid) } };
		const none = async (name?: string) => {
			const lease = await entry(name);
			expect(lease).not.toHaveProperty("pid");
			expect(lease).not.toHaveProperty("pidStart");
		};
		const close = () => markSessionWorkspacesClosed(cwd, session.id, undefined, undefined, session.owner);
		await register();
		expect(await entry()).toMatchObject(own);
		await close();
		await none();
		await reopenOwnedWorkspaces(cwd, access);
		expect(await entry()).toMatchObject(own);
		await releaseWorkspace(cwd, "root", undefined, undefined, { sessionId: session.id, owner: session.owner });
		await none();

		await touchWorkspace(cwd, { name: "plain" });
		await none("plain");
		const other = (await group()).pid!;
		for (const pid of [process.pid, other]) {
			await touchWorkspace(cwd, { name: "plain", pid });
			expect(await entry("plain")).toMatchObject({ pid, pidStart: { pid, start: await processStart(pid) } });
		}
	});

	it("lets an owner go whose pid now belongs to a later process", async () => {
		const pid = (await group()).pid!;
		const lease = await crashed(pid);
		expect(workspaceRetention(lease)).toBeUndefined();
		expect(await touchWorkspace(cwd, { name: "root", sessionId: "other" })).toMatchObject({ acquired: true, ownedByOther: false });
		await crashed(pid, EARLIER, "second");
		expect(await releaseWorkspace(cwd, "second", undefined, undefined, { sessionId: "other" })).toMatchObject({ releasedAt: expect.any(String) });
	});

	it("lets its session resume and another one claim a workspace after the owner's pid was reused", async () => {
		const pid = (await group()).pid!;
		await crashed(pid);
		await reopenOwnedWorkspaces(cwd, access);
		expect(await entry()).toMatchObject({ pid: process.pid, pidStart: { start: await processStart(process.pid) } });
		expect(await roots()).toEqual([dir("root")]);

		await crashed(pid);
		const other = { id: "other", owner: "other-file" };
		const claimant = { sessions: [other], activeSessionIds: new Set([other.id]) };
		await expect(touchAuthorizedWorkspace(cwd, { name: "root", source: "tool" }, claimant)).rejects.toBeInstanceOf(WorkspaceClaimRequiredError);
	});

	it("reopens a lease before using it when this process got the pid of its crashed owner", async () => {
		await crashed(process.pid);
		expect(await roots()).toEqual([]);
		await reopenOwnedWorkspaces(cwd, access);
		expect(await roots()).toEqual([dir("root")]);
		await crashed(process.pid);
		const { entry: touched } = await touchWorkspace(cwd, { name: "root", sessionId: session.id, pid: process.pid });
		expect(touched.pidStart?.start).toBe(await processStart(process.pid));
		expect(touched.owner).toBeUndefined();
	});

	it("keeps a live owner whose start matches, is missing, or was recorded for another pid", async () => {
		const pid = (await group()).pid!;
		const start = await processStart(pid);
		const lease = await crashed(pid, start);
		// A Pi without this field takes over a lease by changing `pid` alone.
		for (const pidStart of [{ pid, start: start! }, undefined, { pid: process.pid, start: EARLIER }]) {
			const held = { ...lease, pidStart };
			expect(workspaceRetention(held)).toMatchObject({ status: "ACTIVE" });
			await writeRegistry(cwd, [held]);
			const before = await readRegistry(cwd);
			await reopenOwnedWorkspaces(cwd, access);
			expect(await readRegistry(cwd)).toEqual(before);
			await expect(releaseWorkspace(cwd, "root", undefined, undefined, { sessionId: "other" })).rejects.toThrow(/another running process/);
		}
	});
});

describe("retention after the owning session ends", () => {
	const ttlMs = 60_000;
	const deadLease = async (name: string, pid = exitedPid()!) => {
		const { entry: created } = await touchWorkspace(cwd, { name, source: "tool", sessionId: "gone", ttlMs, now: new Date(0) });
		await writeRegistry(cwd, (await readRegistry(cwd)).map((item) => item.name === name ? {
			...created, pid, pidStart: { pid, start: EARLIER }, lastAccessedAt: new Date(0).toISOString(),
		} : item));
	};

	it("keeps a dead owner's non-zero TTL from the sweep that notices the death", async () => {
		await deadLease("crash");
		const noticed = 1_000_000;
		const first = await runWorkspaceGc({ cwd, now: noticed });
		expect(first.removed).toEqual([]);
		expect(first.kept).toMatchObject([{ status: "ACTIVE", reasons: ["within retention TTL"], entry: { closedAt: new Date(noticed).toISOString() } }]);
		expect(await entry("crash")).toMatchObject({ closedAt: new Date(noticed).toISOString() });
		expect(await entry("crash")).not.toHaveProperty("pid");
		expect(await entry("crash")).not.toHaveProperty("pidStart");

		const held = await runWorkspaceGc({ cwd, now: noticed + ttlMs - 1 });
		expect(held.removed).toEqual([]);
		expect((await entry("crash")).closedAt).toBe(new Date(noticed).toISOString());
		expect((await runWorkspaceGc({ cwd, now: noticed + ttlMs })).removed.map((report) => report.entry.name)).toEqual(["crash"]);
	});

	it("reopens a stamped lease when its session resumes", async () => {
		await touchAuthorizedWorkspace(cwd, { name: "crash", source: "tool", ttlMs }, access);
		const pid = exitedPid()!;
		await writeRegistry(cwd, (await readRegistry(cwd)).map((item) => ({ ...item, pid, pidStart: { pid, start: EARLIER }, lastAccessedAt: new Date(0).toISOString() })));
		await syncWorkspaces(cwd, new Date(5_000));
		expect(await entry("crash")).toMatchObject({ closedAt: new Date(5_000).toISOString() });
		expect(await entry("crash")).not.toHaveProperty("pid");
		await reopenOwnedWorkspaces(cwd, access);
		expect(await roots()).toEqual([dir("crash")]);
		expect(await entry("crash")).toMatchObject({ pid: process.pid });
		expect((await entry("crash")).closedAt).toBeUndefined();
	});

	it("restarts retention after an ownerless workspace is resumed and its session crashes after Bash", async () => {
		await touchWorkspace(cwd, { name: "bash", source: "tool", sessionId: session.id, pid: process.pid, ttlMs, now: new Date(0) });
		await markSessionWorkspacesClosed(cwd, session.id, new Date(1_000), undefined, session.owner);
		await reopenOwnedWorkspaces(cwd, access); // The previous close is more than a TTL old.
		expect(await entry("bash")).toMatchObject({ pid: process.pid });
		expect(await entry("bash")).not.toHaveProperty("closedAt");
		expect(await entry("bash")).not.toHaveProperty("owner");
		expect(await roots()).toEqual([]);
		const bash = spawnSync("/bin/bash", ["-c", "printf work > result"], { cwd: dir("bash") });
		expect(bash.status).toBe(0);
		const pid = exitedPid()!;
		await writeRegistry(cwd, (await readRegistry(cwd)).map((item) => ({ ...item, pid, pidStart: { pid, start: EARLIER } })));
		const noticed = 100_000;
		const first = await runWorkspaceGc({ cwd, now: noticed });
		expect(first.removed).toEqual([]);
		expect(first.kept).toMatchObject([{ status: "ACTIVE", entry: { closedAt: new Date(noticed).toISOString() } }]);
		expect(fs.readFileSync(path.join(dir("bash"), "result"), "utf8")).toBe("work");
		expect((await runWorkspaceGc({ cwd, now: noticed + ttlMs - 1 })).removed).toEqual([]);
		expect((await runWorkspaceGc({ cwd, now: noticed + ttlMs })).removed.map((report) => report.entry.name)).toEqual(["bash"]);
	});

	it("restarts retention when an ownerless workspace's session crashed and resumed before any sweep", async () => {
		const crash = async () => {
			const pid = exitedPid()!;
			await writeRegistry(cwd, (await readRegistry(cwd)).map((item) => ({ ...item, pid, pidStart: { pid, start: EARLIER } })));
		};
		await touchWorkspace(cwd, { name: "bash", source: "tool", sessionId: session.id, pid: process.pid, ttlMs, now: new Date(0) });
		await crash();
		await reopenOwnedWorkspaces(cwd, access);
		await runWorkspaceGc({ cwd, now: 1_000 });
		expect(await entry("bash")).toMatchObject({ pid: process.pid });
		expect(await entry("bash")).not.toHaveProperty("closedAt");
		expect(await roots()).toEqual([]);
		await crash();
		const noticed = 10 * ttlMs;
		expect((await runWorkspaceGc({ cwd, now: noticed })).removed).toEqual([]);
		expect((await runWorkspaceGc({ cwd, now: noticed + ttlMs })).removed.map((report) => report.entry.name)).toEqual(["bash"]);
	});

	it("restarts retention for every workspace of a resumed session that holds more than its quota", async () => {
		const names = ["one", "two", "three", "four"];
		const create = (name: string) => touchAuthorizedWorkspace(cwd, { name, source: "tool", ttlMs, now: new Date(0) }, access);
		await create("one");
		await setWorkspacePin(cwd, "one", true);
		for (const name of names.slice(1)) await create(name);
		await markSessionWorkspacesClosed(cwd, session.id, new Date(1_000), undefined, session.owner);
		await setWorkspacePin(cwd, "one", false);
		await reopenOwnedWorkspaces(cwd, access);
		expect(await roots()).toEqual(names.map(dir));
		const pid = exitedPid()!;
		await writeRegistry(cwd, (await readRegistry(cwd)).map((item) => ({ ...item, pid, pidStart: { pid, start: EARLIER }, lastAccessedAt: new Date(0).toISOString() })));
		const noticed = 100_000;
		expect((await runWorkspaceGc({ cwd, now: noticed })).removed).toEqual([]);
		expect((await runWorkspaceGc({ cwd, now: noticed + ttlMs - 1 })).removed).toEqual([]);
		expect((await runWorkspaceGc({ cwd, now: noticed + ttlMs })).removed.map((report) => report.entry.name)).toEqual(names);
	});

	it("closes an ownerless workspace again after resume", async () => {
		await touchWorkspace(cwd, { name: "bash", source: "tool", sessionId: session.id, pid: process.pid, ttlMs, now: new Date(0) });
		await markSessionWorkspacesClosed(cwd, session.id, new Date(1_000), undefined, session.owner);
		await reopenOwnedWorkspaces(cwd, access);
		expect(await entry("bash")).not.toHaveProperty("closedAt");
		expect(await entry("bash")).toMatchObject({ pid: process.pid });
		await markSessionWorkspacesClosed(cwd, session.id, new Date(100_000), undefined, session.owner);
		expect(await entry("bash")).toMatchObject({ closedAt: new Date(100_000).toISOString() });
		expect(await entry("bash")).not.toHaveProperty("pid");
		expect(await entry("bash")).not.toHaveProperty("owner");
	});

	it("does not stamp a live owner, an inconclusive probe, or a lease with no recorded pid", async () => {
		const live = (await group()).pid!;
		await touchWorkspace(cwd, { name: "live", source: "tool", ttlMs, pid: live, now: new Date(0) });
		await deadLease("unknown");
		await touchWorkspace(cwd, { name: "untouched", source: "tool", ttlMs, now: new Date(0) });
		const dead = (await entry("unknown")).pid!;
		const kill = process.kill;
		const probe = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
			if (pid === dead) throw Object.assign(new Error("unknown owner"), { code: "EIO" });
			return kill(pid, signal);
		});
		try {
			const before = await readRegistry(cwd);
			await syncWorkspaces(cwd, new Date(10_000));
			expect(await readRegistry(cwd)).toEqual(before);
		} finally {
			probe.mockRestore();
		}
		await syncWorkspaces(cwd, new Date(10_000));
		expect(await entry("live")).toMatchObject({ pid: live });
		expect((await entry("live")).closedAt).toBeUndefined();
		expect(await entry("unknown")).toMatchObject({ closedAt: new Date(10_000).toISOString() });
		expect(await entry("unknown")).not.toHaveProperty("pid");
		expect((await entry("untouched")).closedAt).toBeUndefined();
		expect(workspaceRetention(await entry("untouched"), { now: ttlMs })).toBeUndefined();
	});

	it("keeps a full TTL after unpin when the close is older", async () => {
		await touchWorkspace(cwd, { name: "pinned", source: "tool", sessionId: "s", ttlMs, pinned: true, now: new Date(0) });
		await markSessionWorkspacesClosed(cwd, "s", new Date(1_000));
		const unpinned = await setWorkspacePin(cwd, "pinned", false);
		expect(unpinned?.pinned).toBe(false);
		const accessed = Date.parse(unpinned!.lastAccessedAt);
		expect(accessed).toBeGreaterThan(1_000 + ttlMs);
		expect((await runWorkspaceGc({ cwd, now: accessed + ttlMs - 1 })).removed).toEqual([]);
		expect((await runWorkspaceGc({ cwd, now: accessed + ttlMs - 1 })).kept).toMatchObject([{ status: "ACTIVE", reasons: ["within retention TTL"] }]);
		expect((await runWorkspaceGc({ cwd, now: accessed + ttlMs })).removed.map((report) => report.entry.name)).toEqual(["pinned"]);
	});

	it("refreshes closedAt when the session closes again and does not move a release", async () => {
		await touchWorkspace(cwd, { name: "bash", source: "tool", sessionId: "s", ttlMs, now: new Date(0) });
		await touchWorkspace(cwd, { name: "gone", source: "tool", sessionId: "s", ttlMs: 0, now: new Date(0) });
		await releaseWorkspace(cwd, "gone", new Date(2_000), undefined, { sessionId: "s" });
		await markSessionWorkspacesClosed(cwd, "s", new Date(1_000));
		await markSessionWorkspacesClosed(cwd, "s", new Date(80_000));
		expect(await entry("bash")).toMatchObject({ closedAt: new Date(80_000).toISOString() });
		expect((await entry("bash")).releasedAt).toBeUndefined();
		expect(await entry("gone")).toMatchObject({ closedAt: new Date(2_000).toISOString(), releasedAt: new Date(2_000).toISOString() });
		expect((await runWorkspaceGc({ cwd, now: 80_000 })).removed.map((report) => report.entry.name)).toEqual(["gone"]);
		expect((await entry("bash")).closedAt).toBe(new Date(80_000).toISOString());
		expect((await runWorkspaceGc({ cwd, now: 80_000 + ttlMs - 1 })).removed).toEqual([]);
		expect((await runWorkspaceGc({ cwd, now: 80_000 + ttlMs })).removed.map((report) => report.entry.name)).toEqual(["bash"]);
	});

	it("refreshes the owner's close and leaves a different owner's close", async () => {
		await touchAuthorizedWorkspace(cwd, { name: "owned", source: "tool", ttlMs }, access);
		await markSessionWorkspacesClosed(cwd, session.id, new Date(3_000), undefined, session.owner);
		await markSessionWorkspacesClosed(cwd, session.id, new Date(90_000), undefined, "copy");
		expect(await entry("owned")).toMatchObject({ closedAt: new Date(3_000).toISOString(), owner: session.owner });
		await markSessionWorkspacesClosed(cwd, session.id, new Date(90_000), undefined, session.owner);
		expect(await entry("owned")).toMatchObject({ closedAt: new Date(90_000).toISOString(), owner: session.owner });
		expect(await entry("owned")).not.toHaveProperty("pid");
	});
});
