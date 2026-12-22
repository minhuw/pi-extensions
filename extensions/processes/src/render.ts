// How the transcript shows process events: one line each, and the output an event quotes only when expanded.
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { type EventSummary, MESSAGE_TYPE, OTHER_SESSION_ENTRY, type ProcessEventDetails } from "./notify.ts";

function eventText(event: EventSummary, expanded: boolean, theme: Theme, origin = ""): string {
	const [first = "", ...output] = event.text.split("\n");
	const mark = event.failed === undefined ? "" : event.failed ? `${theme.fg("error", "✗")} ` : `${theme.fg("success", "✓")} `;
	const head = output.length > 0 ? first.replace(/(; last lines)?:$/, "") : first;
	const size = output.length > 0 ? ` · ${output.length} ${output.length === 1 ? "line" : "lines"}` : "";
	const line = `${mark}${theme.fg("muted", head)}${theme.fg("dim", `${origin}${size}`)}`;
	return expanded && output.length > 0 ? `${line}\n${theme.fg("muted", output.join("\n"))}` : line;
}

export function registerRenderers(pi: ExtensionAPI): void {
	pi.registerMessageRenderer<ProcessEventDetails>(MESSAGE_TYPE, (message, { expanded }, theme) => {
		const events = message.details?.events;
		if (!events) return undefined;
		return new Text(events.map((event) => eventText(event, expanded, theme)).join("\n"), 1, 0);
	});
	pi.registerEntryRenderer<EventSummary>(OTHER_SESSION_ENTRY, (entry, { expanded }, theme) =>
		entry.data && new Text(eventText(entry.data, expanded, theme, " · another session"), 1, 0));
}
