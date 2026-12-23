import { stripVTControlCharacters } from "node:util";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentManager } from "../../subagents/src/agent-manager.js";
import { FOREMAN_ARENA } from "../../subagents/src/child-session-hooks.js";
import type { AgentRecord } from "../../subagents/src/types.js";
import { type AgentActivity, AgentWidget } from "../../subagents/src/ui/agent-widget.js";
import { createArenaWidget } from "../arena-widget.ts";

// Foreman Arena and ordinary Subagents both draw live progress above the same editor.

const ORDINARY = "ordinary-7f3a";
const PROGRESS = "progress-d20f";
const PRIVATE = "private-9c1e";
const TITLE = "task-4b8d";

type Component = { render(width?: number): string[]; invalidate(): void; dispose?(): void };

const disposers: (() => void)[] = [];
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
	for (const dispose of disposers.splice(0)) dispose();
	vi.useRealTimers();
});

/** Pi's keyed slots: setting or clearing a widget key disposes the component it held. */
function fakeUi() {
	const widgets = new Map<string, { component: Component; placement: string }>();
	const statuses = new Map<string, string>();
	const requestRender = vi.fn();
	const tui = { terminal: { columns: 120, rows: 40 }, requestRender } as unknown as TUI;
	const theme = {
		fg: (_color: string, text: string) => `\x1b[36m${text}\x1b[39m`,
		bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
	} as unknown as Theme;
	const ui = {
		setStatus(key: string, text: string | undefined) {
			if (text === undefined) statuses.delete(key);
			else statuses.set(key, text);
		},
		setWidget(key: string, content: ((tui: TUI, theme: Theme) => Component) | undefined, options?: { placement?: string }) {
			widgets.get(key)?.component.dispose?.();
			widgets.delete(key);
			if (content) widgets.set(key, { component: content(tui, theme), placement: options?.placement ?? "aboveEditor" });
			requestRender();
		},
	};
	const text = (key: string) => stripVTControlCharacters(widgets.get(key)?.component.render(120).join("\n") ?? "");
	return { ui, widgets, statuses, requestRender, text };
}

function worker(id: string, description: string, overrides: Partial<AgentRecord> = {}): AgentRecord {
	return {
		id, description, type: "worker", status: "running", isBackground: true, startedAt: Date.now(),
		toolUses: 3, turnCount: 2, activeTools: [], responseText: "", compactionCount: 0,
		lifetimeUsage: { input: 1_200, output: 300, cacheWrite: 0 },
		ownUsage: { input: 1_200, output: 300, cacheWrite: 0 },
		...overrides,
	};
}

function standardWidget(ui: ReturnType<typeof fakeUi>, records: AgentRecord[], activity: Map<string, AgentActivity>) {
	const widget = new AgentWidget({ listAgents: () => records } as unknown as AgentManager, activity);
	widget.setUICtx(ui.ui);
	disposers.push(() => widget.dispose());
	return widget;
}

/** What the standard widget shows in a session that never ran Arena. */
function withoutArena(ordinary: AgentRecord, activity: Map<string, AgentActivity>) {
	const ui = fakeUi();
	const widget = standardWidget(ui, [ordinary], activity);
	widget.update();
	const [key] = ui.widgets.keys();
	const shown = { text: ui.text(key!), status: ui.statuses.get("subagents") };
	widget.dispose();
	return shown;
}

function expectCleanedUp(ui: ReturnType<typeof fakeUi>) {
	expect([...ui.widgets.keys()]).toEqual([]);
	expect([...ui.statuses.keys()]).toEqual([]);
	expect(vi.getTimerCount()).toBe(0);
}

