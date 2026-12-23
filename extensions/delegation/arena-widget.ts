import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const ACTIVITIES = ["queued", "working", "reading", "editing", "running", "done", "failed"] as const;
export type ArenaProgress = {
	activity: typeof ACTIVITIES[number];
	tokens?: number;
	durationMs?: number;
};

type Side = "A" | "B";
type Row = ArenaProgress & { startedAt?: number };
type Phase = "live" | "waiting" | "ready" | "reveal";
type Task = {
	key: string | symbol;
	title: string;
	phase: Phase;
	rows: Record<Side, Row>;
	result?: { identities: Record<Side, string>; verdict: string };
	revealTimer?: ReturnType<typeof setTimeout>;
	onDispose?: () => void;
};

const KEY = "foreman-arena";
const TICK_MS = 250;
const REVEAL_MS = 4_000;
const MAX_ROWS = 5;
const ACTIVITY_WIDTH = 7;
const TIME_WIDTH = 7;
const TOKENS_WIDTH = 5;
const DIVIDER = " │ ";
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const PHASE_LABELS = {
	ready: ["awaiting verdict", "to vote"],
	waiting: ["queued for review", "queued"],
	live: ["in progress", "live"],
	reveal: ["voted", "voted"],
} as const;
const priority: Record<Phase, number> = { ready: 0, reveal: 1, waiting: 2, live: 3 };
const isSettled = (activity: ArenaProgress["activity"]): boolean => activity === "done" || activity === "failed";
const clean = (text: string) => replaceControlCharacters(stripTerminalSequences(text))
	.replace(/\p{Bidi_Control}/gu, "").replace(/\s+/gu, " ").trim();

