import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { lstat, mkdir, readdir, readFile, readlink, realpath } from "node:fs/promises";
import * as path from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { assertNoMovedHold, holdRetention, pruneStaleHolds, validHolds, validPid, type WorkspaceHold } from "./holds.ts";
import { assertNoLinuxMounts, inspectManagedInventory, parsePorcelainV1Z, type GitStatusEntry, type ManagedInventory } from "./inventory.ts";
import {
	ensureWorkspacesClosure,
	readProjectPolicy,
	resolveCanonicalPath,
	workspacesDir,
	writeJsonAtomicSync,
} from "./policy.ts";
import { hashReviewedFile } from "./recovery.ts";
import { sameDirectory } from "./sandbox-grants.ts";

const execFileAsync = promisify(execFile);

/** Lifecycle tunables. These are starting guesses; the `pi-extensions.workspace` telemetry entries exist to tune them. */
export const WORKSPACE_LIMITS = {
	/** Workspaces one session may hold (own, not released, not pinned) at once. */
	maxHeldPerSession: 3,
	/** Minimum time between automatic sweeps of one project. */
	sweepIntervalMs: 6 * 3600_000,
	/** REVIEW workspaces left after a sweep at which the user is told to run `/workspace gc`. */
	reviewNoticeThreshold: 10,
} as const;

export interface WorkspaceEntry {
	name: string;
	path: string;
	/** The original directory identity, only for workspaces created by the tool. */
	managedId?: string;
	/** Protected write authority, independent of eligibility for managed cleanup. */
	directoryId?: string;
	owner?: string;
	holds?: WorkspaceHold[];
	purpose?: string;
	sessionId?: string;
	pid?: number;
	createdAt: string;
	lastAccessedAt: string;
	closedAt?: string;
	releasedAt?: string;
	pinned: boolean;
	ttlMs: number;
}

export type WorkspaceSafetyStatus = "PINNED" | "ACTIVE" | "SAFE" | "REVIEW";

export interface WorkspaceSafetyReport {
	entry: WorkspaceEntry;
	status: WorkspaceSafetyStatus;
	reasons: string[];
	/** A REVIEW caused by a failed check or lock cannot be overridden by confirmation. */
	removalBlocked?: boolean;
	/** Filesystem metadata and Git state observed by this inspection, never persisted. */
	snapshot?: string;
	inventory?: Extract<ManagedInventory, { eligible: true }> & { head?: string };
	recoveryId?: string;
	isWorktree: boolean;
	worktreeMainRepo?: string;
	sizeBytes: number;
}

export interface CreateOrTouchWorkspaceInput {
	name: string;
	source?: "tool" | "guard";
	purpose?: string;
	sessionId?: string;
	pid?: number;
	ttlMs?: number;
	pinned?: boolean;
	now?: Date;
	/** Refuse with `WorkspaceQuotaError` when the session would start holding more than this many workspaces. */
	maxHeld?: number;
	/** Open sessions of this process: a workspace another of them holds keeps its owner. */
	activeSessionIds?: ReadonlySet<string>;
}

export interface WorkspaceTouchResult {
	entry: WorkspaceEntry;
	/** The registry entry is new, or the session did not hold it before this call. */
	acquired: boolean;
	/** Another live owner holds the workspace, so the call only updated `lastAccessedAt`. */
	ownedByOther: boolean;
	/** Names the session holds after this call. */
	held: string[];
	projectTotal: number;
}

export interface InspectWorkspaceSafetyOptions {
	activeSessionIds?: ReadonlySet<string>;
	now?: number;
	checkPid?: boolean;
}

export interface ReleaseWorkspaceOptions {
	sessionId?: string;
	owner?: string;
	activeSessionIds?: ReadonlySet<string>;
	checkPid?: boolean;
}

export class WorkspaceOwnershipError extends Error {
	readonly workspaceName: string;
	readonly reason: string;

	constructor(workspaceName: string, reason: string) {
		super(`Refusing to release workspace "${workspaceName}": ${reason}.`);
		this.name = "WorkspaceOwnershipError";
		this.workspaceName = workspaceName;
		this.reason = reason;
	}
}

/** Require real directories at their exact paths, including every ancestor under the canonical project. */
export function directoryIdentity(dir: string): string {
	const st = fs.lstatSync(dir, { bigint: true });
	if (!st.isDirectory() || fs.realpathSync(dir) !== dir) throw new Error(`invalid workspace directory: ${dir}`);
	return `${st.dev}:${st.ino}:${st.birthtimeNs}`;
}

export function registryFilePath(cwd: string): string {
	return path.join(workspacesDir(cwd), ".registry.json");
}

export function registryLockFilePath(cwd: string): string {
	return path.join(workspacesDir(cwd), ".registry.lock");
}

export interface RegistryLockOptions {
	/** Age in ms after which an empty or malformed lock can be reclaimed (default: 30_000). */
	staleMs?: number;
	/** Maximum time in ms to wait to acquire the lock before throwing (default: 10_000). */
	timeoutMs?: number;
	/** Base backoff delay in ms between acquisition retries (default: 5). */
	retryDelayMs?: number;
}

const DEFAULT_REGISTRY_LOCK_STALE_MS = 30_000;
const DEFAULT_REGISTRY_LOCK_TIMEOUT_MS = 10_000;
const DEFAULT_REGISTRY_LOCK_RETRY_MS = 5;
const MAX_REGISTRY_LOCK_RETRY_MS = 50;
const MAX_STALE_RECOVERY_ATTEMPTS = 100;

interface RegistryLockPayload {
	pid: number;
	token?: string;
}

const registryLockContext = new AsyncLocalStorage<Set<string>>();
const inProcessRegistryQueues = new Map<string, Promise<void>>();

