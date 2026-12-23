import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters, stripTerminalSequences, truncateToWidth } from "@earendil-works/pi-tui";

export type ArenaProgress = {
	activity: "queued" | "working" | "reading" | "editing" | "running" | "done" | "failed";
	tokens?: number;
	durationMs?: number;
};

type Side = "A" | "B";
type Phase = "live" | "ready" | "reveal";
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

/**
 * A two-row Arena progress widget above the editor: title, side A, side B, and a status line.
 * The widget registers once, repaints through `requestRender`, and keeps one unref'd interval
 * only while a side is live. Nothing here talks to the session, so it is safe to drop at any time.
 */
export function createArenaWidget(ctx: ExtensionContext, title: string) {
	if (ctx.mode !== "tui" || !ctx.hasUI) return undefined;

	const rows: Record<Side, Row> = { A: { activity: "queued" }, B: { activity: "queued" } };
	const heading = truncateToWidth(clean(title) || "Arena", TITLE_WIDTH, "…");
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
		ended = true;
		requestRender = undefined;
		stopTicking();
		if (revealTimer !== undefined) {
			clearTimeout(revealTimer);
			revealTimer = undefined;
		}
	};
	const setWidget = (content: Parameters<typeof ctx.ui.setWidget>[1]) => {
		try {
			ctx.ui.setWidget(KEY, content, { placement: "aboveEditor" });
		} catch {
			// A stale UI must not abort the workers or prevent delivery of their report.
			detach();
			console.error("Arena progress display is unavailable.");
		}
	};
	const end = () => {
		if (ended) return;
		detach();
		setWidget(undefined);
	};

	setWidget((tui, theme) => {
		requestRender = () => tui.requestRender();
		return {
			dispose: detach,
			render(width?: number): string[] {
				if (ended) return [];
				const columns = Math.floor(width ?? tui.terminal?.columns ?? 80);
				if (!Number.isFinite(columns) || columns < 1) return [];
				const now = Date.now();
				const lines = [theme.fg("accent", heading)];
				for (const side of SIDES) {
					const row = rows[side];
					const running = row.startedAt !== undefined;
					const tone = row.activity === "failed" ? "error" : row.activity === "done" ? "success" : running ? "accent" : "muted";
					const mark = row.activity === "failed" ? "✗" : row.activity === "done" ? "✓" : running ? SPINNER[frame] : "·";
					const head = theme.fg("accent", `${side} `) + theme.fg(tone, `${mark} `);
					lines.push(identity
						? head + theme.fg("text", identity[side])
						: head + theme.fg(tone, `${row.activity.padEnd(ACTIVITY_WIDTH)} `)
							+ theme.fg("dim", `${elapsed(rowElapsed(row, now))} ${tokens(row.tokens)} tok`));
				}
				if (phase === "reveal") {
					if (shownVerdict) lines.push(theme.fg("text", shownVerdict));
				} else if (phase === "ready") lines.push(theme.fg("muted", "awaiting verdict"));
				return lines.map(line => truncateToWidth(line, columns, "…"));
			},
			invalidate() { /* Nothing is cached, so a theme change needs no reset. */ },
		};
	});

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
		ready(): void {
			if (ended || phase !== "live") return;
			phase = "ready";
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
