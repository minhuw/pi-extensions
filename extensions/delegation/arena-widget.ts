import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { foremanProgress, type ForemanDisplay } from "../session-modes.ts";

export type ArenaProgress = {
	activity: "queued" | "working" | "reading" | "editing" | "running" | "done" | "failed";
	tokens?: number;
	durationMs?: number;
};

type Side = "A" | "B";
type Phase = ForemanDisplay["phase"];
type Row = ArenaProgress & { startedAt?: number };

const KEY = "foreman-arena";
const SIDES: readonly Side[] = ["A", "B"];
const TICK_MS = 250;
const REVEAL_MS = 4_000;
const TITLE_WIDTH = 40;
const ACTIVITY_WIDTH = 7; // "working", "reading", "editing", "running", "queued", "failed"
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const isSettled = (activity: ArenaProgress["activity"]): boolean => activity === "done" || activity === "failed";
const clean = (text: string) => replaceControlCharacters(stripTerminalSequences(text)).replace(/\s+/gu, " ").trim();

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

const rowElapsed = (row: Row, now: number) => row.startedAt === undefined ? row.durationMs ?? 0 : now - row.startedAt;

function freeze(row: Row, now: number) {
	row.durationMs = rowElapsed(row, now);
	row.startedAt = undefined;
}

/** One progress source per task. Use a standalone widget only while no footer is attached. */
export function createArenaWidget(ctx: ExtensionContext, title: string, key = KEY, onDispose?: () => void) {
	if (ctx.mode !== "tui" || !ctx.hasUI) return undefined;

	const rows: Record<Side, Row> = { A: { activity: "queued" }, B: { activity: "queued" } };
	const heading = truncateToWidth(clean(title) || "Arena", TITLE_WIDTH, "…");
	const progress = ctx.sessionManager && foremanProgress(ctx.sessionManager);
	let standalone = false;
	let phase: Phase = "live";
	let ended = false;
	let frame = 0;
	let ticker: ReturnType<typeof setInterval> | undefined;
	let revealTimer: ReturnType<typeof setTimeout> | undefined;
	let requestRender: (() => void) | undefined;
	let identity: Record<Side, string> | undefined;
	let shownVerdict = "";

	const stopTicking = (): void => {
		if (ticker === undefined) return;
		clearInterval(ticker);
		ticker = undefined;
	};
	const syncTicker = (): void => {
		if (rows.A.startedAt === undefined && rows.B.startedAt === undefined) return stopTicking();
		if (ticker !== undefined) return;
		ticker = setInterval(() => {
			frame = (frame + 1) % SPINNER.length;
			requestRender?.();
		}, TICK_MS);
		ticker.unref?.();
	};
	// Pi may dispose this component itself on replacement. Never unregister the new one.
	const detach = () => {
		if (ended) return;
		ended = true;
		progress?.displays.delete(display);
		progress?.repaint?.();
		onDispose?.();
		requestRender = undefined;
		stopTicking();
		if (revealTimer !== undefined) {
			clearTimeout(revealTimer);
			revealTimer = undefined;
		}
	};
	const setWidget = (content: Parameters<typeof ctx.ui.setWidget>[1]) => {
		try {
			ctx.ui.setWidget(key, content, { placement: "aboveEditor" });
		} catch {
			// A stale UI must not abort the workers or prevent delivery of their report.
			detach();
			console.error("Arena progress display is unavailable.");
		}
	};
	const end = () => {
		if (ended) return;
		detach();
		if (standalone) setWidget(undefined);
	};

	function renderSide(side: Side, theme: Theme, width: number, now: number): string {
		const row = rows[side];
		const running = row.startedAt !== undefined;
		const tone = row.activity === "failed" ? "error" : row.activity === "done" ? "success" : running ? "accent" : "muted";
		const mark = row.activity === "failed" ? "✗" : row.activity === "done" ? "✓" : running ? SPINNER[frame] : "·";
		const head = theme.fg("accent", `${side} `) + theme.fg(tone, `${mark} `);
		if (identity) return truncateToWidth(head + theme.fg("text", identity[side]), width, "…");
		const time = elapsed(rowElapsed(row, now));
		const usage = `${time} ${tokens(row.tokens)}`;
		const room = width - visibleWidth(head) - ACTIVITY_WIDTH - 1;
		const detail = [`${usage} tok`, usage, time].find(text => text.length <= room);
		return detail ? head + theme.fg(tone, row.activity.padEnd(ACTIVITY_WIDTH)) + theme.fg("dim", ` ${detail}`)
			: truncateToWidth(head + theme.fg(tone, row.activity), width, "…");
	}

	const display: ForemanDisplay = {
		title: heading.replace(/^Arena · /, ""),
		get phase() { return phase; },
		get status() {
			return phase === "ready" ? "awaiting verdict" : phase === "waiting" ? "queued for review" : shownVerdict;
		},
		rows(theme, width) {
			const now = Date.now();
			return [renderSide("A", theme, width, now), renderSide("B", theme, width, now)];
		},
		useFooter(repaint) {
			if (ended) return;
			if (repaint) {
				requestRender = repaint;
				if (standalone) {
					standalone = false;
					setWidget(undefined);
				}
				return;
			}
			if (standalone) return;
			standalone = true;
			setWidget((tui, theme) => {
				requestRender = () => tui.requestRender();
				return {
					dispose() { if (standalone) detach(); },
					render(width = tui.terminal?.columns ?? 80) {
						if (ended || !standalone || !Number.isFinite(width) || width < 1) return [];
						const lines = [theme.fg("accent", heading), ...display.rows(theme, width)];
						if (display.status) lines.push(theme.fg(phase === "reveal" ? "text" : "muted", display.status));
						return lines.map(line => truncateToWidth(line, width, "…"));
					},
					invalidate() {},
				};
			});
		},
	};
	progress?.displays.add(display);
	display.useFooter(progress?.repaint);

	if (ended) return undefined;
	return {
		update(side: Side, progress: ArenaProgress): void {
			const row = rows[side];
			if (ended || phase !== "live" || isSettled(row.activity)) return;
			const now = Date.now();
			row.activity = progress.activity;
			row.tokens = progress.tokens ?? row.tokens;
			if (progress.durationMs !== undefined) row.startedAt = now - progress.durationMs;
			if (isSettled(row.activity) || row.activity === "queued") freeze(row, now);
			else row.startedAt ??= now;
			syncTicker();
			requestRender?.();
		},
		ready(waiting = false): void {
			if (ended || (phase !== "live" && phase !== "waiting")) return;
			phase = waiting ? "waiting" : "ready";
			for (const side of SIDES) freeze(rows[side], Date.now());
			stopTicking();
			requestRender?.();
		},
		reveal(models: { A: string; B: string }, verdict: string): void {
			if (ended || phase === "reveal") return;
			phase = "reveal";
			stopTicking();
			identity = { A: clean(models.A), B: clean(models.B) };
			shownVerdict = clean(verdict);
			requestRender?.();
			revealTimer = setTimeout(end, REVEAL_MS);
			revealTimer.unref?.();
		},
		dispose: end,
	};
}
