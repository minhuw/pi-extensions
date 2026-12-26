// Pi's bash tool, executed through the process manager. A command runs attached: the call waits for it and Pi formats
// the result as usual. When it keeps running (the user sends a message, it prints a local URL and stays up, or it runs
// past PROMOTE_AFTER_MS without an explicit timeout) it is detached into a managed process instead of blocking the
// turn, and the result tells the model so; its exit then arrives as a process-event notification. The explicit timeout
// and the abort signal still govern the detached run until it exits. In a child session elapsed time alone detaches
// nothing: a child has nobody to talk to meanwhile, and once it ends its turn it has reported, without the result.
// A top-level print or JSON session never detaches, even for a URL or a message: the turn's end quits Pi and would
// kill the command. A child keeps its own rules when it reports one of those modes.
import { realpathSync } from "node:fs";
import { constants } from "node:os";
import { createBashToolDefinition, getShellConfig, type BashOperations, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { LaunchGate } from "../../sandbox-contract.ts";
import { assertTimerLimit } from "./core/timeout.ts";
import type { GateFor } from "./sandbox/adapter.ts";
import type { ManagerOptions, ProcessInfo, ProcessManager } from "./types.ts";

export interface BashTiming {
	/** In a top-level TUI or RPC session, a command without an explicit timeout moves to the background after this long. */
	promoteAfterMs: number;
	/** A command that printed a local URL moves once it is still running this long afterwards. */
	urlSettleMs: number;
	/** A user message promotes commands once they have run at least this long. */
	inputMinRunMs: number;
}

export const DEFAULT_TIMING: BashTiming = { promoteAfterMs: 120_000, urlSettleMs: 2_000, inputMinRunMs: 3_000 };

const STOP_GRACE_MS = 1_000;

interface Foreground {
	startedAt: number;
	promote(reason: string): void;
}

interface Promotion {
	process: ProcessInfo;
	reason: string;
}

function exitCode(process: ProcessInfo): number | null {
	if (process.exitCode !== undefined && process.exitCode !== null) return process.exitCode;
	const signal = process.signal as keyof typeof constants.signals | null | undefined;
	return signal ? 128 + constants.signals[signal] : null;
}

function isUnknownProcessError(error: unknown, id: string): boolean {
	return error instanceof Error && error.message === `Unknown process "${id}".`;
}

function discardIfPresent(processes: ProcessManager, id: string): void {
	try {
		processes.discard(id);
	} catch (error) {
		if (!isUnknownProcessError(error, id)) throw error;
	}
}

/** Runs commands for one bash call; `promoted` is set when the command was detached instead of finishing. `written` is the command the model sent; Pi may prepend `shellCommandPrefix` before `exec`. */
function operations(manager: () => ProcessManager, ctx: ExtensionContext, gate: LaunchGate, child: boolean, timing: BashTiming, calls: Set<Foreground>, call: { promoted?: Promotion }, written: string, shell: ManagerOptions["shell"]): BashOperations {
	// Mode belongs to this call, not to registration: a child may itself be print or JSON and must still detach.
	const stayAttached = !child && (ctx.mode === "print" || ctx.mode === "json");
	return {
		exec: (command, cwd, { onData, signal, timeout, env }) =>
			new Promise((resolve, reject) => {
				if (timeout !== undefined) assertTimerLimit(timeout, "timeout");
				const processes = manager();
				const directory = realpathSync.native(cwd);
				const timers: NodeJS.Timeout[] = [];
				const exits = new Map<string, ProcessInfo>();
				let id: string | undefined;
				/** The run ended or is being stopped; nothing here acts on the record any more. */
				let settled = false;
				/** The call returned and left the run to the manager; only its deadline and abort still apply. */
				let promoted = false;
				let deadline: NodeJS.Timeout | undefined;
				let urlScheduled = false;

				const cleanup = () => {
					settled = true;
					unsubscribe();
					for (const timer of timers) clearTimeout(timer);
					clearTimeout(deadline);
					signal?.removeEventListener("abort", onAbort);
					calls.delete(foreground);
				};
				const finished = (process: ProcessInfo) => {
					if (settled) return;
					cleanup();
					if (promoted) return;
					try {
						discardIfPresent(processes, process.id);
					} catch (error) {
						reject(error);
						return;
					}
					resolve({ exitCode: exitCode(process) });
				};
				// The original run's exit settles this before a restart can replace it, so a replacement is never the target.
				const stopWith = async (error: Error) => {
					if (settled || id === undefined) return;
					cleanup();
					const target = id;
					let failure: unknown;
					try {
						const result = await processes.stop(target, STOP_GRACE_MS, promoted);
						if (result.outcome === "stuck") failure = new Error(`${error.message}; process group ${result.process.pid} survived SIGKILL`);
						else if (!promoted) discardIfPresent(processes, target);
					} catch (stopError) {
						if (!isUnknownProcessError(stopError, target)) failure = stopError;
					}
					if (!promoted) reject(failure ?? error);
					// The call has returned. The exit event reports a stop that worked; a failed one has no other way out.
					else if (failure) process.emitWarning(`Stopping background process ${target} failed: ${failure}`);
				};
				const foreground: Foreground = {
					startedAt: Date.now(),
					promote(reason) {
						if (stayAttached || settled || promoted || id === undefined) return;
						let process: ProcessInfo;
						try {
							process = processes.detach(id);
						} catch (error) {
							if (isUnknownProcessError(error, id)) return;
							cleanup();
							reject(error);
							return;
						}
						if (settled) return;
						promoted = true;
						for (const timer of timers) clearTimeout(timer);
						calls.delete(foreground);
						call.promoted = { process, reason };
						resolve({ exitCode: 0 });
					},
				};
				const onAbort = () => void stopWith(new Error("aborted"));
				// Output can arrive before start() resolves with the id, so this runs on output and once the id is known.
				const checkUrl = () => {
					if (stayAttached || urlScheduled || settled || id === undefined) return;
					let process: ProcessInfo;
					try {
						process = processes.get(id);
					} catch (error) {
						if (isUnknownProcessError(error, id)) return;
						throw error;
					}
					const url = process.urls[0];
					if (!url) return;
					urlScheduled = true;
					timers.push(setTimeout(() => foreground.promote(`it printed ${url} and kept running`), timing.urlSettleMs));
				};
				const unsubscribe = processes.subscribe((event) => {
					if (event.type !== "exit") return;
					if (event.process.id === id) finished(event.process);
					else if (id === undefined) exits.set(event.process.id, event.process);
				});

				processes
					.start({
						command,
						shell,
						nameFrom: written,
						cwd: directory,
						env: Object.fromEntries(Object.entries(env ?? {}).filter((entry): entry is [string, string] => entry[1] !== undefined)),
						owner: ctx.sessionManager.getSessionId(),
						ready: false,
						reuse: false,
						attached: true,
						onOutput(chunk) {
							onData(chunk);
							checkUrl();
						},
					}, gate)
					.then(({ process }) => {
						id = process.id;
						const early = exits.get(process.id);
						if (early) return finished(early);
						if (!stayAttached) calls.add(foreground);
						if (signal?.aborted) return onAbort();
						signal?.addEventListener("abort", onAbort, { once: true });
						checkUrl();
						if (timeout !== undefined && timeout > 0) {
							deadline = setTimeout(() => void stopWith(new Error(`timeout:${timeout}`)), timeout * 1000);
						} else if (!stayAttached && !child && !/^\s*sleep\b/.test(written)) {
							timers.push(setTimeout(() => foreground.promote(`it was still running after ${Math.round(timing.promoteAfterMs / 1000)}s`), timing.promoteAfterMs));
						}
					})
					.catch((error) => {
						cleanup();
						reject(error);
					});
			}),
	};
}

function backgroundNotice({ process, reason }: Promotion): string {
	const urls = process.urls.length > 0 ? ` URLs: ${process.urls.join(" ")}.` : "";
	return `Command still running; moved to the background as process ${process.name} (${process.id}) because ${reason}.${urls} You will be notified when it exits. Use process_logs to read its output and process_stop to end it.`;
}

export function registerBash(pi: ExtensionAPI, manager: () => ProcessManager, gateFor: GateFor, isChild: () => boolean, timing: BashTiming = DEFAULT_TIMING): void {
	const calls = new Set<Foreground>();
	const base = createBashToolDefinition(process.cwd());

	pi.registerTool({
		...base,
		description: `${base.description} A command that keeps running (the user sends a message, it prints a local URL and stays up, or, in a top-level TUI or RPC session, it passes ${Math.round(timing.promoteAfterMs / 1000)}s without a timeout) moves to the background as a managed process; the result says so and you are notified when it exits. An explicit timeout still kills the command. In a child session (a subagent), elapsed time never moves a command: set \`timeout\` for one that could hang. In a top-level print or JSON session, nothing moves a command: it stays attached until it exits, its timeout, or an abort.`,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const call: { promoted?: Promotion } = {};
			const { shellCommandPrefix, shellPath } = pi.getSettings();
			const shell = getShellConfig(shellPath);
			if (shell.commandTransport === "stdin") throw new Error(`processes: shell ${shell.shell} takes commands on stdin, which process_start does not support.`);
			const definition = createBashToolDefinition(ctx.cwd, {
				operations: operations(manager, ctx, gateFor(ctx, signal), isChild(), timing, calls, call, params.command, shell),
				commandPrefix: shellCommandPrefix,
			});
			const result = await definition.execute(toolCallId, params, signal, onUpdate, ctx);
			if (!call.promoted) return result;
			const first = result.content[0];
			const output = first?.type === "text" && first.text !== "(no output)" ? first.text : "";
			const { exit_code: _exitCode, ...structured } = (result.structuredContent ?? {}) as Record<string, unknown>;
			return {
				...result,
				content: [{ type: "text", text: `${output ? `${output}\n\n` : ""}${backgroundNotice(call.promoted)}` }],
				structuredContent: { ...structured, process_id: call.promoted.process.id, process_name: call.promoted.process.name, background_reason: call.promoted.reason },
				isError: false,
			};
		},
	});

	pi.on("input", (event) => {
		// Only what the user typed or sent over RPC; extension-sent input is not the user changing course.
		if (event.streamingBehavior === undefined || event.source === "extension") return { action: "continue" as const };
		const now = Date.now();
		for (const call of calls) {
			const wait = call.startedAt + timing.inputMinRunMs - now;
			if (wait <= 0) call.promote("the user sent a new message");
			else setTimeout(() => call.promote("the user sent a new message"), wait).unref();
		}
		return { action: "continue" as const };
	});
}
