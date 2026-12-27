import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assertNoMovedHold } from "./holds.ts";
import { resolveCanonicalPath, workspacesDir } from "./policy.ts";
import {
	blockWorkspaceRemoval,
	directoryIdentity,
	inspectWorkspaceSafety,
	pruneProjectsIndex,
	readRegistry,
	readRegistryState,
	recordWorkspaceSweep,
	releaseWorkspace,
	syncWorkspaces,
	withRegistryLock,
	workspaceRetention,
	writeRegistryStateUnlocked,
	type WorkspaceEntry,
	type WorkspaceSafetyReport,
	type WorkspaceSafetyStatus,
} from "./registry.ts";
import { abortError, inspectRemoval, isAbortError, removeWorkspaceDirectory, throwIfAborted } from "./removal.ts";
import { sameDirectory } from "./sandbox-grants.ts";

export interface GcOptions {
	cwd: string;
	agentDir?: string;
	allProjects?: boolean;
	dryRun?: boolean;
	activeSessionIds?: ReadonlySet<string>;
	now?: number;
	checkPid?: boolean;
	signal?: AbortSignal;
	confirmReview?: (report: WorkspaceSafetyReport) => Promise<"remove" | "pin" | "skip">;
}

export interface GcResult {
	removed: WorkspaceSafetyReport[];
	kept: WorkspaceSafetyReport[];
	pinned: WorkspaceSafetyReport[];
	prunedProjects: string[];
	dryRun: boolean;
}

function checkedWorkspaceIdentity(cwd: string, rootId: string, entry: WorkspaceEntry, expected?: string): string {
	const root = workspacesDir(cwd);
	if (directoryIdentity(root) !== rootId || path.dirname(entry.path) !== root || path.basename(entry.path) !== entry.name) {
		throw new Error("workspace root or path changed");
	}
	const identity = directoryIdentity(entry.path);
	if (expected !== undefined && !sameDirectory(expected, identity)) throw new Error("workspace directory changed");
	return identity;
}

interface CollectionOutcome {
	report: WorkspaceSafetyReport;
	removed: boolean;
	pinned?: boolean;
}

async function collectWorkspace(options: GcOptions, rootId: string, entry: WorkspaceEntry, entries: WorkspaceEntry[]): Promise<CollectionOutcome> {
	const { cwd } = options;
	let dirId: string;
	try {
		dirId = checkedWorkspaceIdentity(cwd, rootId, entry);
		assertNoMovedHold(entries, entry.name, dirId);
	} catch (error) {
		return { report: blockWorkspaceRemoval({ entry }, error), removed: false };
	}
	const report = await inspectWorkspaceSafety(entry, options);
	if (options.dryRun) return { report, removed: report.status === "SAFE" };
	if (!report.plan || report.removalBlocked) return { report, removed: false };

	// A review can take arbitrarily long. Never hold the project lock across a prompt.
	const decision = report.status === "SAFE" ? "remove" : await options.confirmReview?.(report);
	if (decision !== "pin" && decision !== "remove") return { report, removed: false };

	function revalidate(latest: WorkspaceEntry[]): CollectionOutcome | undefined {
		const identity = checkedWorkspaceIdentity(cwd, rootId, entry, dirId);
		assertNoMovedHold(latest, entry.name, identity);
		const current = latest.find((item) => item.name === entry.name);
		if (!current) throw new Error("registration disappeared");
		const retention = workspaceRetention(current, options);
		if (retention) return { report: { entry: current, ...retention, sizeBytes: 0, sizeUnknown: true }, removed: false };
		if (!isDeepStrictEqual(current, entry)) throw new Error("registration changed");
	}

	// Creating the lock file must not follow a replacement root.
	try {
		checkedWorkspaceIdentity(cwd, rootId, entry, dirId);
	} catch (error) {
		return { report: blockWorkspaceRemoval(report, error), removed: false };
	}
	return withRegistryLock<CollectionOutcome>(cwd, async () => {
		try {
			const state = await readRegistryState(cwd);
			const retained = revalidate(state.entries);
			if (retained) return retained;
			if (decision === "pin") {
				const updated = state.entries.find((item) => item.name === entry.name)!;
				updated.pinned = true;
				updated.lastAccessedAt = new Date().toISOString();
				writeRegistryStateUnlocked(cwd, state);
				return { report: { ...report, entry: updated, status: "PINNED", reasons: ["pinned"] }, removed: false, pinned: true };
			}

			const plan = await inspectRemoval(entry.path, options.signal);
			if (!isDeepStrictEqual(report.plan, plan)) throw new Error("workspace removal plan changed");
			// A writer outside the lock may have changed ownership or added a hold during the scan.
			const changed = revalidate(await readRegistry(cwd));
			if (changed) return changed;
			throwIfAborted(options.signal);
			await removeWorkspaceDirectory(entry.path, plan);
			if (fs.lstatSync(entry.path, { throwIfNoEntry: false })) throw new Error("directory still exists after removal");
		} catch (error) {
			if (isAbortError(error)) throw error;
			return { report: blockWorkspaceRemoval(report, error), removed: false };
		}

		const state = await readRegistryState(cwd);
		const remaining = state.entries.filter((item) => !isDeepStrictEqual(item, entry));
		if (remaining.length !== state.entries.length) writeRegistryStateUnlocked(cwd, { ...state, entries: remaining });
		return { report, removed: true };
	}, { signal: options.signal });
}

