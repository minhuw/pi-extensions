// Wiring, with the manager factory passed in so tests can drive it with a fake. One manager serves the whole Node
// process (see state.ts); each extension instance subscribes for its session between session_start and shutdown. While
// a session is between bindings, any subscription records what it misses, and the last one to close stays for that.
import { join } from "node:path";
import { getAgentDir, getShellConfig, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { announceChange, serveFooter } from "./footer.ts";
import { registerBash } from "./bash.ts";
import { registerBashGuard } from "./guard.ts";
import { createNotifier, holdUndelivered, MESSAGE_TYPE, type Notifier } from "./notify.ts";
import { registerRenderers } from "./render.ts";
import { registerSandbox } from "./sandbox/adapter.ts";
import { foregroundFactory } from "./sandbox/foreground.ts";
import { publishForeground, requireManager, sharedState } from "./state.ts";
import { registerTools } from "./tools.ts";
import type { ManagerOptions, ProcessManager } from "./types.ts";
import { registerPsCommand } from "./ui.ts";

export type CreateManager = (options: ManagerOptions) => ProcessManager;

function startManager(create: CreateManager, shellPath?: string): ProcessManager {
	const state = sharedState();
	const shell = getShellConfig(shellPath);
	if (shell.commandTransport === "stdin") throw new Error(`processes: shell ${shell.shell} takes commands on stdin, which process_start does not support.`);
	const manager = create({ stateDir: join(getAgentDir(), "processes"), shell: { shell: shell.shell, args: shell.args } });
	state.manager = manager;
	if (!state.exitHookInstalled) {
		state.exitHookInstalled = true;
		// The last resort on any exit, a crash included: no process group outlives Pi.
		process.on("exit", () => sharedState().manager?.killAllSync());
	}
	return manager;
}

export function registerProcesses(pi: ExtensionAPI, create: CreateManager): void {
	const instance = Symbol("processes instance");
	/** Ends this instance's binding; `keep` unless its session quit, since it may then bind again. */
	let close: ((keep: boolean) => void) | undefined;
	let notifier: Notifier | undefined;
	pi.on("turn_end", event => notifier?.turnEnd(event.message.role === "assistant" ? event.message.stopReason : undefined));
	pi.on("agent_settled", () => notifier?.settled());
	// Pi queues a steered message behind others and drops what Esc clears, so a batch counts as delivered only here.
	pi.on("message_end", event => {
		const { message } = event;
		if (message.role === "custom" && message.customType === MESSAGE_TYPE) notifier?.delivered(message.details);
	});

	const gateFor = registerSandbox(pi, requireManager);
	registerTools(pi, requireManager, gateFor);
	registerPsCommand(pi, requireManager, gateFor);
	// Every session but the root is a child (see SharedState.root).
	registerBash(pi, requireManager, gateFor, () => sharedState().root !== instance);
	registerBashGuard(pi);
	registerRenderers(pi);

	pi.on("session_start", (event, ctx) => {
		const state = sharedState();
		if (!state.manager) {
			// shellPath is read once, when this process's manager is created.
			startManager(create, pi.getSettings().shellPath);
			state.root = instance;
			state.handoff = false;
		} else if (state.handoff && event.reason !== "startup") {
			state.root = instance;
			state.handoff = false;
		}
		close?.(true);
		const sessionId = ctx.sessionManager.getSessionId();
		const current = createNotifier(pi, ctx, sessionId);
		notifier = current;
		let bound = true;
		const unsubscribe = state.manager!.subscribe((processEvent) => {
			holdUndelivered(processEvent);
			if (!bound) return;
			if (processEvent.type === "changed") announceChange(pi.events);
			else current.handle(processEvent);
		});
		state.recorder?.();
		const unpublish = publishForeground(foregroundFactory);
		const stopFooter = serveFooter(pi.events, () => sharedState().manager);
		announceChange(pi.events);
		close = (keep) => {
			bound = false;
			unpublish();
			stopFooter();
			current.dispose(keep);
			if (notifier === current) notifier = undefined;
			// One recorder serves every session in the gap; without one, nothing stays subscribed.
			state.recorder?.();
			state.recorder = unsubscribe;
			if (state.undelivered.size === 0) unsubscribe();
		};
	});

	pi.on("session_shutdown", async (event, ctx) => {
		close?.(event.reason !== "quit");
		close = undefined;
		const state = sharedState();
		if (state.root !== instance) {
			// A session that ends for good no longer collects the waits it registered, or what it missed.
			if (event.reason === "quit" && state.manager) {
				const sessionId = ctx.sessionManager.getSessionId();
				state.undelivered.delete(sessionId);
				for (const [waitId, owner] of state.waits) {
					if (owner !== sessionId) continue;
					state.waits.delete(waitId);
					state.manager.cancelWait(waitId);
				}
			}
			return;
		}
		if (event.reason !== "quit") {
			state.handoff = true;
			return;
		}
		const manager = state.manager!;
		state.manager = undefined;
		state.root = undefined;
		state.waits.clear();
		state.undelivered.clear();
		await manager.shutdown();
	});
}
