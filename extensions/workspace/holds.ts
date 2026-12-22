import type { WorkspaceEntry, WorkspaceSafetyReport } from "./registry.ts";
import { sameDirectory } from "./sandbox-grants.ts";

/** Attached to each root's name and directoryId in a single registry transaction. */
export interface WorkspaceHold {
	id: string;
	hostPid: number;
	groupPid?: number;
	uncertain?: true;
}

export function validPid(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 0x7fffffff;
}

export function validHolds(value: unknown): value is WorkspaceHold[] {
	return Array.isArray(value) && value.every((hold) =>
		hold && typeof hold.id === "string" && hold.id.length > 0 && validPid(hold.hostPid) &&
		(hold.groupPid === undefined || (validPid(hold.groupPid) && hold.groupPid !== 1)) &&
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

// A dead shell is insufficient. A negative pid probes the entire process group, including
// descendants. Only the owning launcher may drop a hold while the host is still alive.
function holdState(hold: WorkspaceHold): "live" | "stale" | "unknown" {
	if (!hold.groupPid) return "unknown";
	const group = probe(-hold.groupPid);
	if (group === "gone" && probe(hold.hostPid) === "gone") return "stale";
	return group === "live" && !hold.uncertain ? "live" : "unknown";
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
