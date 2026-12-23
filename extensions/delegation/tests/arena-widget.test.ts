import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createArenaWidget } from "../arena-widget.ts";

const KEY = "foreman-arena";
const SPIN = "[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]";
const CSI = /\u001B\[[0-?]*[ -/]*[@-~]/g;
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/;
const WIDE = /[\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFF00-\uFF60]/u;

type Component = { render(width?: number): string[]; invalidate(): void; dispose(): void };

/** The line without the theme's own colours, and its columns counted without pi-tui. */
const plain = (line: string): string => line.replace(CSI, "");
const visibleColumns = (line: string): number =>
	Array.from(plain(line)).reduce((sum, ch) => sum + (WIDE.test(ch) ? 2 : 1), 0);

/** Mock TUI: records every registration, builds the component, and counts repaint requests. */
function mockTui(width = 80) {
	const requestRender = vi.fn();
	const tui = { terminal: { columns: width, rows: 24 }, requestRender } as unknown as TUI;
	const theme = { fg: (_color: string, text: string) => `\x1b[36m${text}\x1b[39m` } as unknown as Theme;
	const calls: { key: string; content: unknown; options: unknown }[] = [];
	let component: Component | undefined;
	const setWidget = vi.fn((key: string, content: unknown, options?: unknown) => {
		calls.push({ key, content, options });
		component = typeof content === "function" ? (content as (tui: TUI, theme: Theme) => Component)(tui, theme) : undefined;
	});
	const ctx = { mode: "tui", hasUI: true, ui: { setWidget } } as unknown as ExtensionContext;
	const raw = (columns?: number) => component?.render(columns) ?? [];
	return {
		ctx, setWidget, requestRender, calls, raw, replace: () => component?.dispose(),
		lines: (columns?: number) => raw(columns).map(plain),
		registrations: () => calls.filter(call => typeof call.content === "function").length,
		clears: () => calls.filter(call => call.content === undefined).length,
	};
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it("stays silent outside a TUI session", () => {
	const setWidget = vi.fn();
	for (const ctx of [{ mode: "rpc", hasUI: true }, { mode: "print", hasUI: true }, { mode: "tui", hasUI: false }]) {
		expect(createArenaWidget({ ...ctx, ui: { setWidget } } as unknown as ExtensionContext, "Fix bounds")).toBeUndefined();
	}
	expect(setWidget).not.toHaveBeenCalled();
	expect(vi.getTimerCount()).toBe(0);
});

it("registers one themed component above the editor with both sides queued and no timer", () => {
	const ui = mockTui();
	const widget = createArenaWidget(ui.ctx, "  Fix\tbounds\n")!;
	expect(ui.setWidget).toHaveBeenCalledTimes(1);
	expect(ui.calls[0]).toMatchObject({ key: KEY, options: { placement: "aboveEditor" } });
	expect(typeof ui.calls[0].content).toBe("function");
	expect(ui.lines()).toEqual(["Fix bounds", "A · queued  0:00 – tok", "B · queued  0:00 – tok"]);
	expect(vi.getTimerCount()).toBe(0);
	widget.dispose();
});

it("clips by visible width and strips terminal controls at mobile widths", () => {
	const ui = mockTui(12);
	const widget = createArenaWidget(ui.ctx, "\u001b[31m日本語\u001b[0m red\u0007\nsecond\u001b]0;owned\u0007 tail")!;
	widget.update("A", { activity: "working", tokens: 12_345, durationMs: 3_600_000 });
	widget.update("B", { activity: "failed", tokens: 1_500_000, durationMs: 65_000 });
	for (const width of [1, 2, 3, 5, 8, 12, 20, 40]) {
		const raw = ui.raw(width);
		expect(raw).toHaveLength(3);
		for (const line of raw) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			expect(visibleColumns(line)).toBeLessThanOrEqual(width);
			expect(plain(line)).not.toMatch(CONTROL);
		}
	}
	expect(ui.raw().every(line => visibleWidth(line) <= 12)).toBe(true); // no width argument: the TUI's columns
	const [heading, a, b] = ui.lines(80);
	expect(heading).toBe("日本語 red second tail");
	expect(a).toMatch(new RegExp(`^A ${SPIN} working 1:00:00 12k tok$`));
	expect(b).toBe("B ✗ failed  1:05 1.5M tok");
	widget.dispose();
});

it("takes progress as cumulative state, not deltas, and repaints through requestRender", () => {
	const ui = mockTui();
	const widget = createArenaWidget(ui.ctx, "Fix bounds")!;
	widget.update("A", { activity: "working", tokens: 1_200, durationMs: 5_000 });
	expect(ui.lines()[1]).toMatch(new RegExp(`^A ${SPIN} working 0:05 1\\.2k tok$`));
	widget.update("A", { activity: "reading", tokens: 2_500 });
	expect(ui.lines()[1]).toMatch(new RegExp(`^A ${SPIN} reading 0:05 2\\.5k tok$`));
	vi.advanceTimersByTime(1_000);
	expect(ui.lines()[1]).toMatch(new RegExp(`^A ${SPIN} reading 0:06 2\\.5k tok$`));
	expect(ui.requestRender).toHaveBeenCalled();
	expect(ui.registrations()).toBe(1);
	widget.dispose();
});

it("freezes a finished side while its peer works, and stops ticking once both settle", () => {
	const ui = mockTui();
	const widget = createArenaWidget(ui.ctx, "Fix bounds")!;
	widget.update("A", { activity: "working", tokens: 400 });
	widget.update("B", { activity: "running", tokens: 100 });
	vi.advanceTimersByTime(1_000);
	widget.update("A", { activity: "done", tokens: 900, durationMs: 1_000 });
	const frozen = ui.lines()[1];
	expect(frozen).toBe("A ✓ done    0:01 900 tok");
	expect(vi.getTimerCount()).toBe(1);
	vi.advanceTimersByTime(5_000);
	expect(ui.lines()[1]).toBe(frozen);
	expect(ui.lines()[2]).toMatch(new RegExp(`^B ${SPIN} running 0:06 100 tok$`));
	widget.update("A", { activity: "working", tokens: 5 }); // a late report cannot revive a terminal side
	expect(ui.lines()[1]).toBe(frozen);
	widget.update("B", { activity: "failed" });
	expect(ui.lines()[2]).toBe("B ✗ failed  0:06 100 tok");
	expect(vi.getTimerCount()).toBe(0);
	expect(ui.registrations()).toBe(1);
	expect(ui.requestRender.mock.calls.length).toBeGreaterThanOrEqual(24);
	widget.dispose();
});

it("keeps exactly one unref'd interval while a side is live", () => {
	const unref = vi.fn();
	const interval = vi.spyOn(globalThis, "setInterval")
		.mockReturnValue({ unref } as unknown as ReturnType<typeof setInterval>);
	vi.spyOn(globalThis, "clearInterval").mockImplementation(() => {});
	const ui = mockTui();
	const widget = createArenaWidget(ui.ctx, "Fix bounds")!;
	expect(interval).not.toHaveBeenCalled();
	widget.update("A", { activity: "reading" });
	widget.update("B", { activity: "editing" });
	widget.update("A", { activity: "done" });
	expect(interval).toHaveBeenCalledTimes(1);
	expect(unref).toHaveBeenCalledTimes(1);
	widget.dispose();
});

it("shows awaiting verdict on ready, then the identities and verdict briefly before clearing", () => {
	const ui = mockTui();
	const widget = createArenaWidget(ui.ctx, "Fix bounds")!;
	widget.update("A", { activity: "done", tokens: 900, durationMs: 2_000 });
	widget.update("B", { activity: "done", tokens: 800, durationMs: 3_000 });
	widget.ready();
	expect(ui.lines().at(-1)).toBe("awaiting verdict");
	expect(vi.getTimerCount()).toBe(0);
	expect(ui.lines().join("\n")).not.toContain("alpha"); // identities arrive with reveal only

	widget.reveal({ A: "magpie/east/alpha", B: "local/beta" }, "A wins on tests");
	const shown = ui.lines();
	expect(shown).toEqual(["Fix bounds", "A ✓ magpie/east/alpha", "B ✓ local/beta", "A wins on tests"]);
	expect(vi.getTimerCount()).toBe(1);
	vi.advanceTimersByTime(1_000);
	expect(ui.lines()).toEqual(shown);
	vi.advanceTimersByTime(60_000);
	expect(ui.raw()).toEqual([]);
	expect(ui.clears()).toBe(1);
	expect(vi.getTimerCount()).toBe(0);

	widget.update("A", { activity: "working" });
	widget.ready();
	widget.reveal({ A: "alpha", B: "beta" }, "tie");
	widget.dispose();
	expect(ui.registrations()).toBe(1);
	expect(ui.clears()).toBe(1);
});

it("ignores late progress and freezes both clocks while awaiting a verdict", () => {
	const ui = mockTui();
	const widget = createArenaWidget(ui.ctx, "Fix bounds")!;
	widget.update("A", { activity: "reading", tokens: 12 });
	widget.ready();
	const ready = ui.lines();
	widget.update("A", { activity: "editing" });
	vi.advanceTimersByTime(2000);
	expect(ui.lines()).toEqual(ready);
	expect(vi.getTimerCount()).toBe(0);
	widget.dispose();
});

it("strips terminal controls from revealed model names and the verdict", () => {
	const ui = mockTui(30);
	const widget = createArenaWidget(ui.ctx, "Fix bounds")!;
	widget.reveal({ A: "\u001b[31mred\u001b[0m\nA\u0007", B: "\u001b]0;owned\u0007beta" }, "tie\u001b[2J\n\u0000");
	expect(ui.lines()).toEqual(["Fix bounds", "A · red A", "B · beta", "tie"]);
	for (const line of ui.raw()) {
		expect(plain(line)).not.toMatch(CONTROL);
		expect(visibleWidth(line)).toBeLessThanOrEqual(30);
	}
	widget.dispose();
});

it("disposes idempotently, stops every timer, and lets no stale update restore the widget", () => {
	const ui = mockTui();
	const widget = createArenaWidget(ui.ctx, "Fix bounds")!;
	widget.update("A", { activity: "editing" });
	widget.reveal({ A: "alpha", B: "beta" }, "tie");
	expect(vi.getTimerCount()).toBe(1); // the reveal timeout; revealing stopped the ticker
	widget.dispose();
	expect(vi.getTimerCount()).toBe(0);
	expect(ui.clears()).toBe(1);
	expect(ui.raw()).toEqual([]);
	widget.dispose();
	widget.update("B", { activity: "working" });
	widget.ready();
	widget.reveal({ A: "alpha", B: "beta" }, "tie");
	vi.advanceTimersByTime(60_000);
	expect(vi.getTimerCount()).toBe(0);
	expect(ui.registrations()).toBe(1);
	expect(ui.clears()).toBe(1);
});

it("lets Pi replace the widget without a stale timer clearing its successor", () => {
	const ui = mockTui();
	const widget = createArenaWidget(ui.ctx, "Fix bounds")!;
	widget.reveal({ A: "alpha", B: "beta" }, "tie");
	ui.replace();
	vi.advanceTimersByTime(5000);
	widget.dispose();
	expect(vi.getTimerCount()).toBe(0);
	expect(ui.clears()).toBe(0);
});

it("stops the ticker when disposed while a side is still live", () => {
	const ui = mockTui();
	const widget = createArenaWidget(ui.ctx, "Fix bounds")!;
	widget.update("B", { activity: "running" });
	expect(vi.getTimerCount()).toBe(1);
	widget.dispose();
	widget.dispose();
	expect(vi.getTimerCount()).toBe(0);
	expect(ui.clears()).toBe(1);
	expect(ui.registrations()).toBe(1);
});
