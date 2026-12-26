import type { ChildProcessByStdio } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type { GroupHold, LaunchGate, PreparedLaunch, SandboxOperation, ShellLaunch } from "../../sandbox-contract.ts";
import { groupAlive, pidAlive, signalGroup, terminateGroup } from "./core/group.ts";
import { attachWatchdog, launchGroup } from "./core/launch.ts";
import { LogFile } from "./core/logfile.ts";
import { httpUp, pollUntil, tcpOpen } from "./core/probes.ts";
import { compilePattern, findLocalUrls, LineSplitter, urlPort } from "./core/text.ts";
import { assertTimerLimit } from "./core/timeout.ts";
import {
	isLiveStatus,
	type LogQuery,
	type LogRead,
	type ManagerOptions,
	type ProcessEvent,
	type ProcessInfo,
	type ProcessManager,
	type StartOptions,
	type StopResult,
	type WaitOptions,
} from "./types.ts";

const DEFAULT_MAX_LIVE = 16;
const DEFAULT_MAX_LOG_BYTES = 32 * 1024 * 1024;
const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_ERROR_COOLDOWN_MS = 30_000;
const DEFAULT_GRACE_MS = 3000;
const DEFAULT_READY_TIMEOUT_SECONDS = 120;
const DEFAULT_WAIT_TIMEOUT_SECONDS = 600;
/** start() waits at most this long, so an immediate exit shows in its result without delaying it. */
const START_SETTLE_MS = 150;
/** After the shell exits, descendants holding its pipes get this long before the run finishes anyway. */
const CLOSE_GRACE_MS = 2000;
/** After the shell exits on its own, what remains of its group is terminated after this pause. */
const LEFTOVER_PAUSE_MS = 100;
const LEFTOVER_GRACE_MS = 1000;
const MAX_URLS = 5;
const TAIL_LINES = 20;
const TAIL_BYTES = 4096;
const ERROR_BATCH = 10;

/** Start options compiled once and reused by restarts. */
interface Plan {
	disabled: boolean;
	pattern?: RegExp;
	port?: number;
	url?: string;
	timeoutMs: number;
	errorPattern?: RegExp;
}

/** State of one spawn; a restart replaces it. */
interface Run {
	child: ChildProcessByStdio<null, Readable, Readable>;
	pid: number;
	/** Readiness criteria not yet met: "pattern", "port", "url", or "auto-url". */
	pending: Set<string>;
	autoProbing: boolean;
	stopProbes: Array<() => void>;
	stopWatchdog?: () => void;
	readyTimer?: NodeJS.Timeout;
	errorLines: string[];
	suppressed: number;
	errorMuted: boolean;
	errorTimer?: NodeJS.Timeout;
	exited: boolean;
	stopping?: Promise<StopResult>;
	/** The stop under way asked for its exit to be reported. */
	report?: boolean;
	termination?: ReturnType<typeof terminateGroup>;
	hold?: GroupHold;
	holdFinished?: Promise<void>;
	groupGone: boolean;
	finished: Promise<void>;
}

interface ProcessRecord {
	info: ProcessInfo;
	options: StartOptions;
	/** Separate from the plain session id used for notifications. */
	gateOwner?: string;
	policyKey?: string;
	plan: Plan;
	log: LogFile;
	run?: Run;
	restarting?: Promise<void>;
	lastByte?: number;
}

interface Invocation {
	shell: ShellLaunch;
	permit?: PreparedLaunch;
	validate(): void;
}

interface Wait {
	id: string;
	record: ProcessRecord;
	options: WaitOptions;
	pattern?: RegExp;
	timer: NodeJS.Timeout;
}

export function createProcessManager(options: ManagerOptions): ProcessManager {
	return createManagerCore(options).manager;
}

/** @internal Exposed for deterministic stale-run regression tests. */
export function createProcessManagerForTest(options: ManagerOptions): {
	manager: ProcessManager;
	relaunchWithoutStop(idOrName: string): Promise<ProcessInfo>;
} {
	const core = createManagerCore(options);
	return {
		manager: core.manager,
		async relaunchWithoutStop(idOrName: string): Promise<ProcessInfo> {
			const record = core.find(idOrName);
			await core.withReservation(record, undefined, "start", (invocation) => core.launch(record, invocation));
			return core.snapshot(record);
		},
	};
}

