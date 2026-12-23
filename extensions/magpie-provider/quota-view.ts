import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { Input, matchesKey, replaceControlCharacters, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { QuotaReport } from "./quota-report.ts";
import { QuotaLookupError } from "./quota.ts";

const clean = (text: string) => replaceControlCharacters(stripTerminalSequences(text)).replace(/[\p{Bidi_Control}\u2028\u2029]/gu, "");
const localTime = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

function meter(theme: Theme, remaining: number | undefined, width: number): string {
	if (remaining === undefined || !(remaining >= 0 && remaining <= 100)) return theme.fg("muted", "percentage unknown");
	const color = remaining === 0 ? "error" : remaining <= 20 ? "warning" : "success";
	const cells = Math.max(4, Math.min(14, Math.floor(width / 6)));
	// Keep both endpoints exclusive to actual full and exhausted readings, even after rounding.
	const filled = remaining === 0 ? 0 : remaining === 100 ? cells : Math.max(1, Math.min(cells - 1, Math.round(cells * remaining / 100)));
	const percent = remaining > 0 && remaining < 0.1 ? "<0.1" : remaining > 99.9 && remaining < 100 ? ">99.9" : Math.round(remaining * 10) / 10;
	return theme.fg(color, "█".repeat(filled)) + theme.fg("dim", "░".repeat(cells - filled))
		+ theme.fg(color, ` ${percent}% remaining${remaining === 0 ? " · exhausted" : ""}`);
}

function reportLines(report: QuotaReport, filter: string, width: number, theme: Theme): string[] {
	const query = filter.trim().toLowerCase();
	const lines: string[] = [];
	function add(text: string, indent = 0) {
		const pad = " ".repeat(Math.min(indent, width - 1));
		for (const line of wrapTextWithAnsi(text, width - pad.length)) lines.push(pad + line);
	}
	for (const group of report.groups) {
		const provider = clean(group.provider);
		const match = provider.toLowerCase().includes(query);
		const models = group.models.map(clean).filter(id => match || `${provider}/${id}`.toLowerCase().includes(query));
		if (!match && !models.length) continue;
		if (lines.length) lines.push("");
		add(theme.fg("accent", theme.bold(provider)) + (group.selected ? theme.fg("success", "  · selected") : ""));
		if (group.note) add(theme.fg(group.cards.length ? "accent" : "warning", `↳ ${clean(group.note)}`), 2);
		else if (!group.cards.length) add(theme.fg("warning", "Quota unknown"), 2);
		for (const card of group.cards) {
			add(theme.bold(clean(card.label)), 2);
			if (!card.windows.length) add(theme.fg("muted", "Remaining unknown"), 4);
			for (const window of card.windows) {
				const label = clean(window.label);
				const pad = " ".repeat(width >= 60 ? Math.max(2, 12 - visibleWidth(label)) : 1);
				const reading = label + pad + meter(theme, window.remaining, width);
				const reset = window.resetsAt === undefined ? "reset unknown" : `resets ${localTime.format(window.resetsAt)}`;
				const details = theme.fg("muted", reset) + (window.credits ? theme.fg("warning", "  · credits may apply") : "");
				const gap = visibleWidth(reading) + 2 + visibleWidth(details) <= width - 4 ? "  " : "\n";
				add(reading + gap + details, 4);
			}
		}
		// A long catalog should never push the first reading below the fold.
		if (models.length) add(theme.fg("muted", "Models  ") + models.join(", "), 2);
	}
	if (!lines.length) add(theme.fg("muted", report.groups.length ? "No matching providers or models." : "No quota data available."));
	return lines;
}

export async function openQuotaView(ctx: ExtensionCommandContext, load: (signal: AbortSignal) => Promise<QuotaReport>, initialFilter = ""): Promise<void> {
	const signal = ctx.signal;
	if (signal?.aborted) return;
	await ctx.ui.custom<void>((tui, theme, keys, done) => {
		const controller = new AbortController();
		const input = new Input({ prompt: "/ ", placeholder: "Filter by provider or model", placeholderStyle: text => theme.fg("dim", text) });
		if (initialFilter) input.handleInput(clean(initialFilter).trim());
		let editing = false;
		let report: QuotaReport | undefined;
		let failure: string | undefined;
		let cache: { width: number; lines: string[] } | undefined;
		let offset = 0, page = 1, maxOffset = 0;

		function close() {
			if (controller.signal.aborted) return;
			signal?.removeEventListener("abort", close);
			controller.abort();
			done();
		}
		async function refresh() {
			report = undefined;
			failure = undefined;
			cache = undefined;
			offset = 0;
			tui.requestRender();
			try {
				report = await load(controller.signal);
			} catch (error) {
				failure = error instanceof QuotaLookupError ? clean(error.message) : "Magpie quota lookup failed.";
			}
			if (!controller.signal.aborted) tui.requestRender();
		}
		signal?.addEventListener("abort", close, { once: true });
		void refresh();
		return {
			get focused() { return input.focused; },
			set focused(value: boolean) { input.focused = value; },
			invalidate() { cache = undefined; input.invalidate(); },
			dispose: close,
			handleInput(data: string) {
				if (controller.signal.aborted) return;
				const previous = input.getValue();
				if (keys.matches(data, "tui.select.cancel")) {
					if (!editing) return close();
					editing = false;
					input.setValue("");
				} else if (keys.matches(data, "tui.select.up")) offset--;
				else if (keys.matches(data, "tui.select.down")) offset++;
				else if (keys.matches(data, "tui.select.pageUp")) offset -= page;
				else if (keys.matches(data, "tui.select.pageDown")) offset += page;
				else if (editing) {
					if (keys.matches(data, "tui.select.confirm")) editing = false;
					else input.handleInput(data);
				} else if (matchesKey(data, "/")) editing = true;
				else if (matchesKey(data, "r") && (report || failure !== undefined)) return void refresh();
				else return;
				if (input.getValue() !== previous) {
					input.setValue(clean(input.getValue()));
					cache = undefined;
					offset = 0;
				}
				offset = Math.max(0, Math.min(offset, maxOffset));
				tui.requestRender();
			},
			render(width: number) {
				const inner = Math.max(1, width - 4);
				const height = Math.max(1, Math.floor(tui.terminal.rows * 0.9));
				const filter = input.getValue();
				const search = editing ? input.render(inner) : filter ? [theme.fg("accent", `/ ${filter}`)] : [];
				if (report && cache?.width !== inner) cache = { width: inner, lines: reportLines(report, filter, inner, theme) };
				const lines = cache?.lines ?? wrapTextWithAnsi(theme.fg(failure === undefined ? "muted" : "error", failure ?? "Loading quota…"), inner);
				page = Math.max(1, height - 2 - search.length);
				maxOffset = Math.max(0, lines.length - page);
				offset = Math.min(offset, maxOffset);
				const visible = lines.slice(offset, offset + page);
				const range = maxOffset ? `  ${offset + 1}–${offset + visible.length}/${lines.length}` : "";
				const fetched = report && localTime.format(report.fetchedAt);
				const time = fetched && [` · fetched ${fetched}`, `  ${fetched.slice(-5)}`].find(s => `Magpie quota${range}${s}`.length <= inner);
				const title = theme.fg("accent", "Magpie quota") + theme.fg("muted", range + (time ?? ""));
				const hints = editing ? ["Esc clear  ·  Enter keep", "Esc clear  ↵ keep", "Esc clear"] : [
					"↑↓ PgUp/PgDn scroll  ·  / filter  ·  r refresh  ·  Esc close", "↑↓ PgUp/PgDn  / filter  r refresh  Esc",
					"↑↓  / filter  r refresh  Esc", "↑↓ / find r reload Esc", "↑↓ / r Esc",
				];
				const hint = hints.find(text => visibleWidth(text) <= inner) ?? "Esc";
				const border = (s: string) => theme.fg("border", s);
				function rule(left: string, text: string, right: string) {
					const label = truncateToWidth(text, inner, "…");
					return border(left) + ` ${label} ` + border("─".repeat(inner - visibleWidth(label)) + right);
				}
				return [rule("╭", title, "╮"),
					...[...search, ...visible].map(line => border("│") + ` ${truncateToWidth(line, inner, "…", true)} ` + border("│")),
					rule("╰", theme.fg("muted", hint), "╯"),
				].slice(0, height).map(line => truncateToWidth(line, width, ""));
			},
		};
	}, { overlay: true, overlayOptions: { anchor: "center", width: 96, margin: { left: 1, right: 1 }, maxHeight: "90%" } });
}
