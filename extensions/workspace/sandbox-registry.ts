import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { GroupHold } from "../sandbox-contract.ts";
import { assertNoMovedHold, holdRetention, validPid } from "./holds.ts";
import { containsPath, readProjectPolicy } from "./policy.ts";
import {
	assertWorkspaceQuota,
	checkWorkspaceRoot,
	directoryIdentity,
	heldWorkspaceNames,
	isHeldBy,
	isPidAlive,
	outsideRegistryLock,
	readRegistryState,
	registerProjectInIndex,
	registryFilePath,
	validateWorkspaceName,
	withRegistryLock,
	WORKSPACE_LIMITS,
	writeRegistryStateUnlocked,
	type CreateOrTouchWorkspaceInput,
	type RegistryState,
	type WorkspaceEntry,
	type WorkspaceTouchResult,
} from "./registry.ts";
import { sameDirectory } from "./sandbox-grants.ts";

export type WorkspaceAccess = {
	/** The caller followed by its verified active ancestors. */
	sessions: { id: string; owner: string; root?: string }[];
	activeSessionIds: Set<string>;
	onTouch?: (result: WorkspaceTouchResult) => void;
};

export class WorkspaceClaimRequiredError extends Error {
	constructor(name: string) {
		super(`Workspace "${name}" is not authorized. Use workspace create with explicit user approval to claim it.`);
		this.name = "WorkspaceClaimRequiredError";
	}
}

function caller(access: WorkspaceAccess) {
	const session = access.sessions[0];
	if (!session?.id || !session.owner || !access.activeSessionIds.has(session.id)) {
		throw new Error("Workspace session is no longer active.");
	}
	return session;
}

type WorkspaceIdentity = { directoryId: string; sessionId: string; owner: string };
export type WorkspaceRoots = { roots: string[]; identities: WorkspaceIdentity[] };

function authorized(entry: WorkspaceEntry, access: WorkspaceAccess): entry is WorkspaceEntry & WorkspaceIdentity {
	return !!entry.sessionId && !!entry.owner && !!entry.directoryId && !entry.closedAt && !entry.releasedAt &&
		entry.pid === process.pid && access.activeSessionIds.has(entry.sessionId) &&
		access.sessions.some(({ id, owner }) => id === entry.sessionId && owner === entry.owner);
}

function identity(dir: string): string {
	const id = directoryIdentity(dir);
	if (fs.realpathSync.native(dir) !== dir) throw new Error(`Workspace directory is not canonical: ${dir}`);
	return id;
}

function currentDirectory(root: string, entry: WorkspaceEntry): boolean {
	if (entry.path !== path.join(root, entry.name) || entry.name.toLowerCase() === "policy.json") return false;
	try {
		return validateWorkspaceName(entry.name) === entry.name && sameDirectory(entry.directoryId, identity(entry.path));
	} catch {
		// Missing, replaced or unverifiable directories confer no access, even for the original owner.
		return false;
	}
}

/** Resume only the caller's verified leases. An ancestor must reopen its own workspaces. */
export async function reopenOwnedWorkspaces(cwd: string, access: WorkspaceAccess): Promise<void> {
	if (!fs.lstatSync(registryFilePath(cwd), { throwIfNoEntry: false })) return;
	await withRegistryLock(cwd, async () => {
		const state = await readRegistryState(cwd);
		const root = checkWorkspaceRoot(cwd);
		const session = caller(access);
		const candidates: WorkspaceEntry[] = [];
		// Closed leases already count as held. Reserve slots for open leases before restoring
		// any others, even if a previously pinned workspace has since been unpinned.
		let open = 0;
		for (const entry of state.entries) {
			if (entry.sessionId !== session.id || entry.releasedAt) continue;
			if (!entry.closedAt && (!entry.pid || entry.pid === process.pid || isPidAlive(entry.pid))) {
				if (!entry.pinned) open++;
				continue;
			}
			if (entry.owner !== session.owner || !entry.directoryId || holdRetention(entry)) continue;
			if (!currentDirectory(root, entry)) continue;
			const directoryId = identity(entry.path);
			if (state.entries.some((other) => other !== entry && sameDirectory(other.directoryId, directoryId))) continue;
			candidates.push(entry);
		}
		let changed = false;
		for (const entry of candidates) {
			if (!entry.pinned) {
				if (open >= WORKSPACE_LIMITS.maxHeldPerSession) continue;
				open++;
			}
			entry.pid = process.pid;
			delete entry.closedAt;
			changed = true;
		}
		if (changed) writeRegistryStateUnlocked(cwd, state);
	});
}

