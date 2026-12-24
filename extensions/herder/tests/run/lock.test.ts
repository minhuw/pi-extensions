import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LOCK_STALE_MS } from "../../src/config.ts";
import { acquireLock, isStale, type LockHook, type LockInfo, readLock, type RunLock } from "../../src/run/lock.ts";

// Passes through; a test hooks a rename to act between two steps of the lock.
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return { ...actual, renameSync: vi.fn(actual.renameSync) };
});

const dirs: string[] = [];
const lockPath = () => {
	const dir = mkdtempSync(join(tmpdir(), "herder-lock-"));
	dirs.push(dir);
	return join(dir, "lock");
};
afterEach(() => {
	vi.mocked(renameSync).mockReset();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const t0 = Date.UTC(2026, 0, 1);
const clock = (offsetMs: number) => () => new Date(t0 + offsetMs);
const foreign = (path: string, info: Partial<LockInfo> = {}) => writeFileSync(path, JSON.stringify({
	pid: process.pid, host: hostname(), startedAt: new Date(t0).toISOString(), heartbeatAt: new Date(t0).toISOString(), sessionId: "other", ...info,
}));

/** A session that takes the lock at one time and refreshes it at another; it stops before its first rename until `<signal>` exists. */
const sessionScript = `
	const [path, sessionId, takenAt, refreshedAt, signal] = process.argv.slice(1);
	const fs = process.getBuiltinModule("node:fs");
	const { renameSync } = fs;
	let stopped = false;
	fs.renameSync = (from, to) => {
		if (!stopped) {
			stopped = true;
			fs.writeSync(1, "stopped");
			while (!fs.existsSync(signal)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
		}
		renameSync(from, to);
	};
	process.getBuiltinModule("node:module").syncBuiltinESMExports();
	const { acquireLock } = await import(${JSON.stringify(new URL("../../src/run/lock.ts", import.meta.url).href)});
	let now = Number(takenAt);
	const lock = acquireLock(path, sessionId, { now: () => new Date(now) });
	now = Number(refreshedAt);
	lock.heartbeat();
	fs.writeSync(1, "refreshed");
`;

/** Runs `sessionScript` until it stops: with its claim made, and the lock not changed yet. */
async function stoppedSession(path: string, sessionId: string, takenAt: number, signal = ""): Promise<ChildProcess> {
	const args = [path, sessionId, String(takenAt), String(t0 + LOCK_STALE_MS + 1), signal];
	const child = spawn(process.execPath, ["--experimental-strip-types", "-e", sessionScript, ...args], { stdio: ["ignore", "pipe", "inherit"] });
	const [output] = await Promise.race([once(child.stdout, "data"), once(child, "exit")]);
	expect(String(output)).toBe("stopped");
	return child;
}

describe("run lock", () => {
	it("acquires, heartbeats, and releases idempotently", () => {
		const path = lockPath();
		const lock = acquireLock(path, "s1", { now: clock(0) });
		expect(readLock(path)).toEqual({ pid: process.pid, host: hostname(), startedAt: new Date(t0).toISOString(), heartbeatAt: new Date(t0).toISOString(), sessionId: "s1" });
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(lock.info);
		const later = acquireLock(path, "s1", { now: clock(5_000) });
		expect(later.info).toMatchObject({ startedAt: new Date(t0).toISOString(), heartbeatAt: new Date(t0 + 5_000).toISOString() });
		later.heartbeat();
		lock.heartbeat(); // same session and startedAt: still ours
		lock.release();
		expect(existsSync(path)).toBe(false);
		lock.release();
		later.release();
	});

	it("refuses a fresh foreign lock and names the holder", () => {
		const path = lockPath();
		foreign(path);
		expect(() => acquireLock(path, "s1", { now: clock(LOCK_STALE_MS) })).toThrow(new RegExp(`locked by session other \\(pid ${process.pid} on .+, heartbeat 120s ago\\)`));
		expect(readLock(path)?.sessionId).toBe("other");
	});

	it("takes over a stale lock", () => {
		const path = lockPath();
		foreign(path);
		const lock = acquireLock(path, "s1", { now: clock(LOCK_STALE_MS + 1) });
		expect(readLock(path)).toEqual(lock.info);
		expect(lock.info.sessionId).toBe("s1");
		expect(isStale(lock.info, new Date(t0 + LOCK_STALE_MS + 1))).toBe(false);
	});

	it("treats a lock from a dead process on this host as stale", () => {
		const path = lockPath();
		foreign(path, { pid: 2 ** 22 + 12345 });
		expect(acquireLock(path, "s1", { now: clock(0) }).info.sessionId).toBe("s1");
		foreign(path, { pid: 2 ** 22 + 12345, host: "elsewhere" });
		expect(() => acquireLock(path, "s2", { now: clock(0) })).toThrow(/locked by session other/);
	});

	it("handles an unreadable lock by its age", () => {
		const path = lockPath();
		writeFileSync(path, "");
		expect(() => acquireLock(path, "s1", { now: () => new Date() })).toThrow(/being written/);
		expect(acquireLock(path, "s1", { now: () => new Date(Date.now() + LOCK_STALE_MS + 60_000) }).info.sessionId).toBe("s1");
	});

	it("detects lost ownership on heartbeat and does not release a foreign lock", () => {
		const path = lockPath();
		const lock = acquireLock(path, "s1", { now: clock(0) });
		const thief = acquireLock(path, "s2", { now: clock(LOCK_STALE_MS + 1), staleMs: LOCK_STALE_MS });
		expect(() => lock.heartbeat()).toThrow(/run lock lost to session s2/);
		lock.release();
		expect(readLock(path)?.sessionId).toBe("s2");
		thief.release();
		expect(() => lock.heartbeat()).toThrow(/run lock lost$/);
	});

	it("says whether it is still owned, across heartbeats and without one", () => {
		const path = lockPath();
		const lock = acquireLock(path, "s1", { now: clock(0) });
		lock.heartbeat();
		expect(lock.stillOwned()).toBe(true);
		const thief = acquireLock(path, "s2", { now: clock(LOCK_STALE_MS + 1) });
		expect([lock.stillOwned(), thief.stillOwned()]).toEqual([false, true]);
		thief.release();
		expect([lock.stillOwned(), thief.stillOwned()]).toEqual([false, false]);
	});

	it("shares a lock with the same session only inside the same process", () => {
		const path = lockPath();
		foreign(path, { sessionId: "s1", pid: process.ppid });
		expect(() => acquireLock(path, "s1", { now: clock(0) })).toThrow(new RegExp(`locked by session s1 \\(pid ${process.ppid} `));
		foreign(path, { sessionId: "s1", host: "elsewhere" });
		expect(() => acquireLock(path, "s1", { now: clock(0) })).toThrow(/locked by session s1 \(pid \d+ on elsewhere/);
		foreign(path, { sessionId: "s1", pid: 2 ** 22 + 12345 });
		const lock = acquireLock(path, "s1", { now: clock(1_000) });
		expect(lock.info).toMatchObject({ pid: process.pid, startedAt: new Date(t0 + 1_000).toISOString() });
		foreign(path, { sessionId: "s1", pid: process.ppid });
		expect(acquireLock(path, "s1", { now: clock(LOCK_STALE_MS + 1) }).info.pid).toBe(process.pid);
	});

	it("lets only one of two sessions take over the same stale lock", () => {
		const path = lockPath();
		foreign(path);
		let second: ReturnType<typeof acquireLock> | undefined;
		const hook: LockHook = (point) => { if (point === "takeover" && !second) second = acquireLock(path, "s2", { now: clock(LOCK_STALE_MS + 1) }); };
		expect(() => acquireLock(path, "s1", { now: clock(LOCK_STALE_MS + 1), hook })).toThrow(/locked by session s2/);
		expect(readLock(path)).toEqual(second!.info);
		second!.heartbeat();
		expect(readdirSync(dirname(path))).toEqual(["lock"]);
	});

	it("loses a takeover to a session that creates the lock after the stale one is moved aside", () => {
		const path = lockPath();
		foreign(path);
		let second: ReturnType<typeof acquireLock> | undefined;
		const hook: LockHook = (point) => { if (point === "create" && !second) second = acquireLock(path, "s2", { now: clock(LOCK_STALE_MS + 1) }); };
		expect(() => acquireLock(path, "s1", { now: clock(LOCK_STALE_MS + 1), hook })).toThrow(/locked by session s2/);
		expect(second!.info.startedAt).toBe(new Date(t0 + LOCK_STALE_MS + 1).toISOString());
		expect(readLock(path)).toEqual(second!.info);
		expect(readdirSync(dirname(path))).toEqual(["lock"]);
	});

	it("does not overwrite a competitor's lock on heartbeat", () => {
		const path = lockPath();
		let steal = false;
		const lock = acquireLock(path, "s1", { now: clock(0), hook: (point) => { if (point === "replace" && steal) foreign(path, { sessionId: "s2" }); } });
		steal = true;
		expect(() => lock.heartbeat()).toThrow(/run lock lost to session s2/);
		expect(readLock(path)?.sessionId).toBe("s2");
		expect(readdirSync(dirname(path))).toEqual(["lock"]);
	});

	it("does not overwrite a lock a competitor creates while ours is moved aside on heartbeat", () => {
		const path = lockPath();
		let steal = false;
		const lock = acquireLock(path, "s1", { now: clock(0), hook: (point) => { if (point === "install" && steal) foreign(path, { sessionId: "s2" }); } });
		steal = true;
		expect(() => lock.heartbeat()).toThrow(/run lock lost to session s2/);
		expect(readLock(path)?.sessionId).toBe("s2");
		expect(readdirSync(dirname(path))).toEqual(["lock"]);
	});

	it("does not release a lock taken over between its check and the release", () => {
		const path = lockPath();
		const lock = acquireLock(path, "s1", { now: clock(0), hook: (point) => { if (point === "release") foreign(path, { sessionId: "s2" }); } });
		lock.release();
		expect(readLock(path)?.sessionId).toBe("s2");
		expect(readdirSync(dirname(path))).toEqual(["lock"]);
	});

	it.each(["takeover", "replace", "release"] as const)("never lets a third session in when another takes over the stale lock just before our %s", (point) => {
		const path = lockPath();
		const late = { now: clock(LOCK_STALE_MS + 1) };
		let second: RunLock | undefined;
		const hook: LockHook = (at) => { if (at === point) second ??= acquireLock(path, "s2", late); };
		const owner = acquireLock(path, "s1", { now: clock(0), hook });
		// If the live lock is moved away, the third session finds none.
		const rename = vi.mocked(renameSync).getMockImplementation()!;
		vi.mocked(renameSync).mockImplementation((from, to) => {
			rename(from, to);
			if (from === path) acquireLock(path, "s3", late);
		});

		if (point === "takeover") expect(() => acquireLock(path, "s4", { ...late, hook })).toThrow(/locked by session s2/);
		else if (point === "replace") expect(() => owner.heartbeat()).toThrow(/run lock lost to session s2/);
		owner.release();
		expect(() => owner.heartbeat()).toThrow(/run lock lost to session s2/);

		second!.heartbeat();
		expect(readLock(path)).toEqual(second!.info);
		expect(readdirSync(dirname(path))).toEqual(["lock"]);
	});

	it("keeps the run of an owner that stops in its heartbeat until the lock is stale", async () => {
		const path = lockPath();
		const late = { now: clock(LOCK_STALE_MS + 1) };
		const signal = join(dirname(lockPath()), "go");
		const owner = await stoppedSession(path, "owner", t0, signal);
		try {
			const before = readFileSync(path, "utf8");
			expect(() => acquireLock(path, "s1", late)).toThrow(/could not acquire run lock/);
			expect(readFileSync(path, "utf8")).toBe(before);

			const refreshed = once(owner.stdout!, "data");
			const exited = once(owner, "exit");
			writeFileSync(signal, "");
			expect(String((await refreshed)[0])).toBe("refreshed");
			await exited;
		} finally {
			owner.kill("SIGKILL");
		}
		expect(readLock(path)).toMatchObject({ sessionId: "owner", heartbeatAt: new Date(t0 + LOCK_STALE_MS + 1).toISOString() });
		expect(readdirSync(dirname(path))).toEqual(["lock"]);
	});

	it("takes over from sessions that died while they were changing the lock", async () => {
		const path = lockPath();
		const late = { now: clock(LOCK_STALE_MS + 1) };
		// The owner dies in its heartbeat, the second taking over from it, the third replacing the second's claim.
		for (const sessionId of ["owner", "second", "third"]) {
			const session = await stoppedSession(path, sessionId, sessionId === "owner" ? t0 : t0 + LOCK_STALE_MS + 1);
			session.kill("SIGKILL");
			await once(session, "exit");
			expect(readLock(path)?.sessionId).toBe("owner");
		}
		expect(readdirSync(dirname(path)).filter((name) => name.endsWith(".claim"))).toHaveLength(3);

		const lock = acquireLock(path, "s1", late);
		expect(readLock(path)).toEqual(lock.info);
		expect(readdirSync(dirname(path))).toEqual(["lock"]);
	});

	it("names the claim to delete when a session on another host died while it was changing the lock", () => {
		const path = lockPath();
		const late = clock(LOCK_STALE_MS + 1);
		let claim = "";
		foreign(path);
		const hook: LockHook = (point) => { if (point === "create") claim = join(dirname(path), readdirSync(dirname(path)).find((name) => name.endsWith(".claim"))!); };
		const { info, release } = acquireLock(path, "s1", { now: late, hook });
		release();
		foreign(path);
		writeFileSync(claim, JSON.stringify({ ...info, host: "elsewhere" }));

		expect(() => acquireLock(path, "s1", { now: late })).toThrow(`could not acquire run lock ${path}: another session is changing it; if none is, delete ${path}.*.claim`);
		expect(readLock(path)?.sessionId).toBe("other");
		rmSync(claim);
		expect(acquireLock(path, "s1", { now: late }).info.sessionId).toBe("s1");
	});

	it.each([
		["a dead process on this host", 0, `{"pid":${2 ** 22 + 12345},"host":${JSON.stringify(hostname())}`],
		["a session on another host without heartbeats", LOCK_STALE_MS + 1, `{"pid":1,"host":"elsewhere"`],
	])("takes over the lock of %s as the version without claims wrote it", (_holder, ageMs, start) => {
		const path = lockPath();
		writeFileSync(path, `${start},"startedAt":"2026-01-01T00:00:00.000Z","heartbeatAt":"2026-01-01T00:00:00.000Z","sessionId":"session-a#0123abcd"}\n`);
		const lock = acquireLock(path, "s1", { now: clock(ageMs) });
		expect(readLock(path)).toEqual(lock.info);
		expect(readdirSync(dirname(path))).toEqual(["lock"]);
	});

	it("judges staleness from the heartbeat", () => {
		const info: LockInfo = { pid: 1, host: "h", startedAt: "x", heartbeatAt: new Date(t0).toISOString(), sessionId: "s" };
		expect(isStale(info, new Date(t0 + LOCK_STALE_MS))).toBe(false);
		expect(isStale(info, new Date(t0 + LOCK_STALE_MS + 1))).toBe(true);
		expect(isStale({ ...info, heartbeatAt: "garbage" }, new Date(t0))).toBe(true);
		expect(isStale(info, new Date(t0 + 10), 5)).toBe(true);
	});
});
