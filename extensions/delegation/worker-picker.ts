import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { fuzzyFilter, Input, Key, matchesKey, replaceControlCharacters, stripTerminalSequences, truncateToWidth } from "@earendil-works/pi-tui";
import type { ForemanPool } from "../session-modes.ts";

type Worker = ForemanPool["workers"][number];
type Choice = { worker: Worker; route: string; name: string; unavailable?: boolean };

const clean = (text: string) => replaceControlCharacters(stripTerminalSequences(text));
const key = ({ provider, modelId }: Worker) => JSON.stringify([provider, modelId]);

function choice(worker: Worker, name = ""): Choice {
	const { provider, modelId } = worker;
	// A slash in the provider would otherwise make two different routes look identical.
	const route = provider.includes("/") ? `[${provider}] ${modelId}` : `${provider}/${modelId}`;
	return { worker, route: clean(route), name: name === modelId ? "" : clean(name) };
}

export async function pickForemanWorkers(ctx: ExtensionCommandContext, saved?: ForemanPool): Promise<ForemanPool | undefined> {
	const catalog = new Map<string, Choice>();
	for (const { provider, id, name } of ctx.modelRegistry.getAvailable()) {
		if (!provider || !id || /[\s\p{Cc}]/u.test(provider + id)) continue;
		const worker = { provider, modelId: id };
		catalog.set(key(worker), choice(worker, name));
	}
	if (!catalog.size) throw new Error("No worker models available. Use /login to configure a provider.");

	const selected = (saved?.workers ?? []).map(worker => catalog.get(key(worker)) ?? { ...choice(worker), unavailable: true });
	const choices = [...selected, ...[...catalog.values()].filter(item => !selected.includes(item))];
	return ctx.ui.custom<ForemanPool | undefined>((tui, theme, kb, done) => {
		const filter = new Input({ placeholder: "Type to filter by route or name", placeholderStyle: text => theme.fg("dim", text) });
		let shown = choices;
		let cursor = 0;
		function search() {
			shown = fuzzyFilter(choices, filter.getValue(), item => `${item.route} ${item.name}`);
			cursor = 0;
		}

		return {
			get focused() { return filter.focused; },
			set focused(value: boolean) { filter.focused = value; },
			invalidate() { filter.invalidate(); },
			handleInput(data: string) {
				if (kb.matches(data, "tui.select.cancel")) return done(undefined);
				if (kb.matches(data, "tui.select.confirm")) {
					const missing = selected.find(item => item.unavailable);
					if (missing) {
						filter.setValue("");
						search();
						cursor = shown.indexOf(missing);
					} else if (selected.length) {
						return done({ workers: selected.map(item => item.worker), thinking: saved?.thinking });
					}
				} else if (matchesKey(data, Key.space)) {
					const item = shown[cursor];
					if (!item) return;
					const index = selected.indexOf(item);
					if (index < 0) selected.push(item);
					else selected.splice(index, 1);
					if (item.unavailable) {
						choices.splice(choices.indexOf(item), 1);
						search();
					}
				} else if (kb.matches(data, "tui.select.up")) {
					cursor = cursor > 0 ? cursor - 1 : Math.max(0, shown.length - 1);
				} else if (kb.matches(data, "tui.select.down")) {
					cursor = cursor + 1 < shown.length ? cursor + 1 : 0;
				} else {
					const previous = filter.getValue();
					filter.handleInput(data);
					if (filter.getValue() !== previous) {
						filter.setValue(clean(filter.getValue()));
						search();
					}
				}
				tui.requestRender();
			},
			render(width: number) {
				const lines = [theme.fg("accent", `Foreman workers · ${selected.length} selected`), ...filter.render(width)];
				const limit = Math.max(1, Math.min(8, tui.terminal.rows - 10));
				const first = Math.max(0, Math.min(cursor - Math.floor(limit / 2), shown.length - limit));
				for (const item of shown.slice(first, first + limit)) {
					const active = item === shown[cursor];
					const index = selected.indexOf(item);
					const prefix = `${active ? "→" : " "} ${index < 0 ? "· " : `#${index + 1}`} `;
					const color = item.unavailable ? "warning" : active ? "accent" : index < 0 ? "text" : "success";
					lines.push(theme.fg(color, prefix + (item.unavailable ? "unavailable · " : "") + item.route)
						+ (item.name ? theme.fg("muted", `  ${item.name}`) : ""));
				}
				if (!shown.length) lines.push(theme.fg("muted", "  No matching models"));
				if (shown.length > limit) lines.push(theme.fg("dim", `  (${cursor + 1}/${shown.length})`));
				// Keep later slot numbers visible when a long route would fill the summary.
				const routeWidth = Math.max(10, Math.floor((width + 3) / Math.max(1, selected.length)) - 6);
				const summary = selected.map((item, i) => `#${i + 1} ${truncateToWidth(item.route, routeWidth, "…")}`).join(" · ");
				lines.push(theme.fg("muted", summary || "Select at least one worker with Space"));
				const missing = selected.findIndex(item => item.unavailable);
				if (missing >= 0) lines.push(theme.fg("warning", `Remove unavailable #${missing + 1} with Space`));
				else lines.push(theme.fg("dim", width < 41 ? "#1 default · Re-add last" : "#1 default · Remove and re-add to reorder"));
				const controls = width < 57 ? ["↑↓ move · Space toggle", "Enter enable · Esc cancel"]
					: ["↑↓ move · Space toggle · Enter save & enable · Esc cancel"];
				for (const hint of controls) lines.push(theme.fg("dim", hint));
				return lines.map(line => truncateToWidth(line, width, "…"));
			},
		};
	}, { blocked: { kind: "question", message: "Choose Foreman workers" } });
}
