/**
 * schedule-store.ts — File-backed store for scheduled subagents.
 *
 * Session-scoped: each pi session owns its own schedules at
 * `<cwd>/.pi/subagent-schedules/<sessionId>.json`. `/new` starts a fresh
 * empty store; `/resume` reloads.
 *
 * Concurrency model lifted from pi-chonky-tasks/src/task-store.ts: every
 * mutation acquires a PID-based exclusion lock, re-reads the latest state
 * from disk, applies the change, atomic-writes via temp+rename, releases.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { ScheduledSubagent, ScheduleStoreData } from "./types.js";

const DEFAULT_LOCK_STALE_MS = 30_000;
const DEFAULT_LOCK_MAX_WAIT_MS = 1_500;
const DEFAULT_LOCK_RETRY_DELAY_MS = 5;
const MAX_LOCK_RETRY_DELAY_MS = 25;
// Earlier versions create a lock before writing it. A creator descheduled in between left it empty for
// up to 780 ms with 12 busy processes per core; the overall wait still caps this allowance.
const INVALID_LOCK_MAX_WAIT_MS = 1_000;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

export interface ScheduleLockOptions {
  /** Lock age in ms after which even a live-PID lock is treated as stale (default: 30_000). */
  staleMs?: number;
  /** Maximum time in ms to wait on a live foreign lock before throwing (default: 1_500). */
  maxWaitMs?: number;
  /** Base backoff delay in ms between retries (default: 5). */
  retryDelayMs?: number;
}

interface ParsedScheduleLock {
  pid: number;
  token?: string;
  ts?: number;
}

interface LockSnapshot {
  raw: string;
  ino: number;
  mtimeMs: number;
}

const activeLockTokens = new Set<string>();

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function isProcessRunning(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function parseLockContent(raw: string): ParsedScheduleLock | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const pid = Number.parseInt(trimmed, 10);
    return Number.isInteger(pid) && pid > 0 ? { pid } : null;
  }
  try {
    const parsed = JSON.parse(trimmed) as { pid?: unknown; token?: unknown; ts?: unknown };
    if (!parsed || typeof parsed !== "object") return null;
    const pid = parsed.pid;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
    const token = typeof parsed.token === "string" && parsed.token.length > 0 ? parsed.token : undefined;
    const ts = typeof parsed.ts === "number" && Number.isFinite(parsed.ts) ? parsed.ts : undefined;
    return {
      pid,
      ...(token !== undefined ? { token } : {}),
      ...(ts !== undefined ? { ts } : {}),
    };
  } catch {
    return null;
  }
}

