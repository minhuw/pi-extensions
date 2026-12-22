import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	SANDBOX_ENTRY, SANDBOX_EVENT, type LaunchGate, type SandboxAuthority, type SandboxExecutor,
	type SandboxPolicy, type SandboxRequest,
} from "../../../sandbox-contract.ts";
import { sharedState } from "../state.ts";
import { isLiveStatus, type ProcessManager } from "../types.ts";
import * as backend from "./backend.ts";

type Session = Pick<ExtensionContext["sessionManager"], "getSessionId" | "getEntries">;
export type GateFor = (ctx: { sessionManager: Session }, signal?: AbortSignal) => LaunchGate;
export const OFF_KEY = "off";

function protectedHistory(session: Session): boolean {
	const entry = session.getEntries().findLast((entry) => entry.type === "custom" && entry.customType === SANDBOX_ENTRY);
	// An unreadable switch is not evidence that protection was turned off.
	return entry?.type === "custom" && (entry.data as { enabled?: unknown } | undefined)?.enabled !== false;
}

function policyKey(policy: SandboxPolicy): string {
	const rules = [policy.writableDirectories, policy.writableFiles, policy.readOnly, policy.fixed];
	return JSON.stringify(["on", ...rules.map((paths) => [...new Set(paths)].sort())]);
}

/** Only the global file reaches headless and child sessions, which have no /sandbox command. */
function unavailable(error: unknown): Error {
	const cause = error instanceof Error ? error.message : String(error);
	return new Error(`${cause}\nCommands stay blocked while the sandbox is on. To run them without write protection, use /sandbox off for this session, or put {"enabled": false} in ${join(getAgentDir(), "sandbox.json")} for new sessions on this machine, including headless and child sessions.`, { cause: error });
}

function checkManager(manager: ProcessManager): void {
	if (manager.sandboxVersion !== 1) throw new Error("This process manager cannot enforce the sandbox. Restart Pi to update it.");
}

/** The bus is shared. Bind only to this activation's actual session object, never its id or the shell environment. */
export function bindSandbox(events: ExtensionAPI["events"], session: Session, manager?: () => ProcessManager) {
	let live = true;
	let probing: Promise<void> | undefined;
	const state = sharedState();
	const paired = (state.sandboxSessions ??= new WeakSet<object>());
	const sessionId = session.getSessionId();
	function checkLive() {
		if (!live || session.getSessionId() !== sessionId) throw new Error("The sandbox session is no longer active.");
	}
	const executor: SandboxExecutor = {
		async probe() {
			checkLive();
			if (manager) checkManager(manager());
			await (probing ??= backend.probe().catch((error) => {
				probing = undefined;
				throw unavailable(error);
			}));
			checkLive();
			if (manager) checkManager(manager());
		},
		running() {
			checkLive();
			return manager ? manager().list().filter((p) => isLiveStatus(p.status)).map((p) => `${p.name} (${p.id}, owner ${p.owner})`) : [];
		},
	};

	function lookup(): SandboxAuthority[] {
		const replies: SandboxAuthority[] = [];
		events.emit(SANDBOX_EVENT, {
			target: "workspace", session,
			reply(authority) {
				paired.add(session);
				replies.push(authority);
			},
		} satisfies SandboxRequest);
		return replies;
	}
	// Learn of an installed Workspace even if it disappears before the first command. Its
	// session_start may also run after ours, so a missing response here is inconclusive.
	const initial = lookup();
	let bound = initial.length === 1 ? initial[0] : undefined;
	const unsubscribe = events.on(SANDBOX_EVENT, (data) => {
		const request = data as SandboxRequest;
		if (live && request?.target === "processes" && request.session === session) {
			paired.add(session);
			request.reply(executor);
		}
	});

	function checkExecutor() {
		const replies: SandboxExecutor[] = [];
		events.emit(SANDBOX_EVENT, { target: "processes", session, reply: (value) => replies.push(value) } satisfies SandboxRequest);
		if (replies.length !== 1 || replies[0] !== executor) throw new Error("Missing or ambiguous Processes sandbox executor.");
	}

	function workspace() {
		checkLive();
		const replies = lookup();
		if (!replies.length) {
			if (paired.has(session) || protectedHistory(session)) throw new Error("Workspace sandbox authority is unavailable. Reload Workspace before running commands.");
			return undefined;
		}
		if (replies.length !== 1) throw new Error("Multiple Workspace sandbox authorities answered for this session.");
		const authority = replies[0];
		if (!authority || typeof authority.owner !== "string" || !authority.owner || typeof authority.required !== "function" || typeof authority.authorize !== "function") {
			throw new Error("Invalid Workspace sandbox authority.");
		}
		if (bound && authority !== bound) throw new Error("The Workspace sandbox authority changed during this session.");
		bound = authority;
		return authority;
	}

	const gate: GateFor = (ctx, signal) => {
		if (ctx.sessionManager !== session) throw new Error("The sandbox session does not match this command.");
		const authority = workspace();
		const owner = authority?.owner ?? sessionId;
		const required = authority ? authority.required() : false;
		if (typeof required !== "boolean") throw new Error("Unknown sandbox mode.");
		const processes = manager?.();
		if (required && processes) checkManager(processes); // An old manager would ignore the gate entirely.
		function validate() {
			if (signal?.aborted) throw new Error("aborted");
			if (workspace() !== authority || (authority && (authority.owner !== owner || authority.required() !== required))) {
				throw new Error("Sandbox mode or owner changed before launch. Retry the command.");
			}
			if (manager?.() !== processes) throw new Error("The process manager changed before launch.");
			if (required && processes) checkManager(processes);
		}
		return {
			owner,
			async prepare(operation, shell) {
				validate();
				if (!required || !authority) {
					return {
						key: OFF_KEY,
						launch: shell,
						async commit(spawn) {
							validate();
							return spawn();
						},
					};
				}
				await executor.probe();
				validate();
				const permit = await authority.authorize(operation);
				if (typeof permit?.commit !== "function") throw new Error("Invalid Workspace sandbox launch permit.");
				const launch = backend.prepare(permit.policy, shell);
				const key = policyKey(permit.policy);
				checkExecutor();
				validate(); // Reuse and restart preflight both end here, before any old group is stopped.
				return {
					key, launch,
					async commit(spawn) {
						validate();
						return permit.commit((hold) => {
							checkExecutor();
							validate(); // The registry lock may have queued us across a shutdown or switch.
							launch.revalidate?.();
							return spawn(hold);
						});
					},
				};
			},
		};
	};
	return {
		gate,
		close() {
			live = false;
			unsubscribe();
		},
	};
}

export function registerSandbox(pi: ExtensionAPI, manager?: () => ProcessManager): GateFor {
	let binding: ReturnType<typeof bindSandbox> | undefined;
	pi.on("session_start", (_event, ctx) => {
		binding?.close();
		binding = bindSandbox(pi.events, ctx.sessionManager, manager);
	});
	pi.on("session_shutdown", () => {
		binding?.close();
		binding = undefined;
	});
	return (ctx, signal) => {
		if (!binding) throw new Error("No active sandbox session.");
		return binding.gate(ctx, signal);
	};
}
