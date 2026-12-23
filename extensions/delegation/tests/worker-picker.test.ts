import type { ExtensionCommandContext, KeybindingsManager as AppKeys, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, KeybindingsManager, stripTerminalSequences, type TUI, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";
import { expect, it, vi } from "vitest";
import type { ForemanPool } from "../../session-modes.ts";
import { pickForemanWorkers } from "../worker-picker.ts";

const up = "\x1b[A", down = "\x1b[B", enter = "\r", esc = "\x1b", clear = "\x15";
const east = { provider: "magpie", modelId: "east/test" };
const west = { provider: "magpie", modelId: "west/test" };
const catalog = [
	{ provider: east.provider, id: east.modelId, name: "Amber" },
	{ provider: west.provider, id: west.modelId, name: "Beryl" },
];

const screen = (view: Component, width = 80) => view.render(width).map(stripTerminalSequences).join("\n");
type Step = string | ((view: Component) => void);

function pick(steps: Step[], saved?: ForemanPool, models = catalog) {
	const custom: ExtensionCommandContext["ui"]["custom"] = async factory => {
		const done = vi.fn();
		const tui = { terminal: { rows: 24 }, requestRender() {} } as TUI;
		const theme = { fg: (_color: string, text: string) => `\x1b[36m${text}\x1b[39m` } as Theme;
		const keys = new KeybindingsManager(TUI_KEYBINDINGS) as AppKeys;
		const view = await factory(tui, theme, keys, done);
		for (const step of steps) {
			expect(done).not.toHaveBeenCalled();
			if (typeof step === "string") view.handleInput!(step);
			else step(view);
		}
		expect(done).toHaveBeenCalledTimes(1);
		return done.mock.calls[0][0];
	};
	const ctx = { modelRegistry: { getAvailable: () => models }, ui: { custom } } as unknown as ExtensionCommandContext;
	return pickForemanWorkers(ctx, saved);
}

it("filters by route and display name, keeping numbered choices across filters in toggle order", async () => {
	const result = await pick([
		..."WEST", " ", clear, ..."amber",
		view => {
			expect(screen(view)).toMatch(/→ .*magpie\/east\/test/);
			expect(screen(view)).toContain("#1 magpie/west/test");
		},
		" ", view => {
			expect(screen(view)).toContain("#1 magpie/west/test · #2 magpie/east/test");
			expect(screen(view, 32)).toMatch(/#1 magpie\/we.*#2 magpie\/ea/);
		}, enter,
	]);
	expect(result).toStrictEqual({ workers: [west, east], thinking: undefined });
});

it("restores the saved order and thinking level and moves a re-added worker to the end", async () => {
	const saved = { workers: [west, east], thinking: "high" };
	expect(await pick([enter], saved)).toStrictEqual(saved);
	expect(await pick([
		view => expect(screen(view)).toContain("→ #1 magpie/west/test"),
		down, up, " ", " ", view => expect(screen(view)).toContain("→ #2 magpie/west/test"), enter,
	], saved)).toStrictEqual({ workers: [east, west], thinking: "high" });
	expect(saved.workers).toEqual([west, east]);
});

it("keeps an empty selection open, ignores Space on an empty search and cancels even while filtering", async () => {
	expect(await pick([
		enter, ..."zzz", down, " ", enter, view => expect(screen(view)).toContain("No matching models"),
		clear, down, " ", enter,
	])).toStrictEqual({ workers: [west], thinking: undefined });
	const saved = { workers: [east] };
	expect(await pick([" ", ..."west", " ", esc], saved)).toBeUndefined();
	expect(saved.workers).toEqual([east]);
});

it("distinguishes the provider boundary even when the slash-joined routes are identical", async () => {
	const other = { provider: "magpie/west", modelId: "test" };
	const models = [catalog[1], { provider: other.provider, id: other.modelId, name: "Beryl" }];
	expect(await pick([
		view => {
			expect(screen(view)).toContain("magpie/west/test");
			expect(screen(view)).toContain("[magpie/west] test");
		}, up, " ", down, " ", enter,
	], undefined, models)).toStrictEqual({ workers: [other, west], thinking: undefined });
});

it("requires explicit removal of an unavailable saved pair even after selecting its lookalike", async () => {
	const saved = { workers: [east, { provider: "magpie/west", modelId: "test" }], thinking: "low" };
	expect(await pick([
		..."beryl", " ", view => expect(screen(view)).toContain("Remove unavailable #2"), enter,
		view => expect(screen(view)).toContain("→ #2 unavailable · [magpie/west] test"),
		" ", enter,
	], saved)).toStrictEqual({ workers: [east, west], thinking: "low" });
});

it("rejects an empty catalog before opening the picker", async () => {
	await expect(pick([], { workers: [east] }, [])).rejects.toThrow(/No worker models.*\/login/);
});

it("scrolls to the active route, fits narrow widths and strips catalog control sequences", async () => {
	const models = Array.from({ length: 12 }, (_, i) => ({
		provider: "地域", id: `route-${i}/模型`, name: "\x1b[31m模型\x1b[0m\r\n\x1b]0;bad-title\x07\u009b",
	}));
	const result = await pick([up, " ", view => {
		expect(screen(view)).toContain("→ #1 地域/route-11/模型");
		for (const width of [1, 5, 17, 32, 80]) {
			for (const line of view.render(width)) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
				// Pi Input wraps its own cursor cell in BEL-terminated markers.
				const content = line.replace(/\x1b_pi:(?:c|\/?fc)\x07/g, "");
				expect(content).not.toMatch(/\x1b\[31m|\x1b\]|bad-title|[\r\n\x07\u009b]/);
			}
		}
	}, enter], undefined, models);
	expect(result?.workers).toEqual([{ provider: "地域", modelId: "route-11/模型" }]);
});