const two = (value: number): string => String(value).padStart(2, "0");
const elapsed = (ms: number): string => {
	const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
	const hours = Math.floor(total / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	return hours > 0 ? `${hours}:${two(minutes)}:${two(total % 60)}` : `${minutes}:${two(total % 60)}`;
};
const tokens = (count: number | undefined): string =>
	count === undefined || !Number.isFinite(count) || count < 0 ? "–"
		: count >= 1_000_000 ? `${(count / 1_000_000).toFixed(1)}M`
		: count >= 1_000 ? `${(count / 1_000).toFixed(count < 10_000 ? 1 : 0)}k`
		: String(Math.round(count));

function rowElapsed(row: Row, now: number) {
	return row.startedAt === undefined ? row.durationMs ?? 0 : now - row.startedAt;
}

function freeze(row: Row, now: number) {
	row.durationMs = rowElapsed(row, now);
	row.startedAt = undefined;
}

function renderSide(task: Task, side: Side, theme: Theme, width: number, metrics: boolean, now: number, frame: number) {
	const row = task.rows[side];
	const running = row.startedAt !== undefined;
	const tone = row.activity === "failed" ? "error" : row.activity === "done" ? "success" : running ? "accent" : "muted";
	const mark = row.activity === "failed" ? "✗" : row.activity === "done" ? "✓" : running ? SPINNER[frame] : "·";
	const head = theme.fg("accent", `${side} `) + theme.fg(tone, `${mark} `);
	if (task.result) return head + theme.fg("text", truncateToWidth(task.result.identities[side], width - visibleWidth(head), "…"));
	if (!metrics) return head + theme.fg(tone, row.activity);
	const time = truncateToWidth(elapsed(rowElapsed(row, now)), TIME_WIDTH, "…").padStart(TIME_WIDTH);
	const usage = truncateToWidth(tokens(row.tokens), TOKENS_WIDTH, "…").padStart(TOKENS_WIDTH);
	return head + theme.fg(tone, row.activity.padEnd(ACTIVITY_WIDTH)) + theme.fg("muted", ` ${time} ${usage} tok`);
}

function status(task: Task): string {
	if (task.phase === "ready" || task.phase === "waiting") return PHASE_LABELS[task.phase][0];
	return task.result?.verdict ?? "";
}

function renderSummary(tasks: Task[], extra: number, theme: Theme, width: number) {
	const counts: Record<Phase, number> = { ready: 0, waiting: 0, live: 0, reveal: 0 };
	for (const task of tasks) counts[task.phase]++;
	const phases = (["ready", "waiting", "live", "reveal"] as const).filter(phase => counts[phase]);
	const describe = (label: 0 | 1) => [
		...phases.map(phase => `${counts[phase]} ${PHASE_LABELS[phase][label]}`),
		...(extra ? [`+${extra} more`] : []),
	].join(" · ");
	const full = (tasks.length === 1 ? tasks[0].result?.verdict : undefined) || describe(0);
	const label = theme.fg("accent", "Foreman");
	const detail = visibleWidth(`${label} · ${full}`) <= width ? full : describe(1);
	return truncateToWidth(`${label} · ${theme.fg("text", detail)}`, width, "…");
}

function renderTasks(tasks: Task[], theme: Theme, width: number, frame: number): string[] {
	if (!tasks.length || !Number.isFinite(width) || width < 1) return [];
	width = Math.floor(width);
	if (width < 72) return [renderSummary(tasks, 0, theme, width)];

	const extra = Math.max(0, tasks.length - MAX_ROWS);
	// Reserve room for review when overflowing, while keeping the chosen rows in arrival order.
	const selected = extra ? new Set(tasks.toSorted((a, b) => priority[a.phase] - priority[b.phase]).slice(0, MAX_ROWS)) : undefined;
	const shown = selected ? tasks.filter(task => selected.has(task)) : tasks;
	const single = tasks.length === 1;
	const prefix = single ? theme.fg("accent", "Foreman") + " · " : "  ";
	const metrics = width >= 112;
	const minSideWidth = 4 + ACTIVITY_WIDTH + (metrics ? 1 + TIME_WIDTH + 1 + TOKENS_WIDTH + " tok".length : 0);
	const statusWidth = Math.min(22, Math.max(...shown.map(task => visibleWidth(status(task)))));
	const dividerWidth = visibleWidth(DIVIDER);
	const room = width - visibleWidth(prefix) - dividerWidth * 2 - (statusWidth ? statusWidth + dividerWidth : 0);
	const titleLength = Math.min(56, Math.max(...shown.map(task => visibleWidth(task.title))));
	const identityLength = Math.max(0, ...shown.flatMap(({ result }) => result ? Object.values(result.identities).map(visibleWidth) : []));
	const sideWidth = Math.max(minSideWidth, Math.min(4 + identityLength, Math.floor((room - Math.min(20, titleLength)) / 2)));
	const titleWidth = Math.min(titleLength, room - sideWidth * 2);
	const divider = theme.fg("dim", DIVIDER);
	const now = Date.now();
	const lines = single ? [] : [renderSummary(tasks, extra, theme, width)];
	for (const task of shown) {
		const title = theme.fg("text", truncateToWidth(task.title, titleWidth, "…", true));
		const a = truncateToWidth(renderSide(task, "A", theme, sideWidth, metrics, now, frame), sideWidth, "…", true);
		const b = renderSide(task, "B", theme, sideWidth, metrics, now, frame);
		const label = status(task);
		const suffix = label ? divider + theme.fg(task.phase === "ready" ? "warning" : "text", truncateToWidth(label, statusWidth, "…")) : "";
		lines.push(prefix + title + divider + a + divider + (label ? truncateToWidth(b, sideWidth, "…", true) : b) + suffix);
	}
	return lines.map(line => truncateToWidth(line, width, "…"));
}

// Pi gives a live binding one UI context across tool calls. A saved session can have several bindings.
const widgets = new WeakMap<ExtensionContext["ui"], ReturnType<typeof createWidget>>();

function createWidget(ui: ExtensionContext["ui"]) {
	const tasks = new Map<Task["key"], Task>();
	let requestRender: (() => void) | undefined;
	let ticker: ReturnType<typeof setInterval> | undefined;
	let frame = 0;

	function stopTicking() {
		if (ticker === undefined) return;
		clearInterval(ticker);
		ticker = undefined;
	}

	function refresh(): void {
		if (![...tasks.values()].some(({ rows }) => rows.A.startedAt !== undefined || rows.B.startedAt !== undefined)) stopTicking();
		else if (ticker === undefined) {
			ticker = setInterval(() => {
				frame = (frame + 1) % SPINNER.length;
				requestRender?.();
			}, TICK_MS);
			ticker.unref?.();
		}
		requestRender?.();
	}

	function disposeTask(task: Task) {
		clearTimeout(task.revealTimer);
		task.onDispose?.();
	}

	function detach(): void {
		if (widgets.get(ui) !== widget) return;
		widgets.delete(ui);
		requestRender = undefined;
		stopTicking();
		const remaining = [...tasks.values()];
		tasks.clear();
		for (const task of remaining) disposeTask(task);
	}

	function setWidget(content: Parameters<typeof ui.setWidget>[1]) {
		try {
			ui.setWidget(KEY, content, { placement: "aboveEditor" });
		} catch {
			// A stale UI must not abort the workers or prevent delivery of their report.
			detach();
			console.error("Arena progress display is unavailable.");
		}
	}

	function add(task: Task): void {
		const first = tasks.size === 0;
		const old = tasks.get(task.key);
		tasks.set(task.key, task);
		if (old) disposeTask(old);
		if (!first) return refresh();
		setWidget((tui, theme) => {
			requestRender = () => tui.requestRender();
			return {
				dispose: detach,
				render: (width = tui.terminal?.columns ?? 80) => renderTasks([...tasks.values()], theme, width, frame),
				invalidate() {},
			};
		});
	}

	function has(task: Task): boolean {
		return tasks.get(task.key) === task;
	}

	function remove(task: Task): void {
		if (!has(task)) return;
		tasks.delete(task.key);
		if (tasks.size) refresh();
		else {
			detach();
			setWidget(undefined);
		}
		disposeTask(task);
	}

	const widget = { add, has, refresh, remove };
	return widget;
}

/** A task handle backed by the live TUI's shared above-editor component. */
export function createArenaWidget(ctx: ExtensionContext, title: string, key: Task["key"] = Symbol(), onDispose?: () => void) {
	if (ctx.mode !== "tui" || !ctx.hasUI) return undefined;

	const ui = ctx.ui;
	let widget = widgets.get(ui);
	if (!widget) {
		widget = createWidget(ui);
		widgets.set(ui, widget);
	}
	const task: Task = {
		key,
		title: clean(title) || "Arena",
		phase: "live",
		rows: { A: { activity: "queued" }, B: { activity: "queued" } },
		onDispose,
	};
	widget.add(task);
	if (!widget.has(task)) return undefined;
	const owner = widget;
	return {
		update(side: Side, progress: ArenaProgress): void {
			const row = task.rows[side];
			if (!owner.has(task) || task.phase !== "live" || isSettled(row.activity) || !ACTIVITIES.includes(progress.activity)) return;
			const now = Date.now();
			row.activity = progress.activity;
			row.tokens = progress.tokens ?? row.tokens;
			if (progress.durationMs !== undefined && Number.isFinite(progress.durationMs)) row.startedAt = now - progress.durationMs;
			if (isSettled(row.activity) || row.activity === "queued") freeze(row, now);
			else row.startedAt ??= now;
			owner.refresh();
		},
		ready(waiting = false): void {
			if (!owner.has(task) || (task.phase !== "live" && task.phase !== "waiting")) return;
			task.phase = waiting ? "waiting" : "ready";
			const now = Date.now();
			freeze(task.rows.A, now);
			freeze(task.rows.B, now);
			owner.refresh();
		},
		reveal(models: Record<Side, string>, verdict: string): void {
			if (!owner.has(task) || task.phase === "reveal") return;
			task.phase = "reveal";
			const now = Date.now();
			freeze(task.rows.A, now);
			freeze(task.rows.B, now);
			task.result = { identities: { A: clean(models.A), B: clean(models.B) }, verdict: clean(verdict) };
			task.revealTimer = setTimeout(() => owner.remove(task), REVEAL_MS);
			task.revealTimer.unref?.();
			owner.refresh();
		},
		dispose: () => owner.remove(task),
	};
}
