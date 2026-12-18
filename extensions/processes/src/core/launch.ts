import { spawn } from "node:child_process";
import type { GroupHold, PreparedLaunch, ShellLaunch } from "../../../sandbox-contract.ts";
import { groupAlive, signalGroup, spawnWatchdog, terminateGroup } from "./group.ts";

export function attachWatchdog(pgid: number): () => void {
	const watchdog = spawnWatchdog(process.pid, pgid);
	let stopped = false;
	const reap = () => {
		if (watchdog.exitCode !== null || watchdog.signalCode !== null) return;
		const wpid = watchdog.pid;
		if (wpid === undefined) return;
		try {
			if (signalGroup(wpid, "SIGKILL")) return;
		} catch (error) {
			// Darwin can report EPERM for a group containing only an exiting
			// watchdog. Use our child handle, which also handles a reaped pid.
			if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
		}
		watchdog.kill("SIGKILL");
	};
	watchdog.once("spawn", () => {
		if (stopped) reap();
	});
	return () => {
		stopped = true;
		reap();
	};
}

// Node drains unread pipes on exit. Keep them readable even if the shell exits
// before commit returns or before the group id has been recorded.
function retainOutput() {}

function spawnChild({ file, args, env }: ShellLaunch, cwd: string) {
	const child = spawn(file, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
	const exited = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => child.once("exit", (code, signal) => resolve([code, signal])));
	const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
	// The error may arrive before the caller can await this promise.
	const spawned = new Promise<Error | undefined>((resolve) => {
		const onError = (error: Error) => resolve(error);
		child.once("error", onError);
		child.once("spawn", () => {
			child.off("error", onError);
			resolve(undefined);
		});
	});
	child.stdout.on("readable", retainOutput);
	child.stderr.on("readable", retainOutput);
	return { child, exited, closed, spawned };
}

/** Span the gap between synchronous spawn under the lock and adoption by the manager. */
export async function launchGroup(
	start: { command: string; cwd: string },
	shell: ShellLaunch,
	permit: PreparedLaunch | undefined,
	validate: () => void,
	spawningPids: Set<number>,
	watch: (pid: number) => () => void,
	graceMs: number,
) {
	let pending: ReturnType<typeof spawnChild> | undefined;
	let hold: GroupHold | undefined;
	let stopWatchdog: (() => void) | undefined;
	let attempted = false;
	let registrationAttempted = false;
	const launch = (group?: GroupHold) => {
		if (attempted) throw new Error("Launch permit already consumed.");
		attempted = true;
		hold = group;
		validate();
		pending = spawnChild(shell, start.cwd);
		if (pending.child.pid !== undefined) spawningPids.add(pending.child.pid);
	};
	try {
		if (permit) await permit.commit(launch);
		else launch();
		if (!pending) throw new Error("Launch permit did not start a process.");
		const { child, exited, closed, spawned } = pending;
		const error = await spawned;
		if (error) throw new Error(`Failed to start "${start.command}" in ${start.cwd}: ${error.message}`);
		const pid = child.pid;
		if (pid === undefined) throw new Error(`Spawned "${start.command}" without a pid.`);
		stopWatchdog = watch(pid);
		if (hold) {
			registrationAttempted = true;
			await hold.started(pid);
		}
		validate();
		child.stdout.off("readable", retainOutput);
		child.stderr.off("readable", retainOutput);
		return { child, pid, exited, closed, hold, stopWatchdog };
	} catch (error) {
		// A commit can fail after invoking the callback. Never abandon that group
		// or report a failed spawn on the strength of the commit error alone.
		const failures: unknown[] = [error];
		let outcome: "not-started" | "gone" | "unknown" = "not-started";
		if (pending) {
			const { child, spawned } = pending;
			const spawnError = await spawned;
			if (!spawnError || child.pid !== undefined) {
				outcome = "unknown";
				if (!registrationAttempted && hold && child.pid !== undefined) {
					try {
						await hold.started(child.pid);
					} catch (registrationError) {
						failures.push(registrationError);
					}
				}
				try {
					if (child.pid === undefined) child.kill("SIGKILL");
					else if (await terminateGroup(child.pid, graceMs) !== "stuck" && !groupAlive(child.pid)) {
						outcome = "gone";
						stopWatchdog?.();
					} else throw new Error(`Process group ${child.pid} survived SIGKILL.`);
				} catch (cleanupError) {
					failures.push(cleanupError);
				}
			}
			child.stdout.destroy();
			child.stderr.destroy();
		}
		try {
			await hold?.finish(outcome);
		} catch (cleanupError) {
			failures.push(cleanupError);
		}
		if (failures.length > 1) throw new AggregateError(failures, `Launch and cleanup failed: ${failures.map(String).join(", ")}`);
		throw error;
	} finally {
		attempted = true;
		if (pending?.child.pid !== undefined) spawningPids.delete(pending.child.pid);
	}
}
