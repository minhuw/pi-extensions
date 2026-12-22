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
	markSessionWorkspacesClosed, outsideRegistryLock, readRegistry, releaseWorkspace, syncWorkspaces, touchWorkspace,
	withRegistryLock, workspaceRetention, writeRegistry, type WorkspaceEntry,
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
