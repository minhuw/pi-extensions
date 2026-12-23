import type { ExtensionCommandContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, getKeybindings, isFocusable, stripTerminalSequences, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { expect, it, vi } from "vitest";
import type { QuotaReport } from "../quota-report.ts";
import { openQuotaView } from "../quota-view.ts";
import { QuotaLookupError } from "../quota.ts";

const esc = "\x1b", up = "\x1b[A", down = "\x1b[B", pageUp = "\x1b[5~", pageDown = "\x1b[6~";
const fetchedAt = new Date(2030, 2, 8, 11, 15).getTime();
const report: QuotaReport = { fetchedAt, groups: [
	{ provider: "east", selected: true, models: ["swift", "robin"], note: "Shared provider quota", cards: [
		{ label: "Subscription 1 · cached", windows: [
			{ label: "5h", remaining: 73, resetsAt: fetchedAt + 3600000 },
			{ label: "Weekly", remaining: 0, credits: true },
		] },
		{ label: "Subscription 2", windows: [{ label: "Daily" }, { label: "Weekly", remaining: 40.5 }] },
	] },
	{ provider: "west", models: ["condor"], note: "Quota unknown", cards: [] },
] };

function mount(filter = "") {
	const requests: { signal: AbortSignal; resolve(value: QuotaReport): void; reject(error: Error): void }[] = [];
	const tui = { terminal: { rows: 32 }, requestRender: vi.fn() };
	const theme = { fg: (_color: string, text: string) => `\x1b[36m${text}\x1b[39m`, bold: (text: string) => `\x1b[1m${text}\x1b[22m` } as Theme;
	let view!: Component & { dispose(): void };
	const done = vi.fn();
	const custom = vi.fn((factory: Parameters<ExtensionCommandContext["ui"]["custom"]>[0]) => new Promise<void>(resolve => {
		view = factory(tui as unknown as TUI, theme, getKeybindings() as KeybindingsManager, () => { done(); resolve(); }) as typeof view;
		if (isFocusable(view)) view.focused = true;
	}));
	const ctx = { ui: { custom } } as unknown as ExtensionCommandContext;
	const closed = openQuotaView(ctx, signal => new Promise((resolve, reject) => requests.push({ signal, resolve, reject })), filter);
	expect(custom).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ overlay: true }));
	function screen(width = 92, rows = 32) {
		tui.terminal.rows = rows;
		const lines = view.render(width);
		expect(lines.length).toBeLessThanOrEqual(rows);
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		return lines.map(stripTerminalSequences).join("\n");
	}
	return { requests, screen, key: (data: string) => view.handleInput!(data), view, closed, done, render: tui.requestRender };
}

it("shows separate anonymous windows, shared models, local times and honest percentages", async () => {
	const { key, requests, screen, closed } = mount();
	expect(screen()).toContain("Loading");
	requests[0].resolve(report);
	await Promise.resolve();
	const text = screen();
	for (const label of ["Magpie quota", "11:15", "east", "selected", "swift", "robin", "Shared provider quota", "Subscription 1 · cached",
		"5h", "73% remaining", "resets", "12:15", "0% remaining · exhausted", "credits may apply", "Subscription 2", "40.5% remaining", "west", "Quota unknown"]) {
		expect(text).toContain(label);
	}
	expect(text).toMatch(/Daily +percentage unknown/);
	expect(text).toMatch(/█+░+ 73%/);
	expect(text.match(/[\d.]+%/g)).toEqual(["73%", "0%", "40.5%"]);
	key("r");
	requests[1].resolve({ fetchedAt, groups: [{ provider: "east", models: [], cards: [{ label: "Plan", windows: [
		{ label: "Low", remaining: 0.01 }, { label: "High", remaining: 99.99 }, { label: "Full", remaining: 100 },
	] }] }] });
	await Promise.resolve();
	expect(screen().match(/[<>]?[\d.]+%/g)).toEqual(["<0.1%", ">99.9%", "100%"]);
	key(esc);
	await closed;
});

it("keeps distinct pools for the same provider independent under a model filter", async () => {
	const { key, requests, screen, closed } = mount();
	const [east] = report.groups;
	requests[0].resolve({ fetchedAt, groups: [
		{ ...east, models: ["swift"], note: "Pinned route", cards: [east.cards[0]] },
		{ ...east, models: ["robin"], note: "Applicability unknown", cards: [east.cards[1]] },
	] });
	await Promise.resolve();
	expect(screen().match(/east/g)).toHaveLength(2);
	key("/"); key("swift"); key("\r");
	expect(screen()).toContain("Pinned route");
	expect(screen()).not.toMatch(/Applicability|robin|40.5%/);
	key(esc);
	await closed;
});