function verifiedEntries(root: string, entries: WorkspaceEntry[], access: WorkspaceAccess) {
	caller(access);
	// Explicit targets are checked strictly in inspectTargets. Omit stale unrelated grants from
	// the baseline. A previously prepared permit still fails if its snapshot loses any root.
	const allowed = entries.filter((entry) => authorized(entry, access)).filter((entry) => currentDirectory(root, entry));
	for (const entry of allowed) assertNoMovedHold(entries, entry.name, identity(entry.path));
	return allowed;
}

// A permit must retain the identities it was prepared for, even if an owner deletes and
// legitimately recreates a workspace at the very same path before the final spawn.
function snapshot(entries: (WorkspaceEntry & WorkspaceIdentity)[]): WorkspaceRoots {
	return {
		roots: entries.map((entry) => entry.path),
		identities: entries.map(({ directoryId, sessionId, owner }) => ({ directoryId, sessionId, owner })),
	};
}

interface Target {
	name: string;
	path: string;
	entry?: WorkspaceEntry;
	directoryId?: string;
	action: "touch" | "create" | "claim";
}

// The explicit create tool retries with the same input after the confirmation dialog.
const pendingClaims = new WeakMap<CreateOrTouchWorkspaceInput, {
	input: CreateOrTouchWorkspaceInput; target: Target; id: string; owner: string;
}>();

function inspectTargets(
	root: string,
	entries: WorkspaceEntry[],
	access: WorkspaceAccess,
	names: string[],
	input?: CreateOrTouchWorkspaceInput,
	claim = false,
): Target[] {
	const session = caller(access);
	const targets = [...new Set(names.map(validateWorkspaceName))].map((name): Target => {
		if (name.toLowerCase() === "policy.json") throw new Error(`Invalid workspace name "${name}".`);
		const dir = path.join(root, name);
		const entry = entries.find((item) => item.name === name);
		if (!fs.lstatSync(dir, { throwIfNoEntry: false })) {
			if (entry || claim) throw new Error(`Workspace directory disappeared: ${name}`);
			return { name, path: dir, action: "create" };
		}
		const directoryId = identity(dir);
		assertNoMovedHold(entries, name, directoryId);
		if (entry && authorized(entry, access)) {
			if (entry.path !== dir || !sameDirectory(entry.directoryId, directoryId)) throw new Error(`Workspace directory changed: ${name}`);
			return { name, path: dir, directoryId, entry, action: "touch" };
		}
		if (entry) {
			if (holdRetention(entry)) throw new Error(`Workspace "${name}" is held by a process group.`);
			if (entry.pinned && entry.owner) throw new Error(`Workspace "${name}" is pinned and cannot be claimed.`);
			if (!entry.closedAt && !entry.releasedAt && (
				(entry.pid && entry.pid !== process.pid && isPidAlive(entry.pid)) ||
				(entry.sessionId && access.activeSessionIds.has(entry.sessionId) &&
					(entry.sessionId !== session.id || (entry.owner && entry.owner !== session.owner)))
			)) throw new Error(`Workspace "${name}" belongs to another active session.`);
		}
		return { name, path: dir, directoryId, entry, action: "claim" };
	});
	if (claim) {
		const pending = input && pendingClaims.get(input);
		if (!pending || !isDeepStrictEqual(pending, { input, target: targets[0], id: session.id, owner: session.owner })) {
			throw new Error("Workspace claim is missing or changed while waiting for approval.");
		}
	}
	// Existing authorized roots, including ancestors' leases, only get a timestamp update.
	const acquisitions = targets.filter((target) => target.action !== "touch").map((target) => target.name);
	assertWorkspaceQuota(entries, session.id, acquisitions, input?.maxHeld ?? WORKSPACE_LIMITS.maxHeldPerSession);
	const proposed = targets.find((target) => target.action === "claim");
	if (proposed && (!claim || input?.source !== "tool")) {
		if (input?.source === "tool") {
			pendingClaims.set(input, { input: structuredClone(input), target: proposed, id: session.id, owner: session.owner });
		}
		throw new WorkspaceClaimRequiredError(proposed.name);
	}
	return targets;
}

