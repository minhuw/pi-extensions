import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { foremanProgress, type ForemanDisplay } from "../session-modes.ts";

const SESSION_MODES = Symbol.for("pi-extensions.session-modes");
interface Pool {
	arena?: true;
	workers: readonly { provider: string; modelId: string }[];
}
interface SessionModes {
	modes: Map<string, Set<string>>;
	foreman?: Map<string, Pool>;
	listeners?: Set<(sessionId: string) => void>;
}
interface WorkerTelemetry {
	parentSessionId: string;
	agentId: string;
	startedAt: number;
	type: string;
	phase: string;
	status: string;
	model?: string;
	owner?: string;
	parentAgentId?: string;
}
type WorkerRun = { startedAt: number; slot: number };

function validId(value: unknown): boolean {
	return typeof value === "string" && value.length > 0 && !/[\s\p{Cc}\p{Cf}]/u.test(value);
}

// Keep the route and the model's distinguishing suffix. Never use a shortened name for matching.
function shortModel(model: string): string {
	const width = visibleWidth(model);
	return width <= 28 ? model : `${sliceByColumn(model, 0, 12, true)}…${sliceByColumn(model, width - 15, 15, true)}`;
}

function choices(models: string[], active: Map<string, WorkerRun>, latest?: WorkerRun): string[] {
	if (!models.length) return [];
	const slots = new Set<number>();
	for (const run of active.values()) slots.add(run.slot);
	if (!active.size) slots.add(latest?.slot ?? 1);
	slots.delete(0); // A worker with no unambiguous match must never look like the default.
	if (!slots.size) return [];
	const shown = [...slots].sort((a, b) => a - b).slice(0, 2);
	const prefix = active.size ? "" : latest ? "last " : "default ";
	const more = slots.size > shown.length ? ` +${slots.size - shown.length}` : "";
	const named = prefix + shown.map(slot => `#${slot} ${models[slot - 1]}`).join(", ") + more;
	const compact = prefix + shown.map(slot => `#${slot}`).join(", ") + more;
	return models.length > 1 ? [`${named} (${models.length} slots)`, named, compact] : [named, compact];
}

/** Track only runs started in this session's current Foreman pool. */
export function createForemanPicker(sessionId: string, repaint: () => void) {
	let listeners: SessionModes["listeners"];
	let pool: Pool | undefined;
	const models: string[] = [];
	const slots = new Map<string, number>();
	const active = new Map<string, WorkerRun>();
	let latest: WorkerRun | undefined;
	let labels: string[] = [];

	function onModeChange(id: string) {
		if (id === sessionId && syncPool()) repaint();
	}

	function syncPool(): boolean {
		// Delegation may load after the footer. Subscribe only to an existing registry.
		const registry = (globalThis as { [SESSION_MODES]?: SessionModes })[SESSION_MODES];
		const hooks = registry?.listeners instanceof Set ? registry.listeners : undefined;
		if (listeners !== hooks) {
			listeners?.delete(onModeChange);
			listeners = hooks;
			listeners?.add(onModeChange);
		}
		const modes = registry?.modes instanceof Map ? registry.modes.get(sessionId) : undefined;
		const next = modes instanceof Set && modes.has("foreman") && registry?.foreman instanceof Map
			? registry.foreman.get(sessionId) : undefined;
		if (pool === next) return false;
		pool = next;
		active.clear();
		latest = undefined;
		models.length = 0;
		slots.clear();
		const workers = pool?.workers;
		for (const worker of Array.isArray(workers) ? workers : []) {
			if (!validId(worker?.provider) || !validId(worker?.modelId)) {
				models.length = 0;
				slots.clear();
				break;
			}
			// Both fields can contain slashes. An ambiguous wire name proves no slot.
			const key = `${worker.provider}/${worker.modelId}`;
			models.push(shortModel(key));
			slots.set(key, slots.has(key) ? 0 : models.length);
		}
		labels = choices(models, active);
		return true;
	}

	function onTelemetry(data: unknown) {
		const event = data as WorkerTelemetry | undefined;
		if (event?.parentSessionId !== sessionId || event.type !== "worker" || event.owner || event.parentAgentId) return;
		const { phase, status, agentId, startedAt, model } = event;
		if (!agentId || typeof agentId !== "string" || !Number.isFinite(startedAt)) return;
		syncPool();
		if (!models.length) return;
		const run = active.get(agentId);
		const slot = model ? slots.get(model) ?? 0 : 0;
		if (phase === "started" && status === "running") {
			if (run && startedAt <= run.startedAt) return;
			const next = { startedAt, slot };
			active.set(agentId, next);
			// Completion order need not match pick order. Keep the most recently started run.
			if (!latest || startedAt >= latest.startedAt) latest = next;
		} else {
			if (!run || run.startedAt !== startedAt || (phase !== "updated" && phase !== "completed")) return;
			if (phase === "completed" || status !== "running") active.delete(agentId);
			else if (!model || slot === run.slot) return;
			if (model) run.slot = slot;
		}
		const next = choices(models, active, latest);
		if (next[0] === labels[0]) return;
		labels = next;
		repaint();
	}

	return {
		read(currentSessionId: string) {
			if (currentSessionId !== sessionId) return [];
			syncPool();
			return pool?.arena && !latest ? [] : labels;
		},
		watch(events: ExtensionAPI["events"]) {
			syncPool();
			const unsubscribe = events.on("subagents:telemetry", onTelemetry);
			return () => {
				unsubscribe();
				listeners?.delete(onModeChange);
				listeners = undefined;
			};
		},
	};
}

