import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createArenaWidget, type ArenaProgress } from "../arena-widget.ts";

const KEY = "foreman-arena";
const SPIN = "[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]";
const CSI = /\u001B\[[0-?]*[ -/]*[@-~]/g;
const CONTROL = /[\u0000-\u001F\u007F-\u009F]|\p{Bidi_Control}/u;
const WIDE = /[\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFF00-\uFF60]/u;

type Component = { render(width?: number): string[]; invalidate(): void; dispose(): void };

/** Count terminal columns independently of pi-tui for the characters in these fixtures. */
const plain = (line: string): string => line.replace(CSI, "");
const visibleColumns = (line: string): number =>
	Array.from(plain(line)).reduce((sum, ch) => sum + (WIDE.test(ch) ? 2 : 1), 0);
const cells = (line: string): string[] => line.split(" │ ").map(cell => cell.trim());

function mockTui(width = 120, scheme: "light" | "dark" = "dark") {
	const requestRender = vi.fn();
	const tui = { terminal: { columns: width, rows: 24 }, requestRender } as unknown as TUI;
	const color = scheme === "light" ? "38;2;28;59;90" : "38;5;153";
	const theme = { fg: (_tone: string, text: string) => `\x1b[${color}m${text}\x1b[39m` } as unknown as Theme;
	const widgets = new Map<string, Component>();
	const setWidget = vi.fn((key: string, factory: ((tui: TUI, theme: Theme) => Component) | undefined, _options?: unknown) => {
		widgets.get(key)?.dispose();
		if (factory) widgets.set(key, factory(tui, theme));
		else widgets.delete(key);
	});
	const ctx = { mode: "tui", hasUI: true, ui: { setWidget } } as unknown as ExtensionContext;
	const raw = (columns?: number) => widgets.get(KEY)?.render(columns) ?? [];
	return {
		ctx, widgets, setWidget, requestRender, raw,
		lines: (columns?: number) => raw(columns).map(plain),
		registrations: () => setWidget.mock.calls.filter(([key, factory]) => key === KEY && factory).length,
		clears: () => setWidget.mock.calls.filter(([key, factory]) => key === KEY && !factory).length,
	};
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

it("stays silent outside a TUI session", () => {
	const setWidget = vi.fn();
	for (const ctx of [{ mode: "rpc", hasUI: true }, { mode: "print", hasUI: true }, { mode: "tui", hasUI: false }]) {
		expect(createArenaWidget({ ...ctx, ui: { setWidget } } as unknown as ExtensionContext, "Fix bounds")).toBeUndefined();
	}
	expect(setWidget).not.toHaveBeenCalled();
	expect(vi.getTimerCount()).toBe(0);
});

it("registers one themed line above the editor with both sides queued and no timer", () => {
	const ui = mockTui();
	const widget = createArenaWidget(ui.ctx, "  Fix\tbounds\n")!;
	expect(ui.setWidget).toHaveBeenCalledExactlyOnceWith(KEY, expect.any(Function), { placement: "aboveEditor" });
	expect(ui.lines()).toHaveLength(1);
	const [heading, a, b] = cells(ui.lines()[0]);
	expect(heading).toBe("Foreman · Fix bounds");
	expect(a).toMatch(/^A · queued\s+0:00\s+– tok$/);
	expect(b).toMatch(/^B · queued\s+0:00\s+– tok$/);
	expect(vi.getTimerCount()).toBe(0);
	widget.dispose();
});

it.each(["light", "dark"] as const)("fits CJK, ANSI and both sets of metrics in the %s theme", scheme => {
	const ui = mockTui(12, scheme);
	const widget = createArenaWidget(ui.ctx, "\u001b[31m日本語\u001b[0m red\u0007\nsecond\u001b]0;owned\u0007 tail\u202e")!;
	widget.update("A", { activity: "working", tokens: 12_345, durationMs: 3_600_000 });
	widget.update("B", { activity: "failed", tokens: 1_500_000, durationMs: 65_000 });
	for (const width of [1, 2, 3, 5, 8, 12, 20, 40, 71, 72, 80, 112, 120, 193]) {
		const raw = ui.raw(width);
		expect(raw).toHaveLength(1);
		expect(visibleWidth(raw[0])).toBeLessThanOrEqual(width);
		expect(visibleColumns(raw[0])).toBeLessThanOrEqual(width);
		expect(plain(raw[0])).not.toMatch(CONTROL);
	}
	expect(ui.raw().every(line => visibleWidth(line) <= 12)).toBe(true);
	expect(ui.lines(71)).toEqual(["Foreman · 1 in progress"]);
	expect(cells(ui.lines(72)[0])).toEqual(["Foreman · 日本語 red second tail", expect.stringMatching(new RegExp(`^A ${SPIN} working$`)), "B ✗ failed"]);
	for (const width of [120, 193]) {
		const [heading, a, b] = cells(ui.lines(width)[0]);
		expect(heading).toBe("Foreman · 日本語 red second tail");
		expect(a).toMatch(new RegExp(`^A ${SPIN} working\\s+1:00:00\\s+12k tok$`));
		expect(b).toMatch(/^B ✗ failed\s+1:05\s+1\.5M tok$/);
	}
	widget.dispose();
});

it("takes cumulative progress and repaints the same component through requestRender", () => {
	const ui = mockTui();
	const widget = createArenaWidget(ui.ctx, "Fix bounds")!;
	const sideA = () => cells(ui.lines()[0])[1];
	widget.update("A", { activity: "working", tokens: 1_200, durationMs: 5_000 });
	expect(sideA()).toMatch(new RegExp(`^A ${SPIN} working\\s+0:05\\s+1\\.2k tok$`));
	widget.update("A", { activity: "reading", tokens: 2_500 });
	expect(sideA()).toMatch(new RegExp(`^A ${SPIN} reading\\s+0:05\\s+2\\.5k tok$`));
	vi.advanceTimersByTime(1_000);
	expect(sideA()).toMatch(new RegExp(`^A ${SPIN} reading\\s+0:06\\s+2\\.5k tok$`));
	expect(ui.requestRender).toHaveBeenCalled();
	expect(ui.registrations()).toBe(1);
	widget.dispose();
});

it("freezes a finished side while its peer runs on its own clock and stops ticking once both settle", () => {
	const ui = mockTui();
	const widget = createArenaWidget(ui.ctx, "Fix bounds")!;
	widget.update("A", { activity: "working", tokens: 400 });
	vi.advanceTimersByTime(1_000);
	widget.update("B", { activity: "running", tokens: 100 });
	widget.update("A", { activity: "done", tokens: 900, durationMs: 1_000 });
	const frozen = cells(ui.lines()[0])[1];
	expect(frozen).toMatch(/^A ✓ done\s+0:01\s+900 tok$/);
	expect(vi.getTimerCount()).toBe(1);
	vi.advanceTimersByTime(5_000);
	expect(cells(ui.lines()[0])[1]).toBe(frozen);
	expect(cells(ui.lines()[0])[2]).toMatch(new RegExp(`^B ${SPIN} running\\s+0:05\\s+100 tok$`));
	widget.update("A", { activity: "working", tokens: 5 });
	expect(cells(ui.lines()[0])[1]).toBe(frozen);
	widget.update("B", { activity: "failed" });
	expect(cells(ui.lines()[0])[2]).toMatch(/^B ✗ failed\s+0:05\s+100 tok$/);
	expect(vi.getTimerCount()).toBe(0);
	expect(ui.registrations()).toBe(1);
	expect(ui.requestRender.mock.calls.length).toBeGreaterThanOrEqual(24);
	widget.dispose();
});

it("keeps one unref'd interval across concurrent tasks", () => {
	const unref = vi.fn();
	const interval = vi.spyOn(globalThis, "setInterval")
		.mockReturnValue({ unref } as unknown as ReturnType<typeof setInterval>);
	vi.spyOn(globalThis, "clearInterval").mockImplementation(() => {});
	const ui = mockTui();
	const first = createArenaWidget(ui.ctx, "Fix bounds")!;
	const second = createArenaWidget({ ...ui.ctx }, "Add validation")!;
	expect(interval).not.toHaveBeenCalled();
	first.update("A", { activity: "reading" });
	first.update("B", { activity: "editing" });
	second.update("B", { activity: "working" });
	first.update("A", { activity: "done" });
	first.dispose();
	expect(interval).toHaveBeenCalledTimes(1);
	expect(unref).toHaveBeenCalledTimes(1);
	expect(ui.registrations()).toBe(1);
	expect(ui.clears()).toBe(0);
	second.dispose();
	expect(ui.clears()).toBe(1);
});

it("aligns up to five tasks in arrival order and keeps review visible on overflow", () => {
	const ui = mockTui();
	const tasks = Array.from({ length: 7 }, (_, i) => {
		const title = `Task ${i + 1}${i === 2 ? ` ${"詳細".repeat(24)}` : ""}`;
		const task = createArenaWidget({ ...ui.ctx }, title)!;
		task.update("A", { activity: "reading", tokens: 2_500, durationMs: 8_000 });
		task.update("B", { activity: "done", tokens: 800, durationMs: 3_000 });
		return task;
	});
	const titles = (width: number) => ui.lines(width).slice(1).map(line => cells(line)[0].slice(0, 6));
	expect(titles(120)).toEqual(["Task 1", "Task 2", "Task 3", "Task 4", "Task 5"]);
	tasks[6].ready(true);
	tasks[5].ready();
	expect(ui.lines(120)[0]).toBe("Foreman · 1 awaiting verdict · 1 queued for review · 5 in progress · +2 more");
	for (const width of [72, 80, 120, 193]) {
		const lines = ui.lines(width);
		expect(titles(width)).toEqual(["Task 1", "Task 2", "Task 3", "Task 6", "Task 7"]);
		expect(lines[4]).toMatch(/awaiting verdict$/);
		expect(lines[5]).toMatch(/queued for review$/);
		const offsets = lines.slice(1).map(line => {
			const [title, a] = line.split(" │ ");
			return [visibleWidth(title), visibleWidth(a)];
		});
		for (const offset of offsets) expect(offset).toEqual(offsets[0]);
		for (const line of ui.raw(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
	}
	expect(ui.lines(72)[0]).toContain("+2 more");
	expect(ui.lines(72)[3]).toContain("詳細");
	expect(ui.lines(72).slice(1).every(line => /A . reading.*B ✓ done/.test(line))).toBe(true);
	expect(ui.lines(72).join(" ")).not.toMatch(/tok|0:08|0:03/);
	expect(ui.lines(71)).toEqual(["Foreman · 1 awaiting verdict · 1 queued for review · 5 in progress"]);
	for (const width of [120, 193]) {
		expect(ui.lines(width).slice(1).every(line => /A . reading\s+0:08\s+2\.5k tok.*B ✓ done\s+0:03\s+800 tok/.test(line))).toBe(true);
	}
	const identities = { A: "north/long-candidate-identity/alpha", B: "south/long-candidate-identity/beta" };
	tasks[4].reveal(identities, "Verdict · tie");
	expect(titles(193)).toEqual(["Task 1", "Task 2", "Task 5", "Task 6", "Task 7"]);
	expect(cells(ui.lines(193)[3]).slice(1)).toEqual([`A · ${identities.A}`, `B ✓ ${identities.B}`, "Verdict · tie"]);
	expect(ui.registrations()).toBe(1);
	for (const task of tasks) task.dispose();
	expect(ui.clears()).toBe(1);
	expect(vi.getTimerCount()).toBe(0);
});

it("reveals identities and the verdict only when voted and clears them after four seconds", () => {
	const ui = mockTui();
	const widget = createArenaWidget(ui.ctx, "Fix bounds")!;
	widget.update("A", { activity: "done", tokens: 900, durationMs: 2_000 });
	widget.update("B", { activity: "done", tokens: 800, durationMs: 3_000 });
	widget.ready();
	expect(ui.lines()[0]).toMatch(/awaiting verdict$/);
	expect(vi.getTimerCount()).toBe(0);
	expect(ui.lines().join("\n")).not.toMatch(/alpha|beta|wins/);

	widget.reveal({ A: "magpie/east/alpha", B: "local/beta" }, "A wins on tests");
	const shown = ui.lines();
	expect(shown).toHaveLength(1);
	expect(cells(shown[0])).toEqual(["Foreman · Fix bounds", "A ✓ magpie/east/alpha", "B ✓ local/beta", "A wins on tests"]);
	expect(vi.getTimerCount()).toBe(1);
	vi.advanceTimersByTime(3_999);
	expect(ui.lines()).toEqual(shown);
	vi.advanceTimersByTime(1);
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

it("expires a revealed row while its live peer remains in the same component", () => {
	const ui = mockTui();
	const first = createArenaWidget(ui.ctx, "Fix bounds")!;
	const second = createArenaWidget(ui.ctx, "Add validation")!;
	second.update("A", { activity: "reading" });
	first.reveal({ A: "alpha", B: "beta" }, "tie");
	expect(ui.lines().slice(1).join(" ")).toMatch(/alpha.*beta.*tie.*Add validation/);
	vi.advanceTimersByTime(4_000);
	expect(ui.lines()).toHaveLength(1);
	expect(ui.lines()[0]).toMatch(/Foreman · Add validation.*A . reading\s+0:04/);
	expect(ui.registrations()).toBe(1);
	expect(ui.clears()).toBe(0);
	expect(vi.getTimerCount()).toBe(1);
	second.dispose();
});

it("ignores late progress and freezes both clocks in the review queue and at the ballot", () => {
	const ui = mockTui();
	const widget = createArenaWidget(ui.ctx, "Fix bounds")!;
	widget.update("A", { activity: "reading", tokens: 12 });
	widget.ready(true);
	const queued = ui.lines();
	expect(queued[0]).toMatch(/queued for review$/);
	widget.update("A", { activity: "editing" });
	vi.advanceTimersByTime(2_000);
	expect(ui.lines()).toEqual(queued);
	widget.ready();
	const ready = ui.lines();
	expect(ready[0]).toMatch(/awaiting verdict$/);
	widget.update("B", { activity: "running" });
	vi.advanceTimersByTime(2_000);
	expect(ui.lines()).toEqual(ready);
	expect(vi.getTimerCount()).toBe(0);
	widget.dispose();
});

it("admits only fixed activity labels and strips terminal controls from revealed names and verdict", () => {
	const ui = mockTui();
	const widget = createArenaWidget(ui.ctx, "Fix bounds")!;
	widget.update("B", { activity: "\u001b[2Jprivate" as ArenaProgress["activity"] });
	expect(cells(ui.lines()[0])[2]).toMatch(/^B · queued/);
	widget.reveal({ A: "\u001b[31mred\u001b[0m\nA\u0007", B: "\u001b]0;owned\u0007beta\u009b" }, "tie\u001b[2J\n\u0000");
	for (const width of [72, 120]) {
		const [line] = ui.raw(width);
		expect(cells(plain(line))).toEqual(["Foreman · Fix bounds", "A · red A", "B · beta", "tie"]);
		expect(plain(line)).not.toMatch(CONTROL);
		expect(visibleWidth(line)).toBeLessThanOrEqual(width);
	}
	widget.dispose();
});

it("disposes idempotently, stops every timer, and lets no stale update restore the widget", () => {
	const ui = mockTui();
	const widget = createArenaWidget(ui.ctx, "Fix bounds")!;
	widget.update("A", { activity: "editing" });
	widget.reveal({ A: "alpha", B: "beta" }, "tie");
	expect(vi.getTimerCount()).toBe(1);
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

it("lets Pi replace the widget, disposes all its tasks and leaves the successor and agents mounted", () => {
	const ui = mockTui();
	const agents = { render: () => ["Ordinary agents"], invalidate: vi.fn(), dispose: vi.fn() };
	ui.setWidget("agents", () => agents);
	const disposed = vi.fn();
	const first = createArenaWidget(ui.ctx, "Fix bounds", "first", disposed)!;
	const second = createArenaWidget(ui.ctx, "Check bounds", "second", disposed)!;
	first.reveal({ A: "alpha", B: "beta" }, "tie");
	second.update("B", { activity: "running" });
	expect(vi.getTimerCount()).toBe(2);
	const previous = ui.widgets.get(KEY)!;
	ui.setWidget(KEY, () => ({ render: () => ["Successor"], invalidate: vi.fn(), dispose: vi.fn() }));
	previous.dispose();
	first.dispose();
	second.update("B", { activity: "reading" });
	vi.advanceTimersByTime(5_000);
	expect(disposed).toHaveBeenCalledTimes(2);
	expect(vi.getTimerCount()).toBe(0);
	expect(ui.clears()).toBe(0);
	expect(ui.lines()).toEqual(["Successor"]);
	expect(ui.widgets.get("agents")).toBe(agents);
	expect(agents.dispose).not.toHaveBeenCalled();
});

it("keeps separate TUI bindings for the same session manager isolated", () => {
	const first = mockTui();
	const second = mockTui();
	const sessionManager = {} as ExtensionContext["sessionManager"];
	const a = createArenaWidget({ ...first.ctx, sessionManager }, "Task in first TUI", "same-key")!;
	const b = createArenaWidget({ ...second.ctx, sessionManager }, "Task in second TUI", "same-key")!;
	a.reveal({ A: "alpha", B: "beta" }, "tie");
	b.update("A", { activity: "editing" });
	expect(first.lines()[0]).toContain("Task in first TUI");
	expect(second.lines()[0]).toContain("Task in second TUI");
	expect(second.lines()[0]).not.toMatch(/alpha|beta|tie/);
	a.dispose();
	expect(first.lines()).toEqual([]);
	expect(second.lines()[0]).toMatch(/A . editing/);
	expect(second.clears()).toBe(0);
	b.dispose();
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
