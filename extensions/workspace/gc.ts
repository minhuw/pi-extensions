import { execFile } from "node:child_process";
import * as fs from "node:fs";
import { rm } from "node:fs/promises";
import * as path from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { assertNoMovedHold } from "./holds.ts";
import { resolveCanonicalPath, workspacesDir } from "./policy.ts";
import { saveRecovery, verifyRecovery, type RecoveryInfo, type RecoverySource } from "./recovery.ts";
import {
	blockWorkspaceRemoval,
	directoryIdentity,
	inspectWorkspaceSafety,
	pruneProjectsIndex,
	readRegistry,
	readRegistryState,
	recordWorkspaceSweep,
	releaseWorkspace,
	reviewWorkspaceDigest,
	setWorkspacePin,
	syncWorkspaces,
	withRegistryLock,
	workspaceRetention,
	writeRegistryStateUnlocked,
	type WorkspaceEntry,
	type WorkspaceSafetyReport,
	type WorkspaceSafetyStatus,
} from "./registry.ts";
import { sameDirectory } from "./sandbox-grants.ts";

const execFileAsync = promisify(execFile);

export interface GcOptions {
	cwd: string;
	agentDir?: string;
	allProjects?: boolean;
	dryRun?: boolean;
	activeSessionIds?: ReadonlySet<string>;
	now?: number;
	checkPid?: boolean;
	confirmReview?: (report: WorkspaceSafetyReport) => Promise<"remove" | "pin" | "skip">;
}

interface GcReport extends WorkspaceSafetyReport {
	/** Published copy size when removal failed and the original inventory may no longer apply. */
	recoveryBytes?: number;
}