async function register(
	cwd: string,
	names: string[],
	access: WorkspaceAccess,
	input?: CreateOrTouchWorkspaceInput,
	claim = false,
) {
	return withRegistryLock(cwd, async () => {
		const root = checkWorkspaceRoot(cwd);
		const rootId = identity(root);
		const state = await readRegistryState(cwd);
		const { entries } = state;
		const targets = inspectTargets(root, entries, access, names, input, claim);
		const additions = targets.some((target) => !target.entry);
		const policy = additions ? await readProjectPolicy(cwd) : undefined;
		// Do the fallible index update before changing the registry or creating any directories.
		if (additions) await registerProjectInIndex(cwd);
		const session = caller(access);
		if (identity(root) !== rootId || !isDeepStrictEqual(targets, inspectTargets(root, entries, access, names, input, claim))) {
			throw new Error("Workspace changed during authorization.");
		}
		const now = (input?.now ?? new Date()).toISOString();
		const results: WorkspaceTouchResult[] = [];
		const created = new Map<string, string>();
		try {
			for (const target of targets) {
				const { name, path: dir, action } = target;
				const entry = target.entry ?? {
					name, path: dir, createdAt: now, lastAccessedAt: now, pinned: false,
					ttlMs: policy?.defaultTtlMs ?? (action === "create" && input?.source === "tool" ? 24 * 3600_000 : 0),
				};
				const acquired = action !== "touch" && !entry.pinned && !isHeldBy(entry, session.id);
				if (action !== "touch") {
					if (action === "create") {
						fs.mkdirSync(dir);
						entry.directoryId = identity(dir);
						created.set(dir, entry.directoryId);
						if (input?.source === "tool") entry.managedId = entry.directoryId;
					} else {
						entry.directoryId = target.directoryId;
					}
					entry.path = dir;
					entry.sessionId = session.id;
					entry.owner = session.owner;
					entry.pid = process.pid;
					delete entry.closedAt;
					delete entry.releasedAt;
					delete entry.holds; // Only confirmed stale holds can reach a claim.
					if (input?.purpose !== undefined) entry.purpose = input.purpose;
					if (input?.ttlMs !== undefined) entry.ttlMs = input.ttlMs;
					if (!target.entry) entries.push(entry);
				}
				entry.lastAccessedAt = now;
				results.push({ entry, acquired, ownedByOther: entry.sessionId !== session.id,
					held: heldWorkspaceNames(entries, session.id), projectTotal: entries.length });
			}
			const allowed = verifiedEntries(root, entries, access);
			for (const target of targets) {
				if (!allowed.some((entry) => entry.name === target.name)) throw new Error(`Workspace directory changed: ${target.name}`);
			}
			const prepared = snapshot(allowed);
			if (targets.length) writeRegistryStateUnlocked(cwd, state);
			return { prepared, results };
		} catch (error) {
			// Never remove a concurrently replaced or populated directory during rollback.
			for (const [dir, id] of created) {
				if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() && identity(dir) === id) fs.rmdirSync(dir);
			}
			throw error;
		}
	});
}

export async function authorizeWorkspaceRoots(
	cwd: string, names: string[], access: WorkspaceAccess, mode: "check" | "register",
): Promise<WorkspaceRoots> {
	if (mode === "check") {
		const root = checkWorkspaceRoot(cwd);
		const { entries } = await readRegistryState(cwd);
		inspectTargets(root, entries, access, names);
		return snapshot(verifiedEntries(root, entries, access));
	}
	const { prepared, results } = await register(cwd, names, access);
	for (const result of results) access.onTouch?.(result);
	return prepared;
}