it("filters locally by provider, model or route and reserves r for editing while focused", async () => {
	const { key, requests, screen, done, closed } = mount("EAST/swift");
	requests[0].resolve(report);
	await Promise.resolve();
	expect(screen()).toContain("73% remaining");
	expect(screen()).not.toMatch(/west|robin/);
	key("/"); key(esc);
	expect(screen()).toContain("condor");
	key("/"); key("r"); key("obin"); key("\r");
	expect(screen()).toContain("Subscription 2");
	expect(screen()).not.toMatch(/swift|condor/);
	key("/"); key("z");
	expect(screen()).toContain("No matching");
	key(esc); key("/"); key("WEST");
	expect(screen()).toContain("condor");
	expect(screen()).not.toContain("swift");
	key(esc);
	expect(done).not.toHaveBeenCalled();
	expect(requests).toHaveLength(1);
	key(esc);
	await closed;
});

it("wraps every model, scrolls by line and page, and clamps the offset after a resize", async () => {
	const { key, requests, screen, view, closed } = mount();
	const models = Array.from({ length: 48 }, (_, i) => `model-${String(i).padStart(2, "0")}`);
	requests[0].resolve({ fetchedAt, groups: [{ provider: "区域", models, cards: [] }, report.groups[1]] });
	await Promise.resolve();
	const small = () => screen(32, 8);
	const start = small();
	expect(start).toMatch(/↑↓.*\/ filter.*r refresh.*Esc/);
	expect(start).toContain("区域");
	expect(start).not.toContain("condor");
	key(down); expect(small()).not.toBe(start);
	key(up); expect(small()).toBe(start);
	key(pageDown); expect(small()).not.toContain("model-00");
	key(pageUp); expect(small()).toBe(start);
	let seen = start;
	for (let page = 0; page < 20 && !seen.includes("condor"); page++) { key(pageDown); seen += small(); }
	for (const id of models) expect(seen).toContain(id);
	expect(small()).toContain("condor");
	view.invalidate();
	expect(screen(96, 60)).toContain("区域");
	key(esc);
	await closed;
});

it.each(["Esc", "dispose"])("prevents overlapping refreshes and ignores late failures after %s", async action => {
	const { key, requests, screen, view, done, closed, render } = mount();
	key("r");
	expect(requests).toHaveLength(1);
	requests[0].resolve({ fetchedAt, groups: [] });
	await Promise.resolve();
	expect(screen()).toContain("No quota data");
	key("r"); key("r");
	expect(screen()).toContain("Loading");
	expect(requests).toHaveLength(2);
	if (action === "Esc") key(esc);
	else view.dispose();
	await closed;
	expect(requests[1].signal.aborted).toBe(true);
	view.dispose();
	expect(done).toHaveBeenCalledOnce();
	render.mockClear();
	requests[1].reject(new Error("late"));
	await Promise.resolve();
	expect(render).not.toHaveBeenCalled();
});

it("displays only safe lookup errors and sanitizes labels, arguments and pasted input", async () => {
	const unsafe = "\x1b[31m\x1b]0;bad-title\x07\r\n\u009b\u202e";
	const { key, requests, view, screen, closed } = mount(`${unsafe}swift`);
	requests[0].reject(new Error("SECRET bearer token"));
	await Promise.resolve();
	expect(screen()).toContain("Magpie quota lookup failed.");
	expect(screen()).not.toContain("SECRET");
	key("r");
	requests[1].reject(new QuotaLookupError(`HTTP 403${unsafe}`));
	await Promise.resolve();
	expect(screen()).toContain("HTTP 403");
	key("r");
	requests[2].resolve({ fetchedAt, groups: [{ provider: `east${unsafe}`, models: [`swift${unsafe}`], note: `Shared${unsafe}`,
		cards: [{ label: `Plan${unsafe}`, windows: [{ label: `Daily${unsafe}`, remaining: 55 }] }] }] });
	await Promise.resolve();
	expect(screen()).toContain("55% remaining");
	key("/"); key(`\x1b[200~${unsafe}\x1b[201~`);
	for (const width of [1, 5, 17, 32, 55, 92]) {
		screen(width, 9);
		for (const line of view.render(width)) expect(line).not.toMatch(/bad-title|\x1b\]|\x1b\[31m|[\r\n\u009b\u202e]/);
	}
	key(esc); key(esc);
	await closed;
});