function createManagerCore(options: ManagerOptions) {
	if (process.platform === "win32") throw new Error("The process manager supports macOS and Linux only.");
	const maxLive = options.maxLive ?? DEFAULT_MAX_LIVE;
	const maxLogBytes = options.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES;
	const errorCooldownMs = options.errorCooldownMs ?? DEFAULT_ERROR_COOLDOWN_MS;
	fs.mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
	fs.chmodSync(options.stateDir, 0o700);
	sweep(options.stateDir, options.retentionMs ?? DEFAULT_RETENTION_MS);
	const runDir = path.join(options.stateDir, `${process.pid}-${Date.now()}`);
	fs.mkdirSync(runDir, { mode: 0o700 });
	fs.chmodSync(runDir, 0o700);
	const ownerPath = path.join(runDir, "owner.json");
	fs.writeFileSync(ownerPath, `${JSON.stringify({ pid: process.pid, startedAt: Date.now() })}\n`, { mode: 0o600 });
	fs.chmodSync(ownerPath, 0o600);

	const records = new Map<string, ProcessRecord>();
	// Includes pending starts and replacements even during the gap between groups.
	const reservations = new Set<ProcessRecord>();
	const waits = new Map<string, Wait>();
	const listeners = new Set<(event: ProcessEvent) => void>();
	const inFlight = new Set<Promise<unknown>>();
	const spawningPids = new Set<number>();
	const shutdownController = new AbortController();
	let shuttingDown = false;
	let shutdownPromise: Promise<void> | undefined;

	const assertNotShuttingDown = () => {
		if (shuttingDown) throw new Error("Process manager is shutting down.");
	};

	function trackInFlight<T>(work: () => Promise<T>): Promise<T> {
		let settled = false;
		let promise!: Promise<T>;
		const done = () => {
			settled = true;
			if (promise) inFlight.delete(promise);
		};
		promise = (async () => {
			try {
				return await work();
			} finally {
				done();
			}
		})();
		if (!settled) inFlight.add(promise);
		return promise;
	}

	const emit = (event: ProcessEvent) => {
		for (const listener of [...listeners]) {
			try {
				listener(event);
			} catch {
				// Isolate listener failure so remaining listeners and exit tracking continue.
			}
		}
	};
	const snapshot = (record: ProcessRecord): ProcessInfo => ({ ...record.info, urls: [...record.info.urls] });
	const changed = (record: ProcessRecord) => emit({ type: "changed", process: snapshot(record) });
	const tail = (record: ProcessRecord) => {
		try {
			return record.log.read({ tail: TAIL_LINES, maxBytes: TAIL_BYTES }, true).lines;
		} catch {
			return [];
		}
	};
	const live = () => [...records.values()].filter((record) => isLiveStatus(record.info.status));
	const current = (record: ProcessRecord, run: Run) => record.run === run;
	const active = (record: ProcessRecord, run: Run) => current(record, run) && !run.exited;

	function find(idOrName: string): ProcessRecord {
		const byId = records.get(idOrName);
		if (byId) return byId;
		const named = [...records.values()].filter((record) => record.info.name === idOrName);
		const found = named.find((record) => isLiveStatus(record.info.status) || record.restarting !== undefined) ?? named.at(-1);
		if (!found) throw new Error(`Unknown process "${idOrName}".`);
		return found;
	}

	function uniqueId(prefix: string, taken: (id: string) => boolean): string {
		for (;;) {
			const id = `${prefix}_${randomBytes(2).toString("hex")}`;
			if (!taken(id)) return id;
		}
	}

	function defaultName(command: string): string {
		const first = command.trim().split(/\s+/).find((word) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) ?? "";
		const slug = path.basename(first).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "process";
		const names = new Set([...records.values(), ...reservations].map((record) => record.info.name));
		let name = slug;
		for (let suffix = 2; names.has(name); suffix++) name = `${slug}-${suffix}`;
		return name;
	}

	// An approval prompt can outlive Pi. Nothing has been committed yet, so
	// shutdown may abandon the reply without waiting for user interaction.
	async function preflight(pending: Promise<PreparedLaunch>) {
		const { signal } = shutdownController;
		let cancel!: () => void;
		const cancelled = new Promise<never>((_, reject) => {
			cancel = () => reject(new Error("Process manager is shutting down."));
			if (signal.aborted) cancel();
			else signal.addEventListener("abort", cancel, { once: true });
		});
		try {
			return await Promise.race([pending, cancelled]);
		} finally {
			signal.removeEventListener("abort", cancel);
		}
	}

	function checkOwner(record: ProcessRecord, gate?: LaunchGate) {
		if (record.gateOwner !== gate?.owner || (gate && !gate.owner)) {
			throw new Error(`Process "${record.info.name}" belongs to a different owner or requires its original launch gate.`);
		}
	}

	async function withReservation<T>(
		record: ProcessRecord,
		gate: LaunchGate | undefined,
		kind: SandboxOperation["kind"],
		work: (invocation: Invocation) => Promise<T>,
		input = record.options,
	): Promise<T> {
		assertNotShuttingDown();
		checkOwner(record, gate);
		const { id, name, command, cwd } = record.info;
		const before = record.run;
		if ([...reservations].some((other) => other.info.name === name)) throw new Error(`Process name "${name}" is reserved.`);
		const occupied = new Set([...live(), ...reservations]);
		const clash = [...occupied].find((other) => other !== record && other.info.name === name);
		if (clash) throw new Error(`Another live process (${clash.info.id}) is named "${name}".`);
		// An attached run belongs to the call waiting for it; it takes a slot only once detached, even if that exceeds the limit.
		const counted = [...occupied].filter((other) => !other.info.attached);
		if (!record.info.attached && !occupied.has(record) && counted.length >= maxLive) throw new Error(`Live process limit reached (${maxLive}); stop one first.`);
		reservations.add(record);
		const validate = () => {
			assertNotShuttingDown();
			checkOwner(record, gate);
			if (!reservations.has(record) || record.run !== before || (before && records.get(id) !== record)) {
				throw new Error(`Process "${name}" changed during launch.`);
			}
		};
		try {
			const configuredShell = input.shell ?? options.shell;
			let shell: ShellLaunch = { file: configuredShell.shell, args: [...configuredShell.args, command], env: { ...process.env, ...input.env } };
			let permit: PreparedLaunch | undefined;
			if (gate) {
				const prepared = await preflight(gate.prepare({ kind, command, cwd }, shell));
				validate();
				// Snapshot the exact executable, arguments and environment before any stop or lock wait.
				const { file, args, env } = prepared.launch;
				shell = { file, args: [...args], env: { ...env } };
				permit = { key: prepared.key, launch: shell, commit: prepared.commit.bind(prepared) };
			}
			return await work({ shell, permit, validate });
		} finally {
			reservations.delete(record);
		}
	}

	function launch(record: ProcessRecord, { shell, permit, validate }: Invocation, restart = false): Promise<void> {
		return trackInFlight(async () => {
			const { options: start, plan } = record;
			const { child, pid, exited, closed, hold, stopWatchdog } = await launchGroup(start, shell, permit, validate, spawningPids, attachWatchdog, DEFAULT_GRACE_MS);
			const pending = new Set<string>();
			if (plan.pattern) pending.add("pattern");
			if (plan.port !== undefined) pending.add("port");
			if (plan.url !== undefined) pending.add("url");
			if (!plan.disabled && pending.size === 0) pending.add("auto-url");
			const run: Run = { child, pid, hold, groupGone: false, pending, autoProbing: false, stopProbes: [], stopWatchdog, errorLines: [], suppressed: 0, errorMuted: false, exited: false, finished: Promise.resolve() };
			if (record.run) {
				stopReadiness(record.run);
				clearTimeout(record.run.errorTimer);
			}
			record.run = run;
			record.policyKey = permit?.key;
			const { info } = record;
			records.set(info.id, record);
			if (restart) {
				info.restarts++;
				// The call that waited for an attached run ended with the run this one replaces.
				info.attached = false;
			}
			info.pid = pid;
			info.status = plan.disabled ? "running" : "starting";
			info.startedAt = Date.now();
			info.urls = [];
			for (const key of ["readyAt", "endedAt", "exitCode", "signal"] as const) delete info[key];

			const splitters = [new LineSplitter(), new LineSplitter()];
			const output = (splitter: LineSplitter) => (chunk: Buffer) => {
				if (!current(record, run)) return;
				record.log.append(chunk);
				record.lastByte = chunk.at(-1);
				record.info.logBytes = record.log.bytes;
				for (const line of splitter.push(chunk)) onLine(record, run, line);
				if (record.info.attached) record.options.onOutput?.(chunk);
			};
			child.stdout.on("data", output(splitters[0]));
			child.stderr.on("data", output(splitters[1]));

			if (!plan.disabled) {
				if (plan.port !== undefined) {
					const port = plan.port;
					run.stopProbes.push(pollUntil(() => tcpOpen(port), 500, () => satisfy(record, run, "port")));
				}
				if (plan.url !== undefined) {
					const url = plan.url;
					run.stopProbes.push(pollUntil(() => httpUp(url), 1000, () => satisfy(record, run, "url")));
				}
				run.readyTimer = setTimeout(() => {
					if (active(record, run) && record.info.status === "starting") emit({ type: "ready_timeout", process: snapshot(record), tail: tail(record) });
				}, plan.timeoutMs);
			}
			run.finished = track(record, run, exited, closed, splitters);
			// Natural exits may have no awaiting caller. Keep failures visible and
			// leave the original promise rejected for stop/restart.
			void run.finished.catch((error) => process.emitWarning(`Process group ${pid} cleanup failed: ${error}`));
			if (restart) {
				const separator = `${record.lastByte === undefined || record.lastByte === 10 ? "" : "\n"}--- restart ${info.restarts} ---\n`;
				try {
					record.log.append(Buffer.from(separator));
					record.lastByte = 10;
					info.logBytes = record.log.bytes;
				} catch (error) {
					await stop(record, DEFAULT_GRACE_MS);
					throw error;
				}
			}
			changed(record);
			// The wait ends with the period, the run's end, or shutdown, whichever comes first. run.finished may reject:
			// the await below is the one place that surfaces it, so the race must not see that rejection.
			const settled = new AbortController();
			try {
				await Promise.race([
					delay(START_SETTLE_MS, undefined, { signal: AbortSignal.any([settled.signal, shutdownController.signal]) }),
					run.finished.catch(() => {}),
				]);
			} catch (error) {
				if ((error as { name?: string }).name !== "AbortError") throw error;
			} finally {
				// Nothing is left waiting once the run has ended.
				settled.abort();
			}
			if (shuttingDown) {
				await stop(record, DEFAULT_GRACE_MS);
				throw new Error("Process manager is shutting down.");
			}
			if (!isLiveStatus(info.status)) await run.finished;
		});
	}

	function finishHold(run: Run) {
		if (run.hold) {
			const hold = run.hold;
			delete run.hold;
			run.holdFinished = hold.finish(run.groupGone ? "gone" : "unknown");
		}
		return run.holdFinished;
	}

	// A requested stop can still be draining descendants when the shell exits.
	// Wait for group termination, never for stop() itself (it awaits track()).
	async function reap(run: Run) {
		try {
			if (!run.termination && groupAlive(run.pid)) {
				await delay(LEFTOVER_PAUSE_MS);
				if (groupAlive(run.pid)) run.termination = terminateGroup(run.pid, LEFTOVER_GRACE_MS);
			}
			if (await run.termination !== "stuck") run.groupGone = !groupAlive(run.pid);
			if (run.groupGone) run.stopWatchdog?.();
		} finally {
			await finishHold(run);
		}
	}

	async function track(record: ProcessRecord, run: Run, exited: Promise<[number | null, NodeJS.Signals | null]>, closed: Promise<void>, splitters: LineSplitter[]): Promise<void> {
		const [code, signal] = await exited;
		run.exited = true;
		stopReadiness(run);
		let timer: NodeJS.Timeout | undefined;
		const [cleanup] = await Promise.allSettled([
			reap(run),
			Promise.race([closed, new Promise<void>((resolve) => (timer = setTimeout(resolve, CLOSE_GRACE_MS)))]),
		]);
		clearTimeout(timer);
		clearTimeout(run.errorTimer);
		run.child.stdout.destroy();
		run.child.stderr.destroy();
		if (current(record, run)) {
			try {
				for (const splitter of splitters) for (const line of splitter.end()) handleLine(record, run, line);
				record.log.close();
			} finally {
				if (run.errorLines.length) emitErrors(record, run);
				const requested = run.stopping !== undefined;
				record.info.exitCode = code;
				record.info.signal = signal;
				record.info.status = requested ? "stopped" : "exited";
				record.info.endedAt = Date.now();
				const lines = tail(record);
				emit({ type: "exit", process: snapshot(record), requested, ...(run.report ? { report: true } : {}), tail: lines });
				for (const wait of [...waits.values()]) {
					if (wait.record === record) finishWait(wait, wait.options.until === "exit" ? "satisfied" : "exited");
				}
				changed(record);
			}
		}
		if (cleanup.status === "rejected") throw cleanup.reason;
	}

	function onLine(record: ProcessRecord, run: Run, line: string): void {
		if (active(record, run)) handleLine(record, run, line);
	}

	function handleLine(record: ProcessRecord, run: Run, line: string): void {
		if (!current(record, run)) return;
		const { info, plan } = record;
		const fresh = findLocalUrls(line).filter((url) => !info.urls.includes(url));
		if (fresh.length && info.urls.length < MAX_URLS) {
			info.urls.push(...fresh.slice(0, MAX_URLS - info.urls.length));
			changed(record);
		}
		if (run.pending.has("auto-url") && !run.autoProbing && info.urls.length && !run.exited && !run.stopping) {
			run.autoProbing = true;
			const port = urlPort(info.urls[0]);
			run.stopProbes.push(pollUntil(() => tcpOpen(port), 500, () => satisfy(record, run, "auto-url")));
		}
		if (plan.pattern?.test(line)) satisfy(record, run, "pattern");
		if (plan.errorPattern?.test(line)) onErrorLine(record, run, line);
		for (const wait of [...waits.values()]) {
			if (wait.record === record && wait.pattern?.test(line)) finishWait(wait, "satisfied", line);
		}
	}

	function onErrorLine(record: ProcessRecord, run: Run, line: string): void {
		if (run.errorMuted) {
			if (run.errorLines.length < ERROR_BATCH) run.errorLines.push(line);
			else run.suppressed++;
			return;
		}
		run.errorLines.push(line);
		emitErrors(record, run);
		mute(record, run);
	}

	function mute(record: ProcessRecord, run: Run): void {
		run.errorMuted = true;
		run.errorTimer = setTimeout(() => {
			run.errorMuted = false;
			if (!run.errorLines.length || !active(record, run)) return;
			emitErrors(record, run);
			mute(record, run);
		}, errorCooldownMs);
	}

	function emitErrors(record: ProcessRecord, run: Run): void {
		emit({ type: "error_output", process: snapshot(record), lines: run.errorLines, suppressed: run.suppressed });
		run.errorLines = [];
		run.suppressed = 0;
	}

	function satisfy(record: ProcessRecord, run: Run, kind: string): void {
		if (!active(record, run) || record.info.status !== "starting" || !run.pending.delete(kind) || run.pending.size) return;
		stopReadiness(run);
		record.info.status = "ready";
		record.info.readyAt = Date.now();
		emit({ type: "ready", process: snapshot(record), via: kind });
		for (const wait of [...waits.values()]) {
			if (wait.record === record && wait.options.until === "ready") finishWait(wait, "satisfied");
		}
		changed(record);
	}

	function stopReadiness(run: Run): void {
		for (const stop of run.stopProbes) stop();
		run.stopProbes = [];
		clearTimeout(run.readyTimer);
	}

	function finishWait(wait: Wait, outcome: "satisfied" | "timeout" | "exited", line?: string): void {
		if (!waits.delete(wait.id)) return;
		clearTimeout(wait.timer);
		const { record, options } = wait;
		emit({ type: "wait_done", process: snapshot(record), waitId: wait.id, until: options.until, outcome, ...(line === undefined ? {} : { line }), tail: tail(record) });
	}

	async function stop(record: ProcessRecord, graceMs: number, report = false): Promise<StopResult> {
		const run = record.run;
		if (!run) return { process: snapshot(record), outcome: "already" };
		if (run.exited) {
			await run.finished;
			return { process: snapshot(record), outcome: run.groupGone ? "already" : "stuck" };
		}
		if (run.stopping) return run.stopping;
		run.report = report;
		stopReadiness(run);
		record.info.status = "stopping";
		run.stopping = (async () => {
			run.termination = terminateGroup(run.pid, graceMs);
			let outcome: StopResult["outcome"];
			try {
				outcome = await run.termination;
			} catch (error) {
				await finishHold(run);
				throw error;
			}
			if (outcome === "stuck") await finishHold(run);
			else await run.finished;
			return { process: snapshot(record), outcome: run.groupGone ? outcome : "stuck" };
		})();
		changed(record);
		return run.stopping;
	}

	async function restartRecord(record: ProcessRecord, gate?: LaunchGate): Promise<ProcessInfo> {
		assertNotShuttingDown();
		return trackInFlight(async () => {
			const previous = record.restarting;
			let release!: () => void;
			const queued = new Promise<void>((resolve) => { release = resolve; });
			record.restarting = queued;
			try {
				if (previous) await previous;
				assertNotShuttingDown();
				if (records.get(record.info.id) !== record) throw new Error(`Unknown process "${record.info.id}".`);
				return await withReservation(record, gate, "restart", async (invocation) => {
					// Preparation, including any user interaction, must finish before SIGTERM.
					const result = await stop(record, DEFAULT_GRACE_MS);
					invocation.validate();
					if (result.outcome === "stuck" || !record.run?.groupGone) {
						throw new Error(`Cannot confirm process group "${record.info.name}" exited; not restarting.`);
					}
					await launch(record, invocation, true);
					return snapshot(record);
				});
			} finally {
				if (record.restarting === queued) delete record.restarting;
				release();
			}
		});
	}

	const manager: ProcessManager = {
		sandboxVersion: 1,
		async start(start, gate) {
			assertNotShuttingDown();
			return trackInFlight(async () => {
				assertNotShuttingDown();
				if (!start.command.trim()) throw new Error("command must not be empty.");
				if (!path.isAbsolute(start.cwd)) throw new Error(`cwd must be absolute, got "${start.cwd}".`);
				const plan = compile(start);
				const twin = start.reuse === false ? undefined : [...live(), ...reservations].find((record) =>
					!record.info.attached && (start.name === undefined ? record.options.command === start.command && record.options.cwd === start.cwd : record.info.name === start.name),
				);
				if (twin) {
					if (twin.options.command !== start.command || twin.options.cwd !== start.cwd) {
						throw new Error(`Process "${twin.info.name}" is already running "${twin.options.command}" in ${twin.options.cwd}; stop it or pick another name.`);
					}
					if (twin.info.owner !== start.owner) throw new Error(`Process "${twin.info.name}" belongs to a different owner.`);
					return withReservation(twin, gate, start.attached ? "bash" : "start", async ({ permit }) => {
						if (!twin.run || twin.run.exited || twin.run.stopping || twin.policyKey !== permit?.key) {
							throw new Error(`Process "${twin.info.name}" is stopping or has a different sandbox policy; stop it or pick another name.`);
						}
						return { process: snapshot(twin), reused: true };
					}, start);
				}
				const id = uniqueId("p", (candidate) => records.has(candidate) || [...reservations].some((other) => other.info.id === candidate));
				const logPath = path.join(runDir, `${id}.log`);
				const record: ProcessRecord = {
					info: { id, name: start.name ?? defaultName(start.nameFrom ?? start.command), command: start.command, cwd: start.cwd, owner: start.owner, pid: undefined, status: "starting", startedAt: Date.now(), urls: [], logPath, logBytes: 0, restarts: 0, attached: start.attached ?? false },
					gateOwner: gate?.owner,
					options: { ...start, env: start.env && { ...start.env } },
					plan,
					log: new LogFile(logPath, maxLogBytes),
				};
				try {
					await withReservation(record, gate, start.attached ? "bash" : "start", async (invocation) => {
						const fd = fs.openSync(logPath, "a", 0o600);
						try {
							fs.fchmodSync(fd, 0o600);
						} finally {
							fs.closeSync(fd);
						}
						await launch(record, invocation);
					});
				} catch (error) {
					if (!record.run || !isLiveStatus(record.info.status)) {
						for (const wait of [...waits.values()]) {
							if (wait.record === record) {
								clearTimeout(wait.timer);
								waits.delete(wait.id);
							}
						}
						records.delete(id);
						record.log.remove();
					}
					throw error;
				}
				return { process: snapshot(record), reused: false };
			});
		},

		list: () => [...records.values()].map(snapshot),

		get: (idOrName) => snapshot(find(idOrName)),

		async logs(idOrName: string, query: LogQuery = {}): Promise<LogRead> {
			const record = find(idOrName);
			return record.log.read(query, !isLiveStatus(record.info.status));
		},

		stop: (idOrName, graceMs = DEFAULT_GRACE_MS, report) => stop(find(idOrName), graceMs, report),

		async restart(idOrName, gate) {
			assertNotShuttingDown();
			return restartRecord(find(idOrName), gate);
		},

		wait(idOrName, waitOptions) {
			const record = find(idOrName);
			const { until } = waitOptions;
			if (until !== "ready" && until !== "exit" && until !== "match") throw new Error(`Unknown wait condition "${String(until)}".`);
			if (until === "ready" && record.plan.disabled) throw new Error(`Process "${record.info.name}" has readiness disabled; wait for "exit" instead.`);
			let pattern: RegExp | undefined;
			if (until === "match") {
				if (waitOptions.pattern === undefined) throw new Error('A "match" wait needs a pattern.');
				pattern = compilePattern(waitOptions.pattern, "pattern");
			}
			const seconds = waitOptions.timeoutSeconds ?? DEFAULT_WAIT_TIMEOUT_SECONDS;
			if (!Number.isFinite(seconds) || seconds <= 0) throw new Error(`timeoutSeconds must be a positive number, got ${seconds}.`);
			assertTimerLimit(seconds, "timeoutSeconds");
			const id = uniqueId("w", (candidate) => waits.has(candidate));
			const wait: Wait = { id, record, options: { ...waitOptions }, pattern, timer: setTimeout(() => finishWait(wait, "timeout"), seconds * 1000) };
			waits.set(id, wait);
			const ended = !isLiveStatus(record.info.status);
			if (until === "ready" && record.info.status === "ready") process.nextTick(() => finishWait(wait, "satisfied"));
			else if (ended) process.nextTick(() => finishWait(wait, until === "exit" ? "satisfied" : "exited"));
			return id;
		},

		detach(idOrName) {
			const record = find(idOrName);
			record.info.attached = false;
			changed(record);
			return snapshot(record);
		},

		discard(idOrName) {
			const record = find(idOrName);
			if (isLiveStatus(record.info.status) || record.restarting) {
				throw new Error(`Process "${record.info.name}" is still ${record.restarting ? "restarting" : record.info.status}; stop it first.`);
			}
			record.log.remove();
			records.delete(record.info.id);
		},

		cancelWait(waitId) {
			const wait = waits.get(waitId);
			if (!wait) return false;
			clearTimeout(wait.timer);
			return waits.delete(waitId);
		},

		clear() {
			let count = 0;
			for (const [id, record] of records) {
				if (isLiveStatus(record.info.status) || record.restarting) continue;
				record.log.remove();
				records.delete(id);
				count++;
			}
			return count;
		},

		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},

		killAllSync() {
			for (const pid of spawningPids) signalGroup(pid, "SIGKILL");
			for (const record of live()) {
				const pid = record.run?.pid ?? record.info.pid;
				if (pid !== undefined) signalGroup(pid, "SIGKILL");
			}
		},

		shutdown() {
			shuttingDown = true;
			shutdownController.abort();
			shutdownPromise ??= (async () => {
				const stuck = new Set<Run>();
				for (;;) {
					const pending = [...inFlight];
					const toStop = live().filter((record) => record.run !== undefined && !stuck.has(record.run));
					if (pending.length === 0 && toStop.length === 0) break;
					await Promise.all([
						Promise.allSettled(pending),
						Promise.all(
							toStop.map(async (record) => {
								const run = record.run!;
								const result = await stop(record, DEFAULT_GRACE_MS);
								if (result.outcome === "stuck") stuck.add(run);
							}),
						),
					]);
				}
			})();
			return shutdownPromise;
		},
	};

	return { manager, find, launch, snapshot, withReservation };
}