export async function touchAuthorizedWorkspace(
	cwd: string, input: CreateOrTouchWorkspaceInput, access: WorkspaceAccess, claim = false,
): Promise<WorkspaceTouchResult> {
	if (!claim) pendingClaims.delete(input);
	try {
		if (input.sessionId !== undefined && input.sessionId !== caller(access).id) throw new Error("Workspace session changed.");
		const { results } = await register(cwd, [input.name], access, input, claim);
		return results[0];
	} finally {
		if (claim) pendingClaims.delete(input);
	}
}

interface LaunchScope {
	cwd: string;
	storeId: string;
	/** Enclosing projects contribute just this lease, never their entire writable baseline. */
	name?: string;
	prepared: WorkspaceRoots;
}

function enclosingEntry(cwd: string, name: string, entries: WorkspaceEntry[], access: WorkspaceAccess) {
	const sessions = access.sessions.slice(1).filter(({ root }) => root === cwd);
	const entry = entries.find((item) => item.name === name);
	if (!entry || !authorized(entry, { ...access, sessions }) || !currentDirectory(checkWorkspaceRoot(cwd), entry)) {
		throw new Error(`Enclosing workspace "${name}" is missing, changed or no longer authorized.`);
	}
	assertNoMovedHold(entries, name, identity(entry.path));
	return entry;
}

/** Only verified session roots can nominate registries. A path component named .pi is not authority. */
export async function enclosingWorkspaces(cwd: string, access: WorkspaceAccess) {
	const projects = new Set<string>();
	for (const { root } of access.sessions.slice(1)) {
		if (root && containsPath(path.join(root, ".pi", "workspaces"), cwd)) projects.add(root);
	}
	const scopes: LaunchScope[] = [];
	const absent: string[] = [];
	// Every candidate contains cwd, so path length orders even repeated and non-adjacent sessions.
	for (const project of [...projects].sort((a, b) => a.length - b.length)) {
		const store = checkWorkspaceRoot(project);
		const name = path.relative(store, cwd).split(path.sep)[0];
		const file = registryFilePath(project);
		if (!fs.lstatSync(file, { throwIfNoEntry: false })) {
			// An independently created worktree may have no Workspace registry at all.
			absent.push(file);
			continue;
		}
		const storeId = identity(store);
		const { entries } = await readRegistryState(project);
		const prepared = snapshot([enclosingEntry(project, name, entries, access)]);
		scopes.push({ cwd: project, storeId, name, prepared });
	}
	function assertCurrent() {
		for (const file of absent) {
			if (fs.lstatSync(file, { throwIfNoEntry: false })) throw new Error("Enclosing workspace registry changed before launch.");
		}
	}
	return { scopes, assertCurrent };
}

type Store = Pick<LaunchScope, "cwd" | "storeId">;
type LockedRegistry = Store & { state: RegistryState; allowed: WorkspaceEntry[] };

function assertStore({ cwd, storeId }: Store) {
	const store = path.join(cwd, ".pi", "workspaces");
	// A hold keeps this identity for as long as its process group runs.
	if (!sameDirectory(storeId, identity(store))) throw new Error(`Workspace store changed at "${cwd}".`);
	return store;
}

/** Validate each outer lease before entering a descendant lock, which can create its project directories. */
export function withLaunchRegistries<T>(
	scopes: LaunchScope[], access: WorkspaceAccess, fn: (locked: LockedRegistry[]) => T | Promise<T>,
): Promise<T> {
	const locked: LockedRegistry[] = [];
	async function enter(): Promise<T> {
		const scope = scopes[locked.length];
		if (!scope) return fn(locked);
		const { cwd, name, storeId, prepared } = scope;
		assertStore(scope);
		return withRegistryLock(cwd, async () => {
			const state = await readRegistryState(cwd);
			assertStore(scope);
			const allowed = name === undefined ? verifiedEntries(checkWorkspaceRoot(cwd), state.entries, access)
				: [enclosingEntry(cwd, name, state.entries, access)];
			if (!isDeepStrictEqual(prepared, snapshot(allowed))) throw new Error("Authorized workspace roots changed before launch.");
			locked.push({ cwd, storeId, state, allowed });
			return enter();
		});
	}
	return enter();
}