describe.each(["standard", "Arena"] as const)("with the %s widget mounted first", first => {
	function mountBoth() {
		const ui = fakeUi();
		const ordinary = worker("ordinary", ORDINARY);
		// An Arena contestant as Subagents records it: a blocking foreground run tagged with its owner.
		const contestant = worker("contestant", PRIVATE, {
			owner: FOREMAN_ARENA, rootActionId: "match", isBackground: false, blocking: true,
		});
		const activity = new Map<string, AgentActivity>([
			[ordinary.id, { activeTools: new Map(), toolUses: 3, turnCount: 2, responseText: "" }],
			[contestant.id, { activeTools: new Map(), toolUses: 1, turnCount: 1, responseText: PRIVATE }],
		]);
		const agents = standardWidget(ui, [contestant, ordinary], activity);
		const ctx = {
			mode: "tui", hasUI: true, ui: ui.ui, sessionManager: { getSessionId: () => "coexistence" },
		} as unknown as ExtensionContext;
		let arena!: NonNullable<ReturnType<typeof createArenaWidget>>;

		/** Learn each widget's key from the slot its mount adds, so reusing the other's key fails here. */
		const mount = (start: () => void): string => {
			const before = new Set(ui.widgets.keys());
			start();
			const added = [...ui.widgets.keys()].filter(key => !before.has(key));
			expect(added).toHaveLength(1);
			return added[0]!;
		};
		const mountStandard = () => mount(() => agents.update());
		const mountArena = () => mount(() => {
			arena = createArenaWidget(ctx, `Arena · ${TITLE}`)!;
			disposers.push(() => arena.dispose());
			arena.update("A", { activity: "working", tokens: 1_000 });
			arena.update("B", { activity: "reading", tokens: 2_000 });
		});
		let standardKey: string;
		let arenaKey: string;
		if (first === "standard") {
			standardKey = mountStandard();
			arenaKey = mountArena();
		} else {
			arenaKey = mountArena();
			standardKey = mountStandard();
		}
		return { ui, agents, arena, standardKey, arenaKey, ordinary, activity, alone: withoutArena(ordinary, activity) };
	}

	it("gives each widget its own above-editor slot and keeps the contestant out of the standard one", () => {
		const { ui, standardKey, arenaKey, alone } = mountBoth();
		expect([...ui.widgets.values()].map(widget => widget.placement)).toEqual(["aboveEditor", "aboveEditor"]);
		// Same rows and count as without Arena: the contestant is neither shown nor counted.
		expect(alone.status).toBeTruthy();
		expect(ui.statuses.get("subagents")).toBe(alone.status);
		expect(ui.text(standardKey)).toBe(alone.text);
		expect(ui.text(standardKey)).toContain(ORDINARY);
		expect(ui.text(standardKey)).not.toContain(TITLE);
		expect(ui.text(arenaKey)).toContain(TITLE);
		expect(ui.text(arenaKey)).not.toContain(ORDINARY);
		for (const shown of [ui.text(standardKey), ui.text(arenaKey), ...ui.statuses.values()]) {
			expect(shown).not.toContain(PRIVATE);
		}
	});

	it("updates and repaints each widget without changing the other", () => {
		const { ui, agents, arena, standardKey, arenaKey, ordinary, activity } = mountBoth();
		const standard = ui.text(standardKey);
		const initial = ui.text(arenaKey);
		ui.requestRender.mockClear();
		arena.update("A", { activity: "editing", tokens: 54_000 });
		expect(ui.requestRender).toHaveBeenCalled();
		const updated = ui.text(arenaKey);
		expect(updated).not.toBe(initial);
		expect(ui.text(standardKey)).toBe(standard);

		activity.get(ordinary.id)!.responseText = PROGRESS;
		ui.requestRender.mockClear();
		agents.update();
		expect(ui.requestRender).toHaveBeenCalled();
		expect(ui.text(standardKey)).toContain(PROGRESS);
		expect(ui.text(arenaKey)).toBe(updated);
	});

	it("keeps the standard widget live after the Arena widget is disposed", () => {
		const { ui, agents, arena, standardKey, ordinary, activity, alone } = mountBoth();
		arena.dispose();
		expect([...ui.widgets.keys()]).toEqual([standardKey]);
		expect(ui.statuses.get("subagents")).toBe(alone.status);
		activity.get(ordinary.id)!.responseText = PROGRESS;
		ui.requestRender.mockClear();
		vi.advanceTimersByTime(1_000);
		expect(ui.requestRender).toHaveBeenCalled();
		expect(ui.text(standardKey)).toContain(PROGRESS);
		expect(ui.text(standardKey)).not.toContain(PRIVATE);
		agents.dispose();
		expectCleanedUp(ui);
	});

	it("keeps the Arena widget live after the standard widget clears itself", () => {
		const { ui, agents, arena, arenaKey, ordinary } = mountBoth();
		ordinary.status = "completed";
		ordinary.completedAt = Date.now();
		agents.markFinished(ordinary.id);
		agents.onTurnStart(); // Ages the finished row out; the running contestant must not hold the widget open.
		expect([...ui.widgets.keys()]).toEqual([arenaKey]);
		expect(ui.statuses.has("subagents")).toBe(false);
		const initial = ui.text(arenaKey);
		ui.requestRender.mockClear();
		arena.update("B", { activity: "done", tokens: 54_000 });
		expect(ui.requestRender).toHaveBeenCalled();
		expect(ui.text(arenaKey)).not.toBe(initial);
		ui.requestRender.mockClear();
		vi.advanceTimersByTime(1_000);
		expect(ui.requestRender).toHaveBeenCalled(); // Side A is still live, so time alone repaints.
		arena.dispose();
		expectCleanedUp(ui);
	});
});