function readLockSnapshot(lockPath: string): LockSnapshot | undefined {
  let fd: number;
  try {
    fd = openSync(lockPath, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const st = fstatSync(fd);
    const raw = readFileSync(fd, "utf8");
    return { raw, ino: st.ino, mtimeMs: st.mtimeMs };
  } finally {
    closeSync(fd);
  }
}

function isLockStale(
  parsed: ParsedScheduleLock | null,
  mtimeMs: number,
  staleMs: number,
  nowMs: number,
): boolean {
  if (!parsed) {
    return nowMs - mtimeMs >= staleMs;
  }
  if (parsed.token && activeLockTokens.has(parsed.token)) {
    return false;
  }
  if (parsed.pid === process.pid) {
    return true;
  }
  if (!isProcessRunning(parsed.pid)) {
    return true;
  }
  const lockTs = parsed.ts ?? mtimeMs;
  return nowMs - lockTs >= staleMs;
}

/** Create a lock or claim file together with its content, so one of ours is never seen without its PID. */
function createLockExclusive(path: string, token: string): boolean {
  const tmp = `${path}.${token}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({ pid: process.pid, token, ts: Date.now() }), { mode: 0o600 });
    linkSync(tmp, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    try { unlinkSync(tmp); } catch { /* ignore */ }
  }
}

/**
 * Try to claim the lock (or claim) file with content `raw`; returns the claim's path.
 * `token` must not be the one in `raw`: a claim is itself claimed by its content.
 */
function tryClaim(lockPath: string, raw: string, token: string): string | undefined {
  const claimPath = `${lockPath}.${createHash("sha256").update(raw).digest("hex").slice(0, 32)}.claim`;
  if (createLockExclusive(claimPath, token)) return claimPath;
  const claim = readLockSnapshot(claimPath);
  // No age makes a claim stale: a slow claimant may still act on it, only a dead one cannot.
  return claim && tryReplaceStale(lockPath, claimPath, claim, Infinity, token) ? claimPath : undefined;
}

/**
 * Put a file with our `token` in the place of the stale one at `path`: the lock, or a dead process's claim.
 *
 * This cannot take away a lock that is not stale. Only the holder of the claim on a file may replace or
 * remove it, and that includes a live owner's release. The claim is named after the file's content, which no
 * later lock repeats because of its token. So if the file still has that content once we hold the claim, nobody
 * else can change it before our rename, which installs our file and gives up the claim in one step.
 *
 * A process that dies holding a claim has left the stale file in place. Its claim is stale from then on and is
 * replaced in the same way, under a claim of its own.
 */
function tryReplaceStale(
  lockPath: string,
  path: string,
  stale: LockSnapshot,
  staleMs: number,
  token: string,
): boolean {
  const isStale = (file: LockSnapshot) => isLockStale(parseLockContent(file.raw), file.mtimeMs, staleMs, Date.now());
  if (!isStale(stale)) return false;
  const claimPath = tryClaim(lockPath, stale.raw, token);
  if (!claimPath) return false;
  let replaced = false;
  try {
    const current = readLockSnapshot(path);
    if (current?.raw === stale.raw && isStale(current)) {
      renameSync(claimPath, path);
      replaced = true;
    }
  } finally {
    if (!replaced) unlinkSync(claimPath);
  }
  return replaced;
}

export function acquireLock(lockPath: string, options?: ScheduleLockOptions): string {
  const staleMs = options?.staleMs ?? DEFAULT_LOCK_STALE_MS;
  const maxWaitMs = options?.maxWaitMs ?? DEFAULT_LOCK_MAX_WAIT_MS;
  const baseDelayMs = Math.max(1, options?.retryDelayMs ?? DEFAULT_LOCK_RETRY_DELAY_MS);
  const deadline = Date.now() + maxWaitMs;
  const token = randomUUID();
  let invalidLock: { ino: number; mtimeMs: number; deadline: number } | undefined;
  let attempt = 0;

  while (true) {
    if (createLockExclusive(lockPath, token)) {
      activeLockTokens.add(token);
      return token;
    }

    let snapshot: LockSnapshot | undefined;
    try {
      snapshot = readLockSnapshot(lockPath);
    } catch {
      // unreadable lock: never unlink or rename what we can't prove stale
      throw new Error(`Schedule store lock is unreadable: ${lockPath}`);
    }
    if (!snapshot) {
      continue;
    }

    if (tryReplaceStale(lockPath, lockPath, snapshot, staleMs, token)) {
      activeLockTokens.add(token);
      return token;
    }

    const parsed = parseLockContent(snapshot.raw);
    if (!parsed) {
      // empty/garbage content may be the brief create-write race window, not staleness.
      // A lock written, released or replaced since differs in inode or mtime, so a new one starts its own allowance.
      if (invalidLock?.ino !== snapshot.ino || invalidLock.mtimeMs !== snapshot.mtimeMs) {
        invalidLock = {
          ino: snapshot.ino,
          mtimeMs: snapshot.mtimeMs,
          deadline: Math.min(deadline, Date.now() + INVALID_LOCK_MAX_WAIT_MS),
        };
      }
      const invalidRemaining = invalidLock.deadline - Date.now();
      if (invalidRemaining <= 0) {
        throw new Error(`Schedule store lock has no valid PID: ${lockPath}`);
      }
      sleepSync(Math.min(invalidRemaining, baseDelayMs));
      attempt += 1;
      continue;
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`Schedule store is locked by live process ${parsed.pid}: ${lockPath}`);
    }

    const backoff = Math.min(MAX_LOCK_RETRY_DELAY_MS, baseDelayMs * Math.min(5, attempt + 1));
    const jitter = Math.floor(Math.random() * baseDelayMs);
    sleepSync(Math.min(remaining, backoff + jitter));
    attempt += 1;
  }
}

export function releaseLock(lockPath: string, token: string): void {
  activeLockTokens.delete(token);
  try {
    const snapshot = readLockSnapshot(lockPath);
    if (!snapshot) return;
    const parsed = parseLockContent(snapshot.raw);
    if (parsed?.token !== token || parsed.pid !== process.pid) return;
    const claimPath = tryClaim(lockPath, snapshot.raw, randomUUID());
    if (!claimPath) return; // another process found this lock past its stale age and is replacing it
    try {
      if (readLockSnapshot(lockPath)?.raw === snapshot.raw) unlinkSync(lockPath);
    } finally {
      unlinkSync(claimPath);
    }
  } catch {
    /* ignore */
  }
}

/** Resolve the storage path for a session-scoped store. */
export function resolveStorePath(cwd: string, sessionId: string): string {
  return join(cwd, ".pi", "subagent-schedules", `${sessionId}.json`);
}

export class ScheduleStore {
  readonly filePath: string;
  private lockPath: string;
  private jobs = new Map<string, ScheduledSubagent>();

  constructor(filePath: string) {
    this.filePath = filePath;
    this.lockPath = filePath + ".lock";
    this.load();
  }

  /** Create the backing directory lazily — only when we're about to persist. */
  private ensureDir(): void {
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    try {
      writeFileSync(join(dir, ".gitignore"), "*\n", { flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }

  /** Load from disk into the in-memory cache. Silent on parse errors. */
  private load(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const data: ScheduleStoreData = JSON.parse(readFileSync(this.filePath, "utf-8"));
      this.jobs.clear();
      for (const j of data.jobs ?? []) this.jobs.set(j.id, j);
    } catch { /* corrupt — start fresh, next save rewrites */ }
  }

  /** Atomic write via unique temp file + rename (POSIX-atomic). */
  private save(): void {
    const data: ScheduleStoreData = { version: 1, jobs: [...this.jobs.values()] };
    const tmp = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(data, null, 2));
      renameSync(tmp, this.filePath);
    } finally {
      try { unlinkSync(tmp); } catch { /* ignore */ }
    }
  }

  /** Acquire lock → reload → mutate → save → release. */
  private withLock<T>(fn: () => T): T {
    this.ensureDir();
    const token = acquireLock(this.lockPath);
    try {
      this.load();
      const result = fn();
      this.save();
      return result;
    } finally {
      releaseLock(this.lockPath, token);
    }
  }

  /** Read-only — returns a snapshot of the in-memory cache. */
  list(): ScheduledSubagent[] {
    return [...this.jobs.values()];
  }

  /** Read-only check — uses the cache. */
  hasName(name: string, exceptId?: string): boolean {
    for (const j of this.jobs.values()) {
      if (j.id !== exceptId && j.name === name) return true;
    }
    return false;
  }

  get(id: string): ScheduledSubagent | undefined {
    return this.jobs.get(id);
  }

  add(job: ScheduledSubagent): void {
    this.withLock(() => {
      this.jobs.set(job.id, job);
    });
  }

  update(id: string, patch: Partial<ScheduledSubagent>): ScheduledSubagent | undefined {
    // No-op fast path — an unknown id changes nothing, so don't lock or touch
    // disk (which would otherwise lazily create the backing directory).
    if (!this.jobs.has(id)) return undefined;
    return this.withLock(() => {
      const existing = this.jobs.get(id);
      if (!existing) return undefined;
      const updated = { ...existing, ...patch };
      this.jobs.set(id, updated);
      return updated;
    });
  }

  remove(id: string): boolean {
    // No-op fast path — see update().
    if (!this.jobs.has(id)) return false;
    return this.withLock(() => this.jobs.delete(id));
  }

  /** Delete the backing file (used when no jobs remain, optional cleanup). */
  deleteFileIfEmpty(): void {
    if (this.jobs.size === 0 && existsSync(this.filePath)) {
      try { unlinkSync(this.filePath); } catch { /* ignore */ }
    }
  }
}