function compile(start: StartOptions): Plan {
	const errorPattern = start.errorPattern === undefined ? undefined : compilePattern(start.errorPattern, "errorPattern");
	if (start.ready === false) return { disabled: true, timeoutMs: 0, errorPattern };
	const spec = start.ready ?? {};
	if (spec.port !== undefined && !(Number.isInteger(spec.port) && spec.port > 0 && spec.port < 65536)) throw new Error(`ready.port must be a TCP port, got ${spec.port}.`);
	if (spec.url !== undefined && !/^https?:$/.test(URL.canParse(spec.url) ? new URL(spec.url).protocol : "")) throw new Error(`ready.url must be an http(s) URL, got "${spec.url}".`);
	const seconds = spec.timeoutSeconds ?? DEFAULT_READY_TIMEOUT_SECONDS;
	if (!Number.isFinite(seconds) || seconds <= 0) throw new Error(`ready.timeoutSeconds must be a positive number, got ${seconds}.`);
	assertTimerLimit(seconds, "ready.timeoutSeconds");
	return {
		disabled: false,
		pattern: spec.pattern === undefined ? undefined : compilePattern(spec.pattern, "ready.pattern"),
		port: spec.port,
		url: spec.url,
		timeoutMs: seconds * 1000,
		errorPattern,
	};
}

