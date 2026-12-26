// Turns manager events into messages for the session that owns the process. Events within COALESCE_MS go out as one
// `process-event` message, steered into a running turn or starting one when idle. Other sessions' processes only
// show in the UI, as a transcript entry the model never sees; they never start a turn here. What a session misses
// between two bindings waits in the shared state's `undelivered` for its next notifier.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { duration, exitDescription, quoteTail } from "./format.ts";
import { sharedState } from "./state.ts";
import type { ProcessEvent, ProcessInfo } from "./types.ts";

export const MESSAGE_TYPE = "process-event";
/** The transcript entry for one event of another session's process; its data is an EventSummary. */
export const OTHER_SESSION_ENTRY = "process-event-other-session";
export const COALESCE_MS = 250;
/**
 * Emitted on the session's own `pi.events` with the message's details when no event of a batch starts or steers a turn:
 * Pi shows such a message to session listeners only, never to extensions.
 */
export const QUIET_EVENTS = "processes:quiet-events";

export interface EventSummary {
	type: ProcessEvent["type"];
	process: string;
	id: string;
	/** ProcessInfo.startedAt of the run this event belongs to; a restart keeps the id. */
	startedAt: number;
	text: string;
	/** How the transcript marks the event; unset for a requested stop, which is neither. */
	failed?: boolean;
}

export interface ProcessEventDetails {
	events: EventSummary[];
}

const label = (process: ProcessInfo) => `[process ${process.name}]`;

function ended(process: ProcessInfo): string {
	const after = process.endedAt !== undefined ? ` after ${duration(process.endedAt - process.startedAt)}` : "";
	const how = exitDescription(process);
	return `exited${how ? ` with ${how}` : ""}${after}`;
}

function withTail(head: string, lines: string[]): string {
	const quoted = quoteTail(lines);
	return quoted ? `${head}; last lines:\n${quoted}` : head;
}

/** The message line(s) for one event, or undefined for events that are not reported. */
export function describeEvent(event: ProcessEvent, now = Date.now()): string | undefined {
	const p = event.process;
	switch (event.type) {
		case "ready": {
			const urls = p.urls.length > 0 ? ` ${p.urls.join(" ")}` : "";
			return `${label(p)} ready (${event.via})${urls} after ${duration((p.readyAt ?? now) - p.startedAt)}`;
		}
		case "ready_timeout":
			return withTail(`${label(p)} not ready after ${duration(now - p.startedAt)}; still ${p.status}`, event.tail);
		case "error_output": {
			const suppressed = event.suppressed > 0 ? ` (${event.suppressed} more suppressed)` : "";
			return `${label(p)} error output${suppressed}:\n${quoteTail(event.lines)}`;
		}
		case "exit":
			return withTail(`${label(p)} ${ended(p)}`, event.tail);
		case "wait_done": {
			const head = `${label(p)} wait ${event.waitId} (${event.until})`;
			if (event.outcome === "timeout") return withTail(`${head} timed out; still ${p.status}`, event.tail);
			if (event.outcome === "exited") return withTail(`${head} unmet: ${ended(p)}`, event.tail);
			if (event.until === "match") return `${head} matched: ${event.line ?? ""}`;
			if (event.until === "exit") return withTail(`${head} done: ${ended(p)}`, event.tail);
			return `${head} done: ready${p.urls.length > 0 ? ` ${p.urls.join(" ")}` : ""}`;
		}
		case "changed":
			return undefined;
	}
}

function failed(event: ProcessEvent): boolean | undefined {
	const p = event.process;
	const exit = p.status === "stopped" ? undefined : p.exitCode !== 0;
	switch (event.type) {
		case "ready":
			return false;
		case "ready_timeout":
		case "error_output":
			return true;
		case "exit":
			return exit;
		case "wait_done":
			if (event.outcome !== "satisfied") return true;
			return event.until === "exit" ? exit : false;
		case "changed":
			return undefined;
	}
}

function summarize(event: ProcessEvent, text: string): EventSummary {
	const { name, id, startedAt } = event.process;
	const outcome = failed(event);
	return { type: event.type, process: name, id, startedAt, text, ...(outcome === undefined ? {} : { failed: outcome }) };
}

interface Pending {
	event: ProcessEvent;
	summary: EventSummary;
	trigger: boolean;
	/** For "ready": the key process_start/process_restart record when their result already showed it. */
	readyKey?: string;
}

export const readyKey = (process: ProcessInfo) => `${process.id}:${process.readyAt}`;

export interface Notifier {
	handle(event: ProcessEvent): void;
	turnEnd(stopReason: string | undefined): void;
	settled(): void;
	/** Pi put one of our sent messages into the conversation; one it dropped from its queue never arrives. */
	delivered(details: unknown): void;
	/** Drops anything pending; with `keep`, what would have triggered a turn waits for the session's next notifier. */
	dispose(keep?: boolean): void;
}

/** Keeps an event for its session if that one is between bindings. Every subscription calls this, hence the dedupe. */
export function holdUndelivered(event: ProcessEvent): void {
	const { undelivered, waits } = sharedState();
	const owner = event.type === "wait_done" ? waits.get(event.waitId) : event.process.owner;
	const held = owner === undefined ? undefined : undelivered.get(owner);
	if (!held || held.includes(event)) return;
	if (event.type === "wait_done") waits.delete(event.waitId);
	// Error output would pile up without limit while another session is open.
	else if (event.type === "changed" || event.type === "error_output" || event.process.attached || (event.type === "exit" && event.requested && !event.report)) return;
	held.push(event);
}