function parseRegistryLockContent(raw: string): RegistryLockPayload | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	if (/^\d+$/.test(trimmed)) {
		const pid = Number.parseInt(trimmed, 10);
		return Number.isInteger(pid) && pid > 0 ? { pid } : null;
	}
	try {
		const parsed = JSON.parse(trimmed) as { pid?: unknown; token?: unknown };
		if (!parsed || typeof parsed !== "object") return null;
		const pid = parsed.pid;
		if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
		const token = typeof parsed.token === "string" && parsed.token.length > 0 ? parsed.token : undefined;
		return { pid, token };
	} catch {
		return null;
	}
}

function readLockFileSnapshot(lockPath: string): { raw: string; mtimeMs: number } | undefined {
	let fd: number;
	try {
		fd = fs.openSync(lockPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	try {
		const st = fs.fstatSync(fd);
		if (!st.isFile()) throw new Error("expected a regular lock file");
		const raw = fs.readFileSync(fd, "utf8");
		return { raw, mtimeMs: st.mtimeMs };
	} finally {
		fs.closeSync(fd);
	}
}

function isRegistryLockStale(
	parsed: RegistryLockPayload | null,
	mtimeMs: number,
	staleMs: number,
	nowMs: number,
): boolean {
	if (!parsed) {
		return nowMs - mtimeMs >= staleMs;
	}
	// Another loader in this process can own a valid lock, including across a reload.
	return !isPidAlive(parsed.pid);
}

function createLockFileExclusive(lockPath: string, token: string): void {
	const payload = JSON.stringify({ pid: process.pid, token, ts: Date.now() });
	const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR, 0o600);
	try {
		fs.writeFileSync(fd, payload, "utf8");
	} catch (error) {
		try {
			fs.closeSync(fd);
		} catch {
			// Ignore close error.
		}
		try {
			fs.unlinkSync(lockPath);
		} catch {
			// Ignore cleanup error.
		}
		throw error;
	}
	fs.closeSync(fd);
}

function tryRecoverStaleRegistryLock(lockPath: string, staleMs: number): boolean {
	const claimPath = `${lockPath}.stale.${process.pid}.${randomUUID()}`;
	try {
		fs.renameSync(lockPath, claimPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return true;
		}
		throw error;
	}

	// Verify the claimed lock is still stale before deleting it; removing claimPath
	// never unlinks a fresh lock created at lockPath after our rename.
	try {
		const snapshot = readLockFileSnapshot(claimPath);
		if (!snapshot) return true;
		const parsed = parseRegistryLockContent(snapshot.raw);
		if (isRegistryLockStale(parsed, snapshot.mtimeMs, staleMs, Date.now())) {
			try {
				fs.unlinkSync(claimPath);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			return true;
		}
		// A live contender replaced lockPath right before our rename — restore without overwriting a newer lock.
		try {
			fs.linkSync(claimPath, lockPath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
				try {
					fs.renameSync(claimPath, lockPath);
					return false;
				} catch {
					// Best-effort restore failed; fall through to remove claimPath.
				}
			}
		}
		try {
			fs.unlinkSync(claimPath);
		} catch {
			// Ignore cleanup error.
		}
		return false;
	} catch (error) {
		try {
			fs.unlinkSync(claimPath);
		} catch {
			// Ignore cleanup error.
		}
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
		throw error;
	}
}

async function acquireRegistryLockFile(lockPath: string, options?: RegistryLockOptions): Promise<string> {
	const staleMs = options?.staleMs ?? DEFAULT_REGISTRY_LOCK_STALE_MS;
	const timeoutMs = options?.timeoutMs ?? DEFAULT_REGISTRY_LOCK_TIMEOUT_MS;
	const baseDelayMs = Math.max(1, options?.retryDelayMs ?? DEFAULT_REGISTRY_LOCK_RETRY_MS);
	const deadline = Date.now() + timeoutMs;
	const token = randomUUID();
	let attempt = 0;
	let recoveryAttempts = 0;

	while (true) {
		try {
			createLockFileExclusive(lockPath, token);
			return token;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
				throw error;
			}
		}

		let snapshot: { raw: string; mtimeMs: number } | undefined;
		try {
			snapshot = readLockFileSnapshot(lockPath);
		} catch (error) {
			throw new Error(`Workspace registry lock is unreadable: ${lockPath}`, { cause: error });
		}
		if (!snapshot) {
			continue;
		}

		const parsed = parseRegistryLockContent(snapshot.raw);
		if (isRegistryLockStale(parsed, snapshot.mtimeMs, staleMs, Date.now()) && recoveryAttempts < MAX_STALE_RECOVERY_ATTEMPTS) {
			recoveryAttempts += 1;
			if (tryRecoverStaleRegistryLock(lockPath, staleMs)) {
				continue;
			}
		}

		const remainingMs = deadline - Date.now();
		if (remainingMs <= 0) {
			const ownerInfo = parsed ? `pid ${parsed.pid}` : "unknown owner";
			throw new Error(`Timed out acquiring workspace registry lock (${ownerInfo}): ${lockPath}`);
		}

		const backoff = Math.min(MAX_REGISTRY_LOCK_RETRY_MS, baseDelayMs * Math.min(8, attempt + 1));
		const jitter = Math.floor(Math.random() * baseDelayMs);
		const delay = Math.min(remainingMs, backoff + jitter);
		attempt += 1;
		await new Promise<void>((resolve) => setTimeout(resolve, delay));
	}
}

function releaseRegistryLock(lockPath: string, token: string): void {
	try {
		const snapshot = readLockFileSnapshot(lockPath);
		if (!snapshot) return;
		const parsed = parseRegistryLockContent(snapshot.raw);
		if (parsed && parsed.token === token && parsed.pid === process.pid) {
			fs.unlinkSync(lockPath);
		}
	} catch {
		// Never throw from release if the lock is already gone, replaced, or unreadable.
	}
}

/** Detached launch callbacks must queue a new transaction even if called synchronously during spawn. */
export function outsideRegistryLock<T>(fn: () => T): T {
	return registryLockContext.exit(fn);
}

export function checkWorkspaceRoot(cwd: string): string {
	const root = workspacesDir(cwd);
	for (const dir of [path.dirname(root), root]) {
		if (fs.lstatSync(dir, { throwIfNoEntry: false })) directoryIdentity(dir);
	}
	return root;
}

/**
 * Serializes read-modify-write operations on `<projectDir>/.pi/workspaces/.registry.json`
 * both within this process and across concurrent Pi processes via an exclusive lockfile.
 * Nested calls on the same project within the same async execution context re-enter safely.
 */
export async function withRegistryLock<T>(
	projectDir: string,
	fn: () => Promise<T> | T,
	options?: RegistryLockOptions,
): Promise<T> {
	const canonicalDir = resolveCanonicalPath(projectDir);
	const held = registryLockContext.getStore();
	if (held?.has(canonicalDir)) {
		return await fn();
	}

	const prev = inProcessRegistryQueues.get(canonicalDir) ?? Promise.resolve();
	let releaseQueue!: () => void;
	const current = new Promise<void>((resolve) => {
		releaseQueue = resolve;
	});
	const tail = prev.then(() => current);
	inProcessRegistryQueues.set(canonicalDir, tail);

	await prev;
	try {
		checkWorkspaceRoot(canonicalDir);
		await ensureWorkspacesClosure(canonicalDir);
		const lockPath = registryLockFilePath(canonicalDir);
		const token = await acquireRegistryLockFile(lockPath, options);
		const nextHeld = new Set(held);
		nextHeld.add(canonicalDir);
		try {
			return await registryLockContext.run(nextHeld, fn);
		} finally {
			nextHeld.delete(canonicalDir);
			releaseRegistryLock(lockPath, token);
		}
	} finally {
		releaseQueue();
		if (inProcessRegistryQueues.get(canonicalDir) === tail) {
			inProcessRegistryQueues.delete(canonicalDir);
		}
	}
}

export function projectsIndexFilePath(agentDir?: string): string {
	return path.join(agentDir ?? getAgentDir(), "workspaces-index.json");
}

export function validateWorkspaceName(name: string): string {
	const trimmed = name.trim();
	if (
		!trimmed ||
		trimmed.startsWith(".") ||
		trimmed === "policy.json" ||
		/[\\/]/.test(trimmed) ||
		trimmed.includes("..") ||
		/[\x00-\x1f\x7f]/.test(trimmed) ||
		/[*?[\]{}]/.test(trimmed)
	) {
		throw new Error(
			`Invalid workspace name "${name}": must be a single non-hidden directory name without path separators, "..", or glob characters (* ? [ ] { }).`,
		);
	}
	return trimmed;
}

export async function readProjectsIndex(agentDir?: string): Promise<string[]> {
	const indexFile = projectsIndexFilePath(agentDir);
	try {
		const raw = JSON.parse(await readFile(indexFile, "utf8")) as { projects?: unknown } | unknown[] | null;
		const list = Array.isArray(raw) ? raw : Array.isArray(raw?.projects) ? raw.projects : [];
		return [...new Set(list.filter((item): item is string => typeof item === "string" && item.trim().length > 0))];
	} catch {
		return [];
	}
}

export async function registerProjectInIndex(cwd: string, agentDir?: string): Promise<string[]> {
	const canonicalCwd = resolveCanonicalPath(cwd);
	const current = await readProjectsIndex(agentDir);
	const projects = [...new Set([...current, canonicalCwd])];
	writeJsonAtomicSync(projectsIndexFilePath(agentDir), { projects });
	return projects;
}

export async function pruneProjectsIndex(agentDir?: string): Promise<{ kept: string[]; removed: string[] }> {
	const current = await readProjectsIndex(agentDir);
	const kept: string[] = [];
	const removed: string[] = [];

	for (const projectPath of current) {
		const wsDir = path.join(projectPath, ".pi", "workspaces");
		if (fs.existsSync(projectPath) && fs.existsSync(wsDir)) {
			kept.push(resolveCanonicalPath(projectPath));
		} else {
			removed.push(projectPath);
		}
	}

	const uniqueKept = [...new Set(kept)];
	writeJsonAtomicSync(projectsIndexFilePath(agentDir), { projects: uniqueKept });
	return { kept: uniqueKept, removed };
}

export interface RegistryState {
	entries: WorkspaceEntry[];
	/** When the automatic sweep last finished for this project (ISO time). */
	lastSweepAt?: string;
}

export async function readRegistry(cwd: string): Promise<WorkspaceEntry[]> {
	return (await readRegistryState(cwd)).entries;
}

function validTimestamp(value: unknown): boolean {
	return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isRegistryEntry(value: unknown): value is WorkspaceEntry {
	if (!value || typeof value !== "object") return false;
	const entry = value as Partial<WorkspaceEntry>;
	return (
		typeof entry.name === "string" && entry.name.length > 0 && path.basename(entry.name) === entry.name &&
		!entry.name.startsWith(".") && entry.name !== "policy.json" &&
		typeof entry.path === "string" && path.isAbsolute(entry.path) &&
		(entry.managedId === undefined || (typeof entry.managedId === "string" && /^\d+:\d+:\d+$/.test(entry.managedId))) &&
		(entry.directoryId === undefined || (typeof entry.directoryId === "string" && /^\d+:\d+:\d+$/.test(entry.directoryId))) &&
		(entry.owner === undefined || (typeof entry.owner === "string" && entry.owner.length > 0 && !!entry.sessionId && !!entry.directoryId)) &&
		(entry.holds === undefined || (!!entry.directoryId && validHolds(entry.holds))) &&
		(entry.purpose === undefined || typeof entry.purpose === "string") &&
		(entry.sessionId === undefined || (typeof entry.sessionId === "string" && entry.sessionId.length > 0)) &&
		(entry.pid === undefined || (
			validPid(entry.pid) &&
			entry.closedAt === undefined && entry.releasedAt === undefined
		)) &&
		validTimestamp(entry.createdAt) && validTimestamp(entry.lastAccessedAt) &&
		(entry.closedAt === undefined || validTimestamp(entry.closedAt)) &&
		(entry.releasedAt === undefined || validTimestamp(entry.releasedAt)) &&
		typeof entry.pinned === "boolean" &&
		typeof entry.ttlMs === "number" && Number.isFinite(entry.ttlMs) && entry.ttlMs >= 0
	);
}

export async function readRegistryState(cwd: string): Promise<RegistryState> {
	const file = registryFilePath(cwd);
	try {
		checkWorkspaceRoot(cwd);
		const stat = fs.lstatSync(file, { throwIfNoEntry: false });
		if (!stat) return { entries: [] };
		if (!stat.isFile() || stat.nlink !== 1 || fs.realpathSync.native(file) !== file) throw new Error("expected a regular file");
		const raw = JSON.parse(await readFile(file, { encoding: "utf8", flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW })) as
			{ workspaces?: unknown; lastSweepAt?: unknown } | unknown[] | null;
		const entries = Array.isArray(raw) ? raw : raw?.workspaces;
		const lastSweepAt = Array.isArray(raw) ? undefined : raw?.lastSweepAt;
		if (!Array.isArray(entries) || !entries.every(isRegistryEntry)) throw new Error("invalid workspace records");
		if (new Set(entries.map((entry) => entry.name)).size !== entries.length) throw new Error("duplicate workspace name");
		if (lastSweepAt !== undefined && !validTimestamp(lastSweepAt)) throw new Error("invalid lastSweepAt");
		return { entries, ...(typeof lastSweepAt === "string" ? { lastSweepAt } : {}) };
	} catch (error) {
		throw new Error(`Cannot read workspace registry ${file}: ${error instanceof Error ? error.message : error}`, { cause: error });
	}
}

/** Commit a complete state under the project lock. Launch transactions must never depend on the projects index. */
export function writeRegistryStateUnlocked(cwd: string, { lastSweepAt, entries }: RegistryState): void {
	checkWorkspaceRoot(cwd);
	writeJsonAtomicSync(registryFilePath(cwd), { ...(lastSweepAt ? { lastSweepAt } : {}), workspaces: entries });
}

/** The caller must hold the project registry lock. */
export async function writeRegistryUnlocked(cwd: string, entries: WorkspaceEntry[], agentDir?: string): Promise<void> {
	const state = await readRegistryState(cwd);
	for (const current of state.entries) {
		if (!holdRetention(current)) continue;
		const next = entries.find((entry) => entry.name === current.name);
		if (!next || next.directoryId !== current.directoryId || current.sessionId !== next.sessionId ||
			current.owner !== next.owner || !isDeepStrictEqual(current.holds, next.holds)) {
			throw new Error(`Cannot replace process group holds for workspace "${current.name}".`);
		}
	}
	writeRegistryStateUnlocked(cwd, { ...state, entries });
	await registerProjectInIndex(cwd, agentDir);
}

export async function writeRegistry(cwd: string, entries: WorkspaceEntry[], agentDir?: string): Promise<void> {
	return withRegistryLock(cwd, () => writeRegistryUnlocked(cwd, entries, agentDir));
}

/** Stamps the automatic sweep without indexing the project: a project with no workspaces stays out of the index. */
export async function recordWorkspaceSweep(cwd: string, at: Date): Promise<void> {
	return withRegistryLock(cwd, async () => {
		const { entries } = await readRegistryState(cwd);
		writeRegistryStateUnlocked(cwd, { lastSweepAt: at.toISOString(), entries });
	});
}

/** A session holds a workspace it owns that is neither released nor pinned; held workspaces count toward its quota. */
export function isHeldBy(entry: WorkspaceEntry, sessionId: string): boolean {
	return entry.sessionId === sessionId && !entry.releasedAt && !entry.pinned;
}

export function heldWorkspaceNames(entries: readonly WorkspaceEntry[], sessionId: string): string[] {
	return entries.filter((entry) => isHeldBy(entry, sessionId)).map((entry) => entry.name);
}

/** Returns the pid of another running process that still owns `entry`, unless the pid check is disabled. */
function liveOwnerPid(entry: WorkspaceEntry, checkPid = true): number | undefined {
	if (!checkPid || entry.closedAt || entry.pid === undefined || entry.pid === process.pid) return undefined;
	return isPidAlive(entry.pid) ? entry.pid : undefined;
}

/**
 * Whether a session other than `sessionId` holds `entry` and is still alive: open in this process, or recorded
 * with another process's pid that is still running. Such a workspace keeps its owner when `sessionId` touches it.
 */
export function hasLiveOtherOwner(
	entry: WorkspaceEntry,
	sessionId: string,
	activeSessionIds: ReadonlySet<string> = new Set(),
): boolean {
	if (!entry.sessionId || entry.sessionId === sessionId || !isHeldBy(entry, entry.sessionId)) return false;
	if (activeSessionIds.has(entry.sessionId)) return true;
	return liveOwnerPid(entry) !== undefined;
}

export class WorkspaceQuotaError extends Error {
	readonly requested: string[];
	readonly held: string[];
	readonly limit: number;

	constructor(requested: string[], held: string[], limit: number) {
		super(
			`Workspace quota reached: this session already holds ${held.length} of ${limit} workspaces (${held.join(", ")}), so it cannot start holding ${requested.map((name) => `"${name}"`).join(", ")}. Call workspace({action: "release", name}) for one you no longer need (release deletes it when it is clean) or workspace({action: "pin", name}) to keep it outside the quota, then retry.`,
		);
		this.name = "WorkspaceQuotaError";
		this.requested = requested;
		this.held = held;
		this.limit = limit;
	}
}

/**
 * Throws `WorkspaceQuotaError` when holding `names` would put `sessionId` over `limit`. Re-touching a held
 * workspace never counts, and neither does touching one a live session holds (it keeps its owner).
 */
export function assertWorkspaceQuota(
	entries: readonly WorkspaceEntry[],
	sessionId: string,
	names: readonly string[],
	limit: number,
	options?: { pinned?: boolean; activeSessionIds?: ReadonlySet<string> },
): void {
	if (options?.pinned) return;
	const held = heldWorkspaceNames(entries, sessionId);
	const requested = [...new Set(names)].filter((name) => {
		const existing = entries.find((entry) => entry.name === name);
		// Touching keeps a pinned workspace pinned, so it is never held.
		if (held.includes(name) || existing?.pinned) return false;
		return !(existing && hasLiveOtherOwner(existing, sessionId, options?.activeSessionIds));
	});
	if (requested.length > 0 && held.length + requested.length > limit) {
		throw new WorkspaceQuotaError(requested, held, limit);
	}
}

export async function touchWorkspace(
	cwd: string,
	input: CreateOrTouchWorkspaceInput,
	agentDir?: string,
): Promise<WorkspaceTouchResult> {
	const name = validateWorkspaceName(input.name);
	return withRegistryLock(cwd, async () => {
		const entries = await readRegistry(cwd);
		const sessionId = input.sessionId;
		if (sessionId !== undefined && input.maxHeld !== undefined) {
			assertWorkspaceQuota(entries, sessionId, [name], input.maxHeld, {
				pinned: input.pinned === true,
				activeSessionIds: input.activeSessionIds,
			});
		}
		const wasHeld = sessionId !== undefined && entries.some((entry) => entry.name === name && isHeldBy(entry, sessionId));
		const wsRoot = await ensureWorkspacesClosure(cwd);
		const wsPath = path.join(wsRoot, name);
		const existingIndex = entries.findIndex((entry) => entry.name === name);
		const existing = entries[existingIndex];
		if (entries.some((entry) => entry.holds?.length)) {
			const identity = fs.lstatSync(wsPath, { throwIfNoEntry: false }) && directoryIdentity(wsPath);
			if (identity) assertNoMovedHold(entries, name, identity);
			if (existing && holdRetention(existing) && (existing.closedAt || existing.releasedAt ||
				existing.sessionId !== sessionId || !sameDirectory(existing.directoryId, identity) || existing.pid !== process.pid)) {
				throw new Error(`Workspace "${name}" is held by a process group.`);
			}
		}
		// Recursive mkdir returns the first directory it created, or undefined for an existing directory.
		const created = await mkdir(wsPath, { recursive: true });
		const managedId = existingIndex < 0 && input.source === "tool" && created === wsPath
			? directoryIdentity(wsPath) : undefined;

		const policy = await readProjectPolicy(cwd);
		const nowIso = (input.now ?? new Date()).toISOString();

		const ownedByOther =
			existingIndex >= 0 &&
			sessionId !== undefined &&
			hasLiveOtherOwner(entries[existingIndex]!, sessionId, input.activeSessionIds);
		let updatedEntry: WorkspaceEntry;

		if (ownedByOther) {
			// No transfer away from a live owner: only the access time moves.
			updatedEntry = { ...entries[existingIndex]!, lastAccessedAt: nowIso };
			entries[existingIndex] = updatedEntry;
		} else if (existingIndex >= 0) {
			const prev = entries[existingIndex]!;
			updatedEntry = {
				...prev,
				name,
				path: wsPath,
				...(input.purpose !== undefined ? { purpose: input.purpose } : {}),
				...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
				...(input.pid !== undefined ? { pid: input.pid } : {}),
				lastAccessedAt: nowIso,
				pinned: input.pinned ?? prev.pinned,
				ttlMs: input.ttlMs ?? prev.ttlMs,
			};
			// An unprotected touch must not revive a grant when it transfers or reopens a lease.
			if (prev.closedAt || prev.releasedAt || prev.sessionId !== updatedEntry.sessionId || prev.pid !== updatedEntry.pid) {
				delete updatedEntry.owner;
			}
			delete updatedEntry.closedAt;
			delete updatedEntry.releasedAt;
			entries[existingIndex] = updatedEntry;
		} else {
			updatedEntry = {
				name,
				path: wsPath,
				...(input.purpose !== undefined ? { purpose: input.purpose } : {}),
				...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
				...(input.pid !== undefined ? { pid: input.pid } : {}),
				...(managedId ? { managedId } : {}),
				createdAt: nowIso,
				lastAccessedAt: nowIso,
				pinned: input.pinned ?? false,
				ttlMs: input.ttlMs ?? policy.defaultTtlMs ?? (managedId ? 24 * 3600_000 : 0),
			};
			entries.push(updatedEntry);
		}

		await writeRegistryUnlocked(cwd, entries, agentDir);
		return {
			entry: updatedEntry,
			acquired: existingIndex < 0 || (sessionId !== undefined && !wasHeld && !ownedByOther),
			ownedByOther,
			held: sessionId !== undefined ? heldWorkspaceNames(entries, sessionId) : [],
			projectTotal: entries.length,
		};
	});
}

async function syncWorkspacesUnlocked(cwd: string, now?: Date, agentDir?: string): Promise<WorkspaceEntry[]> {
	const wsRoot = workspacesDir(cwd);
	if (!fs.existsSync(wsRoot)) {
		return [];
	}

	const state = await readRegistryState(cwd);
	const policy = await readProjectPolicy(cwd);
	const byName = new Map<string, WorkspaceEntry>();
	let pruned = false;
	for (const entry of state.entries) {
		if (pruneStaleHolds(entry)) pruned = true;
		byName.set(entry.name, entry);
	}

	const dirEntries = await readdir(wsRoot, { withFileTypes: true });
	const onDiskNames = new Set<string>();
	const nowIso = (now ?? new Date()).toISOString();
	let changed = false;

	for (const dirent of dirEntries) {
		if (dirent.name.startsWith(".") || dirent.name === "policy.json") continue;
		const fullPath = path.join(wsRoot, dirent.name);
		// A symbolic link is never a workspace: garbage collection would remove what it points at.
		if (!dirent.isDirectory()) continue;
		onDiskNames.add(dirent.name);

		if (!byName.has(dirent.name)) {
			let createdIso = nowIso;
			try {
				const st = await lstat(fullPath);
				createdIso = st.birthtime.toISOString();
			} catch {
				// Use nowIso fallback.
			}
			byName.set(dirent.name, {
				name: dirent.name,
				path: resolveCanonicalPath(fullPath),
				createdAt: createdIso,
				lastAccessedAt: nowIso,
				pinned: false,
				ttlMs: policy.defaultTtlMs ?? 0,
			});
			changed = true;
		} else {
			const current = byName.get(dirent.name)!;
			const canonicalFull = resolveCanonicalPath(fullPath);
			if (current.path !== canonicalFull) {
				// Discovery can repair the inventory path, but cannot relocate a protected grant.
				delete current.owner;
				current.path = canonicalFull;
				changed = true;
			}
		}
	}

	const synced: WorkspaceEntry[] = [];
	for (const [name, entry] of byName.entries()) {
		// Keep the reservation through temporary absence, a rename or a replacement symlink.
		if (entry.holds?.length || (onDiskNames.has(name) && fs.existsSync(entry.path))) {
			synced.push(entry);
		} else {
			changed = true;
		}
	}

	if (changed || pruned) {
		writeRegistryStateUnlocked(cwd, { ...state, entries: synced });
		if (changed) await registerProjectInIndex(cwd, agentDir);
	}

	return synced;
}

export async function syncWorkspaces(cwd: string, now?: Date, agentDir?: string): Promise<WorkspaceEntry[]> {
	if (!fs.existsSync(workspacesDir(cwd))) {
		return [];
	}
	return withRegistryLock(cwd, () => syncWorkspacesUnlocked(cwd, now, agentDir));
}

function liveOtherOwnerReason(entry: WorkspaceEntry, options?: ReleaseWorkspaceOptions): string | undefined {
	const sessionId = options?.sessionId;
	if (entry.releasedAt) return undefined;
	if (!entry.closedAt && entry.owner && options?.owner && entry.owner !== options.owner && entry.sessionId === sessionId) {
		return "it is currently owned by another active session with the same ID";
	}
	if (entry.sessionId && entry.sessionId !== sessionId && options?.activeSessionIds?.has(entry.sessionId)) {
		return `it is currently owned by another active session (${entry.sessionId})`;
	}
	const ownerPid = liveOwnerPid(entry, options?.checkPid !== false);
	if (ownerPid !== undefined) {
		return `it is currently owned by another running process (pid ${ownerPid})`;
	}
	return undefined;
}

export async function releaseWorkspace(
	cwd: string,
	name: string,
	now?: Date,
	agentDir?: string,
	options?: ReleaseWorkspaceOptions,
): Promise<WorkspaceEntry | undefined> {
	if (!fs.existsSync(workspacesDir(cwd))) {
		return undefined;
	}
	return withRegistryLock(cwd, async () => {
		// Release a held lease independently of directory discovery and the global projects index.
		const state = await readRegistryState(cwd);
		const held = state.entries.find((entry) => entry.name === name && entry.holds?.length);
		const entries = held && holdRetention(held) ? state.entries : await syncWorkspacesUnlocked(cwd, now, agentDir);
		const target = entries.find((entry) => entry.name === name);
		if (!target) return undefined;

		const blocker = liveOtherOwnerReason(target, options);
		if (blocker) {
			throw new WorkspaceOwnershipError(target.name, blocker);
		}
		if (target.pinned) return target;

		const nowIso = (now ?? new Date()).toISOString();
		target.releasedAt = nowIso;
		target.closedAt = nowIso;
		delete target.pid;

		writeRegistryStateUnlocked(cwd, { ...state, entries });
		return target;
	});
}

export async function setWorkspacePin(
	cwd: string,
	name: string,
	pinned: boolean,
	agentDir?: string,
	owner?: string,
): Promise<WorkspaceEntry | undefined> {
	if (!fs.existsSync(workspacesDir(cwd))) {
		return undefined;
	}
	return withRegistryLock(cwd, async () => {
		const entries = await syncWorkspacesUnlocked(cwd, undefined, agentDir);
		const target = entries.find((entry) => entry.name === name);
		if (!target) return undefined;

		if (!pinned && owner && target.sessionId && !target.closedAt && target.owner !== owner) {
			throw new Error(`Cannot unpin workspace "${name}" owned by another session.`);
		}
		target.pinned = pinned;
		target.lastAccessedAt = new Date().toISOString();
		await writeRegistryUnlocked(cwd, entries, agentDir);
		return target;
	});
}

export async function markSessionWorkspacesClosed(
	cwd: string,
	sessionId: string,
	now?: Date,
	agentDir?: string,
	owner?: string,
): Promise<void> {
	if (!fs.existsSync(workspacesDir(cwd))) return;
	await withRegistryLock(cwd, async () => {
		if (!fs.existsSync(registryFilePath(cwd))) return;
		const state = await readRegistryState(cwd);
		let changed = false;
		const nowIso = (now ?? new Date()).toISOString();
		for (const entry of state.entries) {
			if (entry.sessionId !== sessionId || entry.closedAt) continue;
			if ((owner || entry.owner) && liveOwnerPid(entry)) continue;
			if (entry.owner && (!entry.pid || (owner && owner !== entry.owner))) continue;
			entry.closedAt = nowIso;
			delete entry.pid;
			changed = true;
		}
		if (changed) {
			if (state.entries.some((entry) => entry.holds?.length)) writeRegistryStateUnlocked(cwd, state);
			else await writeRegistryUnlocked(cwd, state.entries, agentDir);
		}
	});
}

export const isPidAlive = (pid: number): boolean => {
	if (!validPid(pid)) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// Only ESRCH proves a recorded owner has exited. An inconclusive probe must not transfer a lease.
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
};

interface DetectedGitRoot {
	root: string;
	isWorktree: boolean;
}

/** Only interactive REVIEW needs file bytes. Metadata can repeat across same-size writes in one clock tick. */
export async function reviewWorkspaceDigest(dir: string): Promise<string> {
	const snapshot = createHash("sha256");
	await scanWorkspace(dir, snapshot, true);
	return snapshot.digest("hex");
}

/** Gather the size and a change detector in the same walk. Never follow links or treat a failed read as empty. */
async function scanWorkspace(dir: string, snapshot: ReturnType<typeof createHash>, includeContents = false) {
	let sizeBytes = 0;
	let empty = true;
	let outsideGit = false;
	const gitRoots: DetectedGitRoot[] = [];
	const device = (await lstat(path.dirname(dir), { bigint: true })).dev;
	await assertNoLinuxMounts(dir);

	async function visit(file: string, depth: number, insideGit: boolean): Promise<void> {
		const st = await lstat(file, { bigint: true });
		if (st.dev !== device) throw new Error("workspace contains a mount point");
		snapshot.update(`${file}\0${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}\0`);
		if (includeContents) {
			if (file.includes("\uFFFD")) throw new Error("unsupported workspace file name encoding");
			snapshot.update(`${st.mode}\0`);
			if (st.isFile()) snapshot.update(await hashReviewedFile(file, st));
			else if (st.isSymbolicLink()) snapshot.update(await readlink(file, { encoding: "buffer" })).update("\0");
			else if (!st.isDirectory()) throw new Error("cannot verify special workspace file");
			else if (await realpath(file) !== file) throw new Error("workspace directory path changed");
		}
		if (st.isFile()) sizeBytes += Number(st.size);
		if (!st.isDirectory()) {
			if (depth === 0) throw new Error("workspace is not a directory");
			if (!insideGit) outsideGit = true;
			return;
		}

		const entries = await readdir(file, { withFileTypes: true });
		if (depth === 0) empty = entries.length === 0;
		const marker = entries.find((entry) => entry.name === ".git");
		if (marker) {
			if (!marker.isDirectory() && !marker.isFile()) throw new Error("unsupported .git marker");
			// Git must remove a linked worktree itself. Never recursively remove a container around one.
			if (marker.isFile() && depth > 0) throw new Error("nested Git worktree or gitfile");
			if (!insideGit && depth <= 2) {
				gitRoots.push({ root: file, isWorktree: marker.isFile() });
				insideGit = true;
			}
		}
		if (!insideGit && entries.length === 0) outsideGit = true;
		for (const entry of entries) await visit(path.join(file, entry.name), depth + 1, insideGit);
	}

	await visit(dir, 0, false);
	return { sizeBytes, empty, outsideGit, gitRoots };
}

async function runGit(cwd: string, args: string[]): Promise<string> {
	const command = args.slice(0, ["worktree", "stash"].includes(args[0]) ? 2 : 1).join(" ");
	try {
		const { stdout, stderr } = await execFileAsync("git", ["-C", cwd, ...args], {
			encoding: "utf8",
			maxBuffer: 4 * 1024 * 1024,
			// Avoid refreshing the index between the review and the final comparison.
			env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
		});
		if (stderr) throw new Error(stderr);
		return stdout;
	} catch (error) {
		throw new Error(`git ${command} failed in ${cwd}`, { cause: error });
	}
}

/** -z separates fields by NUL and terminates each worktree with an extra NUL, even with multiline lock reasons. */
async function inspectGitWorktree(gitRoot: DetectedGitRoot) {
	const raw = await runGit(gitRoot.root, ["worktree", "list", "--porcelain", "-z"]);
	if (!raw.endsWith("\0\0")) throw new Error("incomplete git worktree list");
	const records = raw.slice(0, -2).split("\0\0").map((record) => record.split("\0"));
	const root = fs.realpathSync(gitRoot.root);
	const expected = `worktree ${root}`;
	const matching = records.filter(([field]) => field === expected);
	const mainRepo = records[0][0].slice("worktree ".length);
	if (matching.length !== 1 || !records[0][0].startsWith("worktree ") || !path.isAbsolute(mainRepo)) {
		throw new Error("cannot verify Git worktree path");
	}
	const fields = matching[0];
	if (fields.some((field) => field === "locked" || field.startsWith("locked "))) throw new Error("Git worktree is locked");
	if (fields.some((field) => field.startsWith("prunable")) || gitRoot.isWorktree !== (fields !== records[0])) {
		throw new Error("cannot verify Git worktree metadata");
	}
	if (!gitRoot.isWorktree && records.length > 1) throw new Error("repository owns other worktrees");
	const branch = fields.find((field) => field.startsWith("branch "))?.slice("branch ".length);
	if (!branch && !fields.includes("detached")) throw new Error("cannot verify Git worktree branch");
	// core.worktree can redirect status even when worktree list still names the expected directory.
	const head = fields.find((field) => field.startsWith("HEAD "))?.slice("HEAD ".length);
	const actual = await runGit(gitRoot.root, ["rev-parse", "--show-toplevel", "--verify", "HEAD"]);
	if (!head || actual !== `${root}\n${head}\n`) throw new Error("cannot verify Git worktree path or HEAD");
	return { branch, head, mainRepo };
}

export function workspaceRetention(
	entry: WorkspaceEntry,
	options?: InspectWorkspaceSafetyOptions,
): Pick<WorkspaceSafetyReport, "status" | "reasons" | "removalBlocked"> | undefined {
	const hold = holdRetention(entry);
	if (hold?.removalBlocked) return hold;
	if (entry.pinned) return { status: "PINNED", reasons: ["pinned"] };
	if (hold) return hold;
	if (entry.releasedAt) return undefined;
	if (entry.sessionId && options?.activeSessionIds?.has(entry.sessionId)) {
		return { status: "ACTIVE", reasons: ["used by an active session"] };
	}
	const ownerPid = liveOwnerPid(entry, options?.checkPid !== false);
	if (ownerPid !== undefined) {
		return { status: "ACTIVE", reasons: [`owning process (pid ${ownerPid}) is still running`] };
	}
	const refTime = Date.parse(entry.closedAt ?? entry.lastAccessedAt);
	if (entry.ttlMs > 0 && (options?.now ?? Date.now()) - refTime < entry.ttlMs) {
		return { status: "ACTIVE", reasons: ["within retention TTL"] };
	}
	return undefined;
}

export function blockWorkspaceRemoval(report: WorkspaceSafetyReport, error: unknown): WorkspaceSafetyReport {
	const reason = error instanceof Error ? error.message : String(error);
	const { inventory, ...rest } = report;
	return { ...rest, status: "REVIEW", removalBlocked: true, reasons: [`Refusing to remove ${report.entry.name}: ${reason}`] };
}

export async function inspectWorkspaceSafety(
	entry: WorkspaceEntry,
	options?: InspectWorkspaceSafetyOptions,
): Promise<WorkspaceSafetyReport> {
	const report: WorkspaceSafetyReport = { entry, status: "REVIEW", reasons: [], isWorktree: false, sizeBytes: 0 };
	try {
		const managed = entry.managedId !== undefined;
		if (entry.directoryId && !sameDirectory(entry.directoryId, directoryIdentity(entry.path))) throw new Error("workspace directory changed");
		if (managed && !sameDirectory(entry.managedId, directoryIdentity(entry.path))) throw new Error("workspace directory changed");
		const snapshot = createHash("sha256");
		const { sizeBytes, empty, outsideGit, gitRoots } = await scanWorkspace(entry.path, snapshot);
		report.sizeBytes = sizeBytes;
		report.isWorktree = gitRoots.some((root) => root.isWorktree);
		const retention = workspaceRetention(entry, options);
		if (retention) return { ...report, ...retention };

		// Only a single repository at the managed root can supply the inventory for this directory.
		if (managed && gitRoots.some(({ root }) => root !== entry.path)) throw new Error("nested Git repository");
		let managedGit: { head: string; status: GitStatusEntry[]; tracked: string[] } | undefined;
		const reviewReasons = new Set<string>();
		if (!managed && !empty && gitRoots.length === 0) reviewReasons.add("contains non-git files");
		else if (gitRoots.length > 0 && outsideGit) reviewReasons.add("contains files outside git repositories");

		for (const gitRoot of gitRoots) {
			const { root, isWorktree } = gitRoot;
			const { branch, head, mainRepo } = await inspectGitWorktree(gitRoot);
			if (isWorktree) report.worktreeMainRepo = mainRepo;
			const raw = await runGit(root, ["status", "--porcelain=v1", "-z", "--ignored=matching", "--untracked-files=all"]);
			const status = parsePorcelainV1Z(raw);
			for (const { kind } of status) {
				if (!managed) reviewReasons.add(kind === "ignored" ? "gitignored files present" : "uncommitted or untracked changes");
				else if (kind === "tracked" || kind === "conflict") reviewReasons.add("tracked changes or conflicts");
			}
			// All worktrees share the repository's stash, which outlives them. Only a clone takes its own along.
			const stash = isWorktree ? "" : await runGit(root, ["stash", "list"]);
			if (stash.trim()) reviewReasons.add("git stash entries present");
			snapshot.update(JSON.stringify([head, branch, raw, stash]));

			if (isWorktree) {
				const refs = await runGit(root, ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes", "refs/tags"]);
				const otherRefs = refs.split(/\r?\n/).filter((ref) => ref && ref !== branch);
				if (otherRefs.length === 0 || (await runGit(root, ["rev-list", "HEAD", "--not", ...otherRefs])).trim()) {
					reviewReasons.add("unmerged or unpushed commits in worktree");
				}
			} else if (!(await runGit(root, ["remote"])).trim()) {
				reviewReasons.add("local git repository with no remote");
			} else if ((await runGit(root, ["rev-list", "HEAD", "--all", "--not", "--remotes"])).trim()) {
				reviewReasons.add("unpushed local commits");
			}

			if (managed && !reviewReasons.size) {
				// -v exposes assume-unchanged and skip-worktree paths that status may omit even when edited.
				const records = (await runGit(root, ["ls-files", "-v", "-z"])).split("\0");
				if (records.pop() !== "") throw new Error("incomplete Git file list");
				const tracked = records.map((record) => {
					if (!record.startsWith("H ") || record.length === 2) throw new Error("cannot verify tracked Git files");
					return record.slice(2);
				});
				managedGit = { head, status, tracked };
			}
		}

		report.snapshot = snapshot.digest("hex");
		if (reviewReasons.size > 0) return { ...report, reasons: [...reviewReasons] };
		if (managed && !empty) {
			const inventory = await inspectManagedInventory(entry.path, managedGit);
			if (!inventory.eligible) throw new Error(inventory.reason);
			report.inventory = managedGit ? { ...inventory, head: managedGit.head } : inventory;
			if (inventory.files.length) report.reasons.push("save local files for recovery before removal");
			if (inventory.artifacts.length) report.reasons.push("discard ignored build artifacts");
			if (!managedGit && !inventory.files.length) report.reasons.push("no files to preserve");
		}
		if (managed && !sameDirectory(entry.managedId, directoryIdentity(entry.path))) throw new Error("workspace directory changed");
		if (!report.reasons.length) {
			report.reasons.push(empty ? "empty workspace directory" : "clean git workspace with all commits backed up");
		}
		return { ...report, status: "SAFE" };
	} catch (error) {
		const retention = workspaceRetention(entry, options);
		return retention ? { ...report, ...retention } : blockWorkspaceRemoval(report, error);
	}
}
