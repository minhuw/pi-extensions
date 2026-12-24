import { mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { createLockFile, type LockFile, readLockFile, removeLockFile, replaceLockFile } from "../../../lock-file.ts";
import { LOCK_STALE_MS } from "../config.ts";
import { syncDir, writeFileSynced } from "./files.ts";

export interface LockInfo { pid: number; host: string; startedAt: string; heartbeatAt: string; sessionId: string }
export interface RunLock {
	readonly info: LockInfo; heartbeat(): void; release(): void;
	/** Whether the lock file still names this handle's owner: false once released, removed, or taken over. */
	stillOwned(): boolean;
}
/**
 * Points between judging the lock file and acting on it: before a stale lock is claimed (`takeover`) and with that claim
 * held (`create`), before our own lock is claimed (`replace`) and with that claim held (`install`), before a release.
 */
type LockHookPoint = "takeover" | "create" | "replace" | "install" | "release";
export type LockHook = (point: LockHookPoint) => void;
/** `hook` is a test seam for simulating a competitor between steps. */
export interface LockOptions { now?: () => Date; staleMs?: number; hook?: LockHook }

const SLEEP = new Int32Array(new SharedArrayBuffer(4));

function parseLock(text: string): LockInfo | null {
	try {
		const value = JSON.parse(text) as Partial<LockInfo> | null;
		if (value && typeof value.pid === "number" && typeof value.host === "string" && typeof value.startedAt === "string"
			&& typeof value.heartbeatAt === "string" && typeof value.sessionId === "string") return value as LockInfo;
	} catch {}
	return null;
}

/** The lock's holder, or null when there is no lock or it is unreadable. */
export function readLock(path: string): LockInfo | null {
	const lock = readLockFile(path);
	return lock ? parseLock(lock.raw) : null;
}

export function isStale(info: LockInfo, now: Date, staleMs = LOCK_STALE_MS): boolean {
	return !(now.getTime() - Date.parse(info.heartbeatAt) <= staleMs);
}

function pidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

const owns = (current: LockInfo | null, info: LockInfo) => current?.sessionId === info.sessionId && current.startedAt === info.startedAt
	&& current.pid === info.pid && current.host === info.host;
const serialize = (info: LockInfo) => `${JSON.stringify(info)}\n`;

const write = (path: string, text: string) => writeFileSynced(path, text, "wx");

/** Creates the lock file exclusively; false when one already exists. */
function create(path: string, info: LockInfo): boolean {
	const created = createLockFile(path, serialize(info), write);
	if (created) syncDir(dirname(path));
	return created;
}

/**
 * Replaces the lock with `next` if it still is `current`; false when another session changed it or is taking it over.
 * A lock can go stale while its owner still runs, so the owner's heartbeat and release need the claim as a takeover does.
 */
function replace(path: string, current: LockFile, next: LockInfo, claimed?: () => void): boolean {
	const replaced = replaceLockFile(path, current, serialize(next), { write, claimed });
	if (replaced) syncDir(dirname(path));
	return replaced;
}

/**
 * Takes the lock, refreshes this process's own lock for the session, or takes over a stale one (heartbeat older than
 * `staleMs`, or a holder on this host whose process is gone); throws naming the holder when another live process owns it,
 * including another process resuming the same session.
 */
export function acquireLock(path: string, sessionId: string, options: LockOptions = {}): RunLock {
	const now = options.now ?? (() => new Date());
	const staleMs = options.staleMs ?? LOCK_STALE_MS;
	const hook = options.hook;
	const host = hostname();
	const make = (startedAt?: string): LockInfo => {
		const at = now().toISOString();
		return { pid: process.pid, host, startedAt: startedAt ?? at, heartbeatAt: at, sessionId };
	};
	mkdirSync(dirname(path), { recursive: true });
	for (let attempt = 0; attempt < 5; attempt++) {
		Atomics.wait(SLEEP, 0, 0, attempt * 20); // A session changing the lock needs a moment; then we can name it.
		const info = make();
		if (create(path, info)) return handle(path, info, now, hook);
		const current = readLockFile(path);
		if (!current) continue; // released between our create and read
		const holder = parseLock(current.raw);
		if (holder?.sessionId === sessionId && holder.pid === process.pid && holder.host === host) {
			const refreshed = make(holder.startedAt);
			hook?.("replace");
			if (replace(path, current, refreshed, () => hook?.("install"))) return handle(path, refreshed, now, hook);
			continue;
		}
		if (holder ? !isStale(holder, now(), staleMs) && !(holder.host === host && !pidAlive(holder.pid)) : now().getTime() - current.mtimeMs <= staleMs) {
			const age = holder ? Math.round((now().getTime() - Date.parse(holder.heartbeatAt)) / 1000) : 0;
			throw new Error(holder
				? `run is locked by session ${holder.sessionId} (pid ${holder.pid} on ${holder.host}, heartbeat ${age}s ago)`
				: `run lock ${path} is being written by another session`);
		}
		hook?.("takeover");
		if (replace(path, current, info, () => hook?.("create"))) return handle(path, info, now, hook);
	}
	throw new Error(`could not acquire run lock ${path}: another session is changing it; if none is, delete ${path}.*.claim`);
}

function lost(path: string, info: LockInfo): Error {
	const current = readLock(path);
	return new Error(`run lock lost${current && !owns(current, info) ? ` to session ${current.sessionId} (pid ${current.pid} on ${current.host})` : ""}`);
}

function handle(path: string, initial: LockInfo, now: () => Date, hook?: LockHook): RunLock {
	let info = initial;
	return {
		get info() { return info; },
		stillOwned: () => owns(readLock(path), info),
		heartbeat() {
			const current = readLockFile(path);
			if (!current || !owns(parseLock(current.raw), info)) throw lost(path, info);
			const next = { ...info, heartbeatAt: now().toISOString() };
			hook?.("replace");
			if (!replace(path, current, next, () => hook?.("install"))) throw lost(path, info);
			info = next;
		},
		release() {
			const current = readLockFile(path);
			if (!current || !owns(parseLock(current.raw), info)) return;
			hook?.("release");
			if (removeLockFile(path, current, { write })) syncDir(dirname(path));
		},
	};
}