/** Prefer the task needing a decision when the terminal cannot fit every column. */
const priority = { ready: 0, reveal: 1, live: 2, waiting: 3 } as const;

function heading(display: ForemanDisplay, theme: Theme, width: number) {
	const { title, status, phase } = display;
	const label = (text: string) => theme.fg("accent", text);
	if (!status) return label(truncateToWidth(title, width, "…"));
	const short = phase === "ready" ? "review" : phase === "waiting" ? "queued" : status.replace(/^Verdict · /, "");
	const tag = visibleWidth(status) + 10 <= width ? status : short;
	const space = width - visibleWidth(tag) - 3;
	const prefix = space > 0 ? label(truncateToWidth(title, space, "…")) + theme.fg("dim", " · ") : "";
	return prefix + theme.fg(phase === "ready" ? "warning" : "muted", truncateToWidth(tag, width, "…"));
}

/** Each task occupies a column in the same three rows, regardless of completion order. */
export function renderForemanRows(displays: Set<ForemanDisplay>, theme: Theme, width: number): string[] {
	if (!displays.size) return [];
	const gutter = 10;
	const divider = theme.fg("dim", " │ ");
	const room = width - gutter;
	const count = Math.min(displays.size, Math.max(1, Math.floor((room + 3) / 14)));
	const column = Math.min(48, Math.floor((room + 3) / count) - 3);
	const extra = displays.size - count;
	const tasks = [...displays];
	if (extra) tasks.sort((a, b) => priority[a.phase] - priority[b.phase]);
	const cells = tasks.slice(0, count).map(task => [heading(task, theme, column), ...task.rows(theme, column)]);
	const prefixes = [theme.fg("accent", " Foreman"), theme.fg("dim", extra ? ` +${extra}` : "       ├"), theme.fg("dim", "       ╰")];
	return prefixes.map((prefix, row) => {
		const body = cells.map((cell, i) => {
			const text = cell[row]!;
			return i === count - 1 ? text : text + " ".repeat(column - visibleWidth(text));
		}).join(divider);
		return prefix + " ".repeat(gutter - visibleWidth(prefix)) + body;
	});
}

export function attachForemanProgress(manager: object, repaint: () => void) {
	const progress = foremanProgress(manager);
	progress.repaint = repaint;
	for (const display of progress.displays) display.useFooter(repaint);
	return {
		displays: progress.displays,
		dispose(reason: "session" | "footer") {
			if (progress.repaint !== repaint) return;
			progress.repaint = undefined;
			// Delegation disposes its tasks in its own shutdown handler.
			if (reason === "session") return;
			// Switching between full and compact replaces the footer synchronously.
			queueMicrotask(() => {
				if (!progress.repaint) for (const display of progress.displays) display.useFooter(undefined);
			});
		},
	};
}
