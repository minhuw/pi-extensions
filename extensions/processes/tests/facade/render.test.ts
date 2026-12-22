import type { Theme } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { type EventSummary, MESSAGE_TYPE, OTHER_SESSION_ENTRY } from "../../src/notify.ts";
import { registerRenderers } from "../../src/render.ts";
import { createPi } from "./fakes.ts";

const theme = { fg: (_color: string, text: string) => text } as unknown as Theme;

function setup() {
	const pi = createPi();
	registerRenderers(pi.api);
	const renderer = (register: unknown, type: string) => vi.mocked(register as (type: string, renderer: any) => void).mock.calls.find((call) => call[0] === type)![1];
	const lines = (component: { render(width: number): readonly string[] }) => component.render(200).map((line) => line.trimEnd());
	return {
		message: (details: unknown, expanded = false) => {
			const component = renderer(pi.api.registerMessageRenderer, MESSAGE_TYPE)({ content: "", details }, { expanded }, theme);
			return component && lines(component);
		},
		entry: (data: EventSummary, expanded = false) => lines(renderer(pi.api.registerEntryRenderer, OTHER_SESSION_ENTRY)({ data }, { expanded }, theme)),
	};
}

const event = (text: string, failed?: boolean): EventSummary => ({ type: "exit", process: "build", id: "p_1", startedAt: 1_000, text, ...(failed === undefined ? {} : { failed }) });
const exit = event("[process build] exited with code 1 after 34s; last lines:\n  building\n  Error: boom", true);

describe("process event renderers", () => {
	it("folds a session's own events to one line each, and quotes their output when expanded", () => {
		const { message } = setup();
		const details = { events: [event("[process dev] ready (auto-url) http://127.0.0.1:5173 after 2.1s", false), exit] };
		expect(message(details)).toEqual([
			" ✓ [process dev] ready (auto-url) http://127.0.0.1:5173 after 2.1s",
			" ✗ [process build] exited with code 1 after 34s · 2 lines",
		]);
		expect(message(details, true)).toEqual([
			" ✓ [process dev] ready (auto-url) http://127.0.0.1:5173 after 2.1s",
			" ✗ [process build] exited with code 1 after 34s · 2 lines",
			"   building",
			"   Error: boom",
		]);
	});

	it("folds another session's event the same way and says where it came from", () => {
		const { entry } = setup();
		expect(entry(exit)).toEqual([" ✗ [process build] exited with code 1 after 34s · another session · 2 lines"]);
		expect(entry(exit, true)).toEqual([" ✗ [process build] exited with code 1 after 34s · another session · 2 lines", "   building", "   Error: boom"]);
	});

	it("keeps a matched line's own colon, and leaves events without an outcome unmarked", () => {
		const { message } = setup();
		expect(message({ events: [event("[process dev] wait w_1 (match) matched: listening:", false)] })).toEqual([" ✓ [process dev] wait w_1 (match) matched: listening:"]);
		expect(message({ events: [event("[process dev] error output:\n  ERR x")] })).toEqual([" [process dev] error output · 1 line"]);
	});

	it("leaves a message without details to Pi", () => {
		expect(setup().message(undefined)).toBeUndefined();
	});
});