/** Deletes run directories whose owner pid is dead and whose newest file is older than `retentionMs`. */
function sweep(stateDir: string, retentionMs: number): void {
	for (const entry of fs.readdirSync(stateDir, { withFileTypes: true })) {
		const match = /^(\d+)-\d+$/.exec(entry.name);
		if (!entry.isDirectory() || !match || pidAlive(Number(match[1]))) continue;
		const dir = path.join(stateDir, entry.name);
		let newest: number;
		let files: string[];
		try {
			newest = fs.statSync(dir).mtimeMs;
			files = fs.readdirSync(dir);
		} catch (error) {
			if (isEnoent(error)) continue;
			throw error;
		}
		for (const file of files) {
			try {
				const mtimeMs = fs.statSync(path.join(dir, file)).mtimeMs;
				if (mtimeMs > newest) newest = mtimeMs;
			} catch (error) {
				if (isEnoent(error)) continue;
				throw error;
			}
		}
		if (Date.now() - newest > retentionMs) {
			try {
				fs.rmSync(dir, { recursive: true, force: true });
			} catch (error) {
				if (isEnoent(error)) continue;
				throw error;
			}
		}
	}
}

function isEnoent(error: unknown): boolean {
	return (error as NodeJS.ErrnoException).code === "ENOENT";
}