export async function runWorkspaceGc(options: GcOptions): Promise<GcResult> {
	throwIfAborted(options.signal);
	const dryRun = options.dryRun === true;
	const removed: WorkspaceSafetyReport[] = [];
	const kept: WorkspaceSafetyReport[] = [];
	const pinned: WorkspaceSafetyReport[] = [];
	let prunedProjects: string[] = [];

	const projectCwds = new Set<string>([resolveCanonicalPath(options.cwd)]);
	if (options.allProjects) {
		const pruned = await pruneProjectsIndex(options.agentDir);
		prunedProjects = pruned.removed;
		for (const keptProject of pruned.kept) {
			projectCwds.add(resolveCanonicalPath(keptProject));
		}
	}

	for (const projectCwd of projectCwds) {
		if (!fs.existsSync(workspacesDir(projectCwd))) {
			continue;
		}
		const rootId = directoryIdentity(workspacesDir(projectCwd));
		const entries = await syncWorkspaces(
			projectCwd,
			options.now !== undefined ? new Date(options.now) : undefined,
			options.agentDir,
		);
		for (const entry of entries) {
			throwIfAborted(options.signal);
			const outcome = await collectWorkspace({ ...options, cwd: projectCwd }, rootId, entry, entries);
			if (outcome.pinned) pinned.push(outcome.report);
			if (outcome.removed) removed.push(outcome.report);
			else kept.push(outcome.report);
		}
	}

	return {
		removed,
		kept,
		pinned,
		prunedProjects,
		dryRun,
	};
}

export interface ReleaseOutcome {
	entry: WorkspaceEntry;
	report: WorkspaceSafetyReport;
	removed: boolean;
}

/** Marks `name` released, then removes it when it is SAFE; otherwise keeps it and reports why. */
export async function releaseAndCollectWorkspace(options: {
	cwd: string;
	name: string;
	sessionId?: string;
	owner?: string;
	agentDir?: string;
	activeSessionIds?: ReadonlySet<string>;
	now?: number;
	checkPid?: boolean;
	signal?: AbortSignal;
}): Promise<ReleaseOutcome | undefined> {
	throwIfAborted(options.signal, `Aborted release of workspace "${options.name}" before starting; directory and registration were not changed.`);
	const projectCwd = resolveCanonicalPath(options.cwd);
	if (!fs.existsSync(workspacesDir(projectCwd))) return undefined;
	const rootId = directoryIdentity(workspacesDir(projectCwd));
	const entry = await releaseWorkspace(
		projectCwd,
		options.name,
		options.now !== undefined ? new Date(options.now) : undefined,
		options.agentDir,
		{
			sessionId: options.sessionId,
			owner: options.owner,
			activeSessionIds: options.activeSessionIds,
			checkPid: options.checkPid,
		},
	);
	if (!entry) return undefined;
	const { agentDir, activeSessionIds, now, checkPid, signal } = options;
	const { report, removed } = await collectWorkspace(
		{ cwd: projectCwd, agentDir, activeSessionIds, now, checkPid, signal }, rootId, entry, await readRegistry(projectCwd),
	).catch((error) => {
		if (!isAbortError(error)) throw error;
		throw abortError(`Aborted release of workspace "${entry.name}" during inspection; ${entry.releasedAt ? "its lease was released, and " : ""}the directory and registration were kept (${entry.path}).`);
	});
	return { entry, report, removed };
}

export type GcStatusCounts = Record<WorkspaceSafetyStatus, number>;

/** Logical byte estimates, excluding workspaces whose size could not be determined. */
export function summarizeGc(result: GcResult): {
	counts: GcStatusCounts;
	bytesFreed: number;
	reviewBytes: number;
} {
	const counts: GcStatusCounts = { PINNED: 0, ACTIVE: 0, SAFE: 0, REVIEW: 0 };
	for (const report of [...result.removed, ...result.kept]) {
		counts[report.status] += 1;
	}
	const bytesFreed = result.removed.reduce((sum, report) => sum + report.sizeBytes, 0);
	const reviewBytes = result.kept
		.filter((report) => report.status === "REVIEW")
		.reduce((sum, report) => sum + report.sizeBytes, 0);
	return { counts, bytesFreed, reviewBytes };
}

export interface ScheduledSweepOutcome {
	result: GcResult;
	durationMs: number;
}

/**
 * The automatic sweep: at most once per `intervalMs` per project, removes SAFE workspaces and never REVIEW ones.
 * Returns undefined when the project was swept within the interval. The stamp is written only after a sweep succeeds.
 */
export async function runScheduledSweep(options: {
	cwd: string;
	intervalMs: number;
	agentDir?: string;
	activeSessionIds?: ReadonlySet<string>;
	now?: number;
}): Promise<ScheduledSweepOutcome | undefined> {
	const projectCwd = resolveCanonicalPath(options.cwd);
	const now = options.now ?? Date.now();
	const { lastSweepAt } = await readRegistryState(projectCwd);
	const last = lastSweepAt !== undefined ? Date.parse(lastSweepAt) : Number.NaN;
	if (Number.isFinite(last) && now - last < options.intervalMs) {
		return undefined;
	}
	const started = Date.now();
	const result = await runWorkspaceGc({
		cwd: projectCwd,
		agentDir: options.agentDir,
		activeSessionIds: options.activeSessionIds,
		now: options.now,
	});
	await recordWorkspaceSweep(projectCwd, new Date(now));
	return { result, durationMs: Date.now() - started };
}