/** Routes events for the session `sessionId` running in `ctx`. */
export function createNotifier(pi: Pick<ExtensionAPI, "sendMessage" | "appendEntry" | "events">, ctx: Pick<ExtensionContext, "hasUI" | "mode" | "ui" | "isIdle" | "signal">, sessionId: string): Notifier {
	let pending: Pending[] = [];
	/**
	 * Batches sent with `triggerTurn`, until Pi reports them in the conversation: it queues them behind other steering
	 * messages, and Esc clears its queue without a trace. A batch that triggers no turn is never queued, so it is not
	 * kept here.
	 */
	let sent: { batch: Pending[]; details: ProcessEventDetails }[] = [];
	let timer: ReturnType<typeof setTimeout> | undefined;

	const flush = () => {
		clearTimeout(timer);
		timer = undefined;
		const { reportedReady } = sharedState();
		const batch = pending.filter((item) => !(item.readyKey && reportedReady.delete(item.readyKey)));
		pending = [];
		if (batch.length === 0) return;
		const details: ProcessEventDetails = { events: batch.map((item) => item.summary) };
		const triggerTurn = batch.some((item) => item.trigger);
		if (triggerTurn) sent.push({ batch, details });
		pi.sendMessage<ProcessEventDetails>(
			{ customType: MESSAGE_TYPE, content: batch.map((item) => item.summary.text).join("\n\n"), display: true, details },
			{ deliverAs: "steer", triggerTurn },
		);
		// After the message, so that a turn a listener starts already has it in context.
		if (!triggerTurn) pi.events.emit(QUIET_EVENTS, details);
	};
	const retry = () => {
		timer = undefined;
		// Quiet messages do not enter Pi's steering queue. Goal needs their events while a run is active.
		if (ctx.isIdle() || (ctx.signal && !ctx.signal.aborted && pending.every(item => !item.trigger))) flush();
		else arm();
	};
	const arm = () => {
		if (!pending.length || timer) return;
		timer = setTimeout(retry, COALESCE_MS);
		timer.unref();
	};
	const queue = (event: ProcessEvent, text: string, trigger: boolean) => {
		pending.push({ event, summary: summarize(event, text), trigger, ...(event.type === "ready" ? { readyKey: readyKey(event.process) } : {}) });
		arm();
	};
	const { undelivered } = sharedState();
	for (const event of undelivered.get(sessionId) ?? []) queue(event, describeEvent(event)!, true);
	undelivered.delete(sessionId);

	return {
		turnEnd(stopReason) {
			// Esc during a tool aborts the run after a turn that ended normally; the run then stops without an answer.
			if (stopReason !== "aborted" && stopReason !== "error" && !ctx.signal?.aborted) flush();
		},
		settled() {
			// What Pi dropped from its queue goes first, ahead of what arrived since.
			pending.unshift(...sent.flatMap((entry) => entry.batch));
			sent = [];
			if (ctx.isIdle()) flush();
			else arm();
		},
		delivered(details) {
			const index = sent.findIndex((entry) => entry.details === details);
			if (index !== -1) sent.splice(index, 1);
		},
		handle(event) {
			if (event.type === "changed") return;
			const { userStops, requested, waits } = sharedState();
			if (event.type === "wait_done") {
				if (waits.get(event.waitId) !== sessionId) return;
				waits.delete(event.waitId);
				queue(event, describeEvent(event)!, true);
				return;
			}
			// An attached run belongs to the bash call waiting for it, which reports it in its own result.
			if (event.process.attached) return;
			const text = describeEvent(event)!;
			if (event.process.owner !== sessionId) {
				if (event.type === "error_output" || (event.type === "exit" && event.requested)) return;
				const summary = summarize(event, text);
				// Only the TUI renders entries, which fold; a notification does not.
				if (ctx.mode === "tui") pi.appendEntry<EventSummary>(OTHER_SESSION_ENTRY, summary);
				else if (ctx.hasUI) ctx.ui.notify(text, summary.failed ? "warning" : "info");
				return;
			}
			if (event.type === "exit" && event.requested && !event.report) {
				// The agent's own stops and restarts already returned their result; a stop the user chose in /ps is news,
				// but not worth a turn. Stops nobody here asked for (another session, shutdown) are not reported.
				if ((userStops.get(event.process.id) ?? 0) > 0 || requested?.get(event.process.id)?.by === "user") {
					queue(event, `${label(event.process)} stopped by the user${event.process.signal ? ` (${exitDescription(event.process)})` : ""}`, false);
				}
				return;
			}
			queue(event, text, true);
		},
		dispose(keep = false) {
			clearTimeout(timer);
			timer = undefined;
			if (keep) {
				const kept = [...sent.flatMap((entry) => entry.batch), ...pending].filter((item) => item.trigger);
				sharedState().undelivered.set(sessionId, kept.map((item) => item.event));
			}
			pending = [];
			sent = [];
		},
	};
}
