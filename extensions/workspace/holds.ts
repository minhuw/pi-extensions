import { processStartSync } from "../process-start.ts";
import type { WorkspaceEntry, WorkspaceSafetyReport } from "./registry.ts";
import { sameDirectory } from "./sandbox-grants.ts";

/** Attached to each root's name and directoryId in a single registry transaction. */
export interface WorkspaceHold {
	id: string;
	hostPid: number;
	/** When each process started, if known. Tells it apart from a later one with the same pid. */
	hostStart?: string;
	groupPid?: number;
	groupStart?: string;
	/** The launcher could not confirm that the group exited, and will not look again. */
	uncertain?: true;
}

export function validPid(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 0x7fffffff;
}

export function validStart(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

export function validHolds(value: unknown): value is WorkspaceHold[] {
	return Array.isArray(value) && value.every((hold) =>
		hold && typeof hold.id === "string" && hold.id.length > 0 && validPid(hold.hostPid) &&
		(hold.groupPid === undefined || (validPid(hold.groupPid) && hold.groupPid !== 1)) &&
		(hold.hostStart === undefined || validStart(hold.hostStart)) &&
		(hold.groupStart === undefined || validStart(hold.groupStart)) &&
		(hold.uncertain === undefined || hold.uncertain === true)
	) && new Set(value.map((hold) => hold.id)).size === value.length;
}

function probe(pid: number): "live" | "gone" | "unknown" {
	try {
		process.kill(pid, 0);
		return "live";
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH" ? "gone" : "unknown";
	}
}

/** Whether `pid` now belongs to a later process than the recorded one. An unknown start proves nothing. */
export function pidReused(pid: number, recorded: string | undefined): boolean {
	if (!recorded) return false;
	const start = processStartSync(pid);
	return start !== undefined && start !== recorded;
}

// A dead shell is insufficient. A negative pid probes the entire process group, including
// descendants. While the host is alive, only the owning launcher may drop a hold it has not finished.
function holdState({ hostPid, hostStart, groupPid, groupStart, uncertain }: WorkspaceHold): "live" | "stale" | "unknown" {
	const hostGone = () => probe(hostPid) === "gone" || pidReused(hostPid, hostStart);
	// The launcher's watchdog kills such a group within about a second of the host's death. Only a host
	// killed between spawning the group and attaching the watchdog can leave it running unnoticed.
	if (!groupPid) return hostGone() ? "stale" : "unknown";
	let group = probe(-groupPid);
	// This process keeps a hold it has yet to finish in any case, so skip the lookup for its own launches.
	const unfinished = !uncertain && hostPid === process.pid && !hostGone();
	// The kernel does not reuse a pid while it is a process group id, so a later process there means the group is gone.
	if (group !== "gone" && !unfinished && pidReused(groupPid, groupStart)) group = "gone";
	if (group === "gone") return uncertain || hostGone() ? "stale" : "unknown";
	return group === "live" && !uncertain ? "live" : "unknown";
}

export function pruneStaleHolds(entry: WorkspaceEntry): boolean {
	if (!entry.holds) return false;
	const remaining = entry.holds.filter((hold) => holdState(hold) !== "stale");
	if (remaining.length === entry.holds.length) return false;
	if (remaining.length) entry.holds = remaining;
	else delete entry.holds;
	return true;
}

export function holdRetention(entry: WorkspaceEntry): Pick<WorkspaceSafetyReport, "status" | "reasons" | "removalBlocked"> | undefined {
	const states = entry.holds?.map(holdState);
	if (states?.includes("unknown")) {
		return { status: "REVIEW", removalBlocked: true, reasons: ["cannot confirm workspace process group has exited"] };
	}
	if (states?.includes("live")) return { status: "ACTIVE", reasons: ["in use by a running process group"] };
	return undefined;
}

/** A rename must not let an unrelated registration acquire or collect the held directory. Pass its current identity. */
export function assertNoMovedHold(entries: WorkspaceEntry[], name: string, currentId: string): void {
	if (entries.some((entry) => entry.name !== name && sameDirectory(entry.directoryId, currentId) && holdRetention(entry))) {
		throw new Error(`Workspace "${name}" is held by a process group under another name.`);
	}
}
