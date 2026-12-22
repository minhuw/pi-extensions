// A filtered child with built-in Bash still needs the same authorization and group lifetime.
// There is no process manager, log file, process_* tool or background promotion here.
import { realpathSync } from "node:fs";
import { constants } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { createBashToolDefinition, createLocalBashOperations, getShellConfig, type BashOperations, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { LaunchGate } from "../../../sandbox-contract.ts";
import { groupAlive, terminateGroup } from "../core/group.ts";
import { attachWatchdog, launchGroup } from "../core/launch.ts";
import { assertTimerLimit } from "../core/timeout.ts";
import { OFF_KEY, registerSandbox } from "./adapter.ts";

const GRACE_MS = 1000;

function foregroundOperations(gate: LaunchGate, shellPath?: string): BashOperations {
	return {
		async exec(command, cwd, options) {
			const { onData, signal, env } = options;
			// 0 means no timeout, as in ../bash.ts.
			const timeout = options.timeout === 0 ? undefined : options.timeout;
			if (timeout !== undefined) {
				if (!Number.isFinite(timeout) || timeout <= 0) throw new Error("Invalid timeout: expected a positive number of seconds.");
				assertTimerLimit(timeout, "timeout");
			}
			const shell = getShellConfig(shellPath);
			const operation = { kind: "bash" as const, command, cwd: realpathSync.native(cwd) };
			const prepared = await gate.prepare(operation, { file: shell.shell, args: [...shell.args, command], env: env ?? process.env });
			if (prepared.key === OFF_KEY) {
				return await prepared.commit(() => createLocalBashOperations({ shellPath }).exec(command, cwd, { ...options, timeout }));
			}
			const checkAbort = () => {
				if (signal?.aborted) throw new Error("aborted");
			};
			const run = await launchGroup(operation, prepared.launch, prepared, checkAbort, new Set(), attachWatchdog, GRACE_MS);
			const { child, pid, exited, closed, hold, stopWatchdog } = run;
			let timer: NodeJS.Timeout | undefined;
			let onAbort: (() => void) | undefined;
			try {
				child.stdout.on("data", onData);
				child.stderr.on("data", onData);
				const interrupt = new Promise<never>((_, reject) => {
					onAbort = () => reject(new Error("aborted"));
					if (signal?.aborted) onAbort();
					else signal?.addEventListener("abort", onAbort, { once: true });
					if (timeout !== undefined) timer = setTimeout(() => reject(new Error(`timeout:${timeout}`)), timeout * 1000);
				});
				const [code, killedBy] = await Promise.race([exited, interrupt]);
				return { exitCode: code ?? (killedBy ? 128 + constants.signals[killedBy] : null) };
			} finally {
				clearTimeout(timer);
				if (onAbort) signal?.removeEventListener("abort", onAbort);
				// Shell exit alone is insufficient. Reap descendants even if they redirected both pipes.
				let gone = false;
				try {
					if (groupAlive(pid)) await terminateGroup(pid, GRACE_MS);
					if (groupAlive(pid)) throw new Error(`Foreground process group ${pid} survived SIGKILL.`);
					gone = true;
					stopWatchdog();
					await Promise.race([closed, delay(2000, undefined, { ref: false })]);
				} finally {
					child.stdout.destroy();
					child.stderr.destroy();
					await hold?.finish(gone ? "gone" : "unknown");
				}
			}
		},
	};
}

/** Register at factory time so the child's own tool allowlist/exclusions gate this override too. */
export function foregroundFactory(pi: ExtensionAPI): void {
	const gateFor = registerSandbox(pi);
	let lifetime = new AbortController();
	pi.on("session_start", () => {
		lifetime.abort();
		lifetime = new AbortController();
	});
	pi.on("session_shutdown", () => lifetime.abort());
	pi.registerTool({
		...createBashToolDefinition(process.cwd()),
		async execute(id, params, signal, onUpdate, ctx) {
			const active = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
			const { shellCommandPrefix, shellPath } = pi.getSettings();
			const operations = foregroundOperations(gateFor(ctx, active), shellPath);
			const tool = createBashToolDefinition(ctx.cwd, { operations, commandPrefix: shellCommandPrefix });
			return tool.execute(id, params, active, onUpdate, ctx);
		},
	});
}