export interface GcResult {
	removed: WorkspaceSafetyReport[];
	kept: GcReport[];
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

function recoverySource(projectCwd: string, report: WorkspaceSafetyReport): RecoverySource | undefined {
	const { inventory } = report;
	if (report.status !== "SAFE" || !inventory?.files.length) return undefined;
	return { projectCwd, workspaceName: report.entry.name, paths: inventory.files, head: inventory.head };
}

async function removeWorkspaceDirectory(report: WorkspaceSafetyReport, verifiedRecovery: boolean): Promise<void> {
	const dir = report.entry.path;
	if (report.isWorktree) {
		if (!report.worktreeMainRepo) throw new Error("cannot identify the main Git repository");
		// Only a confirmed review or verified local results can require force. One flag still respects Git locks.
		const force = report.status === "REVIEW" || verifiedRecovery ? ["--force"] : [];
		await execFileAsync("git", ["-C", report.worktreeMainRepo, "worktree", "remove", ...force, dir]);
	} else {
		await rm(dir, { recursive: true });
	}
	if (fs.lstatSync(dir, { throwIfNoEntry: false })) throw new Error("directory still exists after removal");
}

interface CollectionOutcome {
	report: GcReport;
	removed: boolean;
	pinned?: boolean;
}

/** Only this step may remove the directory and its matching registration. No prompts while holding the lock. */
async function revalidateAndRemoveWorkspace(
	options: GcOptions,
	rootId: string,
	dirId: string,
	report: WorkspaceSafetyReport,
	{ recoveryId, reviewDigest }: { recoveryId?: string; reviewDigest?: string },
): Promise<CollectionOutcome> {
	const { cwd } = options;
	// Check before acquiring the lock too: creating a lock file must not follow a replacement root.
	try {
		checkedWorkspaceIdentity(cwd, rootId, report.entry, dirId);
	} catch (error) {
		return { report: blockWorkspaceRemoval(report, error), removed: false };
	}
	return withRegistryLock(cwd, async () => {
		try {
			checkedWorkspaceIdentity(cwd, rootId, report.entry, dirId);
			// Reinspect the tree and Git state after hashing to catch new paths or changes during the read.
			if (report.status === "REVIEW" && (!reviewDigest || await reviewWorkspaceDigest(report.entry.path) !== reviewDigest)) {
				throw new Error("workspace contents changed during review");
			}
			const fresh = await inspectWorkspaceSafety(report.entry, options);
			if (fresh.removalBlocked || fresh.status === "ACTIVE" || fresh.status === "PINNED") {
				return { report: fresh, removed: false };
			}
			if (!isDeepStrictEqual(fresh, report)) throw new Error("workspace contents or Git state changed");

			// Discard takes this same lock, so a verified copy stays available through removal.
			const source = recoverySource(cwd, fresh);
			if (source) {
				if (!recoveryId) throw new Error("missing recovery snapshot");
				await verifyRecovery(recoveryId, source);
				// Verification hashes only the listed files. Recheck for new paths or Git changes during those reads.
				const verified = await inspectWorkspaceSafety(report.entry, options);
				if (!isDeepStrictEqual(verified, fresh)) throw new Error("workspace contents or Git state changed during verification");
			}

			// Read after the potentially long scan. A new owner may have acquired even a zero-TTL workspace.
			const entries = await readRegistry(cwd);
			assertNoMovedHold(entries, report.entry.name, directoryIdentity(report.entry.path));
			const current = entries.find((item) => item.name === report.entry.name);
			if (!current) throw new Error("registration disappeared");
			const retention = workspaceRetention(current, options);
			if (retention) return { report: { ...fresh, entry: current, ...retention }, removed: false };
			if (!isDeepStrictEqual(current, report.entry)) throw new Error("registration changed");
			checkedWorkspaceIdentity(cwd, rootId, current, dirId);
			await removeWorkspaceDirectory(fresh, source !== undefined);
		} catch (error) {
			return { report: blockWorkspaceRemoval(report, error), removed: false };
		}

		const { entries, lastSweepAt } = await readRegistryState(cwd);
		const remaining = entries.filter((entry) => !isDeepStrictEqual(entry, report.entry));
		if (entries.length !== remaining.length) writeRegistryStateUnlocked(cwd, { entries: remaining, lastSweepAt });
		return { report, removed: true };
	});
}

async function collectWorkspace(options: GcOptions, rootId: string, entry: WorkspaceEntry, entries: WorkspaceEntry[]): Promise<CollectionOutcome> {
	const { cwd, agentDir } = options;
	let dirId: string;
	try {
		dirId = checkedWorkspaceIdentity(cwd, rootId, entry);
		assertNoMovedHold(entries, entry.name, dirId);
	} catch (error) {
		const report = blockWorkspaceRemoval({ entry, status: "REVIEW", reasons: [], sizeBytes: 0, isWorktree: false }, error);
		return { report, removed: false };
	}
	const report = await inspectWorkspaceSafety(entry, options);
	if (options.dryRun) return { report, removed: report.status === "SAFE" };
	let reviewDigest: string | undefined;
	if (report.status !== "SAFE") {
		if (report.status !== "REVIEW" || report.removalBlocked || !options.confirmReview) return { report, removed: false };
		try {
			checkedWorkspaceIdentity(cwd, rootId, entry, dirId);
			reviewDigest = await reviewWorkspaceDigest(entry.path);
		} catch (error) {
			return { report: blockWorkspaceRemoval(report, error), removed: false };
		}
		const decision = await options.confirmReview(report);
		if (decision === "pin") {
			const updated = await setWorkspacePin(cwd, entry.name, true, agentDir);
			if (!updated) return { report: blockWorkspaceRemoval(report, "workspace disappeared"), removed: false };
			return { report: { ...report, entry: updated, status: "PINNED", reasons: ["pinned"] }, removed: false, pinned: true };
		}
		if (decision !== "remove") return { report, removed: false };
	}

	const source = recoverySource(cwd, report);
	let saved: RecoveryInfo | undefined;
	if (source) {
		try {
			checkedWorkspaceIdentity(cwd, rootId, entry, dirId);
			saved = await saveRecovery(source);
		} catch (error) {
			return { report: blockWorkspaceRemoval(report, error), removed: false };
		}
	}
	const outcome = await revalidateAndRemoveWorkspace(options, rootId, dirId, report, { recoveryId: saved?.id, reviewDigest });
	// Discard can win the lock between publication and revalidation.
	if (saved && (outcome.removed || fs.existsSync(path.join(workspacesDir(cwd), ".recovery", saved.id, "manifest.json")))) {
		outcome.report.recoveryId = saved.id;
		if (!outcome.removed) outcome.report.recoveryBytes = saved.sizeBytes;
	}
	return outcome;
}

export async function runWorkspaceGc(options: GcOptions): Promise<GcResult> {
	const dryRun = options.dryRun === true;
	const removed: WorkspaceSafetyReport[] = [];
	const kept: GcReport[] = [];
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
	report: GcReport;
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
}): Promise<ReleaseOutcome | undefined> {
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
	const { agentDir, activeSessionIds, now, checkPid } = options;
	const { report, removed } = await collectWorkspace(
		{ cwd: projectCwd, agentDir, activeSessionIds, now, checkPid }, rootId, entry, await readRegistry(projectCwd),
	);
	return { entry, report, removed };
}

export type GcStatusCounts = Record<WorkspaceSafetyStatus, number>;

/** Only removals free bytes. Recovery also includes copies retained after failed removals. */
export function summarizeGc(result: GcResult): {
	counts: GcStatusCounts;
	bytesFreed: number;
	recoveryBytes: number;
	reviewBytes: number;
} {
	const counts: GcStatusCounts = { PINNED: 0, ACTIVE: 0, SAFE: 0, REVIEW: 0 };
	for (const report of [...result.removed, ...result.kept]) {
		counts[report.status] += 1;
	}
	const removedRecoveryBytes = result.removed.reduce((sum, report) => sum + (report.inventory?.preserveBytes ?? 0), 0);
	const bytesFreed = result.removed.reduce((sum, report) => sum + report.sizeBytes, 0) - removedRecoveryBytes;
	const recoveryBytes = result.kept.reduce((sum, report) => sum + (report.recoveryBytes ?? 0), removedRecoveryBytes);
	const reviewBytes = result.kept
		.filter((report) => report.status === "REVIEW")
		.reduce((sum, report) => sum + report.sizeBytes, 0);
	return { counts, bytesFreed, recoveryBytes, reviewBytes };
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