function holdFailure(errors: unknown[]) {
	return errors.length === 1 ? errors[0] : new AggregateError(errors, `Workspace hold failures: ${errors.map(String).join(", ")}`);
}

type HoldEvent = number | Parameters<GroupHold["finish"]>[0];

/** Return whether this registry still needs notifications. A missing hold is terminal. */
async function updateHold(store: Store, id: string, event: HoldEvent): Promise<boolean> {
	assertStore(store);
	const { cwd } = store;
	return withRegistryLock(cwd, async () => {
		const state = await readRegistryState(cwd);
		assertStore(store);
		let changed = false;
		let retained = false;
		for (const entry of state.entries) {
			const hold = entry.holds?.find((item) => item.id === id && item.hostPid === process.pid);
			if (!hold) continue;
			changed = true;
			if (typeof event === "number") {
				if (!validPid(event) || event === 1 || (hold.groupPid && hold.groupPid !== event)) {
					throw new Error("Invalid workspace process group.");
				}
				hold.groupPid = event;
			} else if (event === "unknown" || (event === "not-started" && hold.groupPid)) {
				hold.uncertain = true;
			} else {
				entry.holds = entry.holds!.filter((item) => item.id !== id);
				if (!entry.holds.length) delete entry.holds;
				continue;
			}
			retained = true;
		}
		if (changed) writeRegistryStateUnlocked(cwd, state);
		return retained;
	});
}

function groupHold(pending: Set<Store>, id: string): GroupHold {
	let queue = Promise.resolve();
	function update(event: HoldEvent) {
		async function run() {
			const errors: unknown[] = [];
			// Finish inner registries first. GC may remove the entire child project once the parent is free.
			for (const store of [...pending].reverse()) {
				try {
					if (!await updateHold(store, id, event)) pending.delete(store);
				} catch (error) {
					errors.push(error);
				}
			}
			if (errors.length) throw holdFailure(errors);
		}
		// Synchronous early exits must queue outside every launch lock, including after a failed start.
		queue = outsideRegistryLock(() => queue.then(run, run));
		return queue;
	}
	return { started: update, finish: update };
}

export async function commitWorkspaceLaunch<T>(
	cwd: string, prepared: WorkspaceRoots | undefined, access: WorkspaceAccess, spawn: (hold?: GroupHold) => T,
	ancestors: LaunchScope[] = [],
): Promise<T> {
	const scopes = [...ancestors];
	if (prepared) scopes.push({ cwd, storeId: identity(checkWorkspaceRoot(cwd)), prepared });
	// Box the return value so a promise returned by the callback cannot extend the lock lifetime.
	const { result } = await withLaunchRegistries(scopes, access, (locked) => {
		const id = randomUUID();
		const staged = new Map<Store, RegistryState>();
		const pending = new Set<Store>();
		try {
			for (const registry of locked) {
				const { cwd, state, allowed } = registry;
				if (!allowed.length) continue;
				const store = assertStore(registry);
				// A subdirectory can survive replacement of an outer workspace during an inner lock wait.
				if (allowed.some((entry) => !currentDirectory(store, entry))) throw new Error("Workspace changed before launch.");
				const entries = state.entries.map((entry) => allowed.includes(entry)
					? { ...entry, holds: [...(entry.holds ?? []), { id, hostPid: process.pid }] } : entry);
				writeRegistryStateUnlocked(cwd, { ...state, entries });
				const target = { cwd, storeId: registry.storeId };
				staged.set(target, state);
				pending.add(target);
			}
			const hold = pending.size ? groupHold(pending, id) : undefined;
			return { result: outsideRegistryLock(() => spawn(hold)) };
		} catch (error) {
			const errors = [error];
			for (const [store, state] of [...staged].reverse()) {
				try {
					assertStore(store);
					writeRegistryStateUnlocked(store.cwd, state);
					pending.delete(store);
				} catch (failure) {
					errors.push(failure);
				}
			}
			throw holdFailure(errors);
		}
	});
	return result;
}
