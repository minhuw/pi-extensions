import { expect, it } from "vitest";
import type { ExtensionAPI, InputEvent, SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import { commandArgs, recordCommand, subcommandCompletions, usageExtension } from "../usage.ts";

const COMMAND_ENTRY_TYPE = "pi-extensions.command";

const info = (name: string, source: SlashCommandInfo["source"], path?: string): SlashCommandInfo =>
	({ name, source, ...(path ? { sourceInfo: { path, source: "local", scope: "user", origin: "package" } } : {}) }) as SlashCommandInfo;

const COMMANDS = [
	info("review", "prompt", "/home/u/pi-extensions/extensions/quality/prompts/review.md"),
	info("loose", "prompt", "/home/u/.pi/agent/prompts/loose.md"),
	info("bare", "prompt"),
	info("skill:herder", "skill", "/home/u/pi-extensions/extensions/herder/skills/herder/SKILL.md"),
	info("pika", "extension", "/home/u/pi-extensions/extensions/pika/index.ts"),
];

/** The input handler usage registers and the entries it appends, without a pi runtime. */
function hook(commands: SlashCommandInfo[] = COMMANDS) {
	const entries: Array<{ type: string; data: unknown }> = [];
	let handler: ((event: InputEvent) => unknown) | undefined;
	usageExtension({
		on: (event: string, fn: (event: InputEvent) => unknown) => { if (event === "input") handler = fn; },
		getCommands: () => commands,
		appendEntry: (type: string, data: unknown) => { entries.push({ type, data }); },
	} as unknown as ExtensionAPI);
	const input = (text: string, source: InputEvent["source"] = "interactive") => handler!({ type: "input", text, source });
	return { entries, input };
}

it("records a prompt template with the extension that ships it", () => {
	const { entries, input } = hook();
	expect(input("/review the parser")).toBeUndefined();
	expect(input("/loose", "rpc")).toBeUndefined();
	expect(input("/bare")).toBeUndefined();
	expect(entries).toEqual([
		{ type: COMMAND_ENTRY_TYPE, data: { command: "review", kind: "template", extension: "quality" } },
		{ type: COMMAND_ENTRY_TYPE, data: { command: "loose", kind: "template" } },
		{ type: COMMAND_ENTRY_TYPE, data: { command: "bare", kind: "template" } },
	]);
});

it("records a skill by its name without the skill: prefix", () => {
	const { entries, input } = hook();
	expect(input("/skill:herder start a run")).toBeUndefined();
	expect(entries).toEqual([{ type: COMMAND_ENTRY_TYPE, data: { command: "herder", kind: "skill", extension: "herder" } }]);
});

it("ignores unknown slash text, plain text, and extension commands", () => {
	const { entries, input } = hook();
	for (const text of ["/nope", "/skill:missing", "/", " /review", "please /review this", "", "/pika status"]) expect(input(text)).toBeUndefined();
	expect(entries).toEqual([]);
});

it("ignores input that an extension sent", () => {
	const { entries, input } = hook();
	expect(input("/review", "extension")).toBeUndefined();
	expect(input("/skill:herder", "extension")).toBeUndefined();
	expect(entries).toEqual([]);
});

it("never throws when the command list cannot be read", () => {
	const { entries, input } = hook(null as never);
	expect(input("/review")).toBeUndefined();
	expect(entries).toEqual([]);
});

it("offers matching subcommands except one typed in full", () => {
	const names = ["status", "login", "logout", "project"];
	expect(subcommandCompletions(names, "lo")).toEqual([{ value: "login", label: "login" }, { value: "logout", label: "logout" }]);
	expect(subcommandCompletions(names, "login")).toBeNull();
	expect(subcommandCompletions(names, "x")).toBeNull();
});

it("splits command arguments on whitespace", () => {
	expect(commandArgs("  status   login  url ")).toEqual(["status", "login", "url"]);
	expect(commandArgs("   ")).toEqual([]);
});

it("records an extension command entry", () => {
	const entries: Array<{ type: string; data: unknown }> = [];
	recordCommand({ appendEntry: (type: string, data: unknown) => { entries.push({ type, data }); } } as unknown as ExtensionAPI, "pika");
	expect(entries).toEqual([{ type: COMMAND_ENTRY_TYPE, data: { command: "pika", kind: "extension", extension: "pika" } }]);
});

it("takes the directory after the last extensions segment", () => {
	for (const [path, extension] of [
		["/a/extensions/writer/prompts/x.md", "writer"],
		["C:\\a\\extensions\\quality\\prompts\\x.md", "quality"],
		["/a/node_modules/pkg/extensions/goal/index.ts", "goal"],
		["/home/u/.pi/agent/extensions/file.ts", undefined],
		["/a/pi-extensions/prompts/x.md", undefined],
		[undefined, undefined],
	] as const) {
		const { entries, input } = hook([info("probe", "prompt", path)]);
		expect(input("/probe")).toBeUndefined();
		expect(entries).toEqual([{ type: COMMAND_ENTRY_TYPE, data: { command: "probe", kind: "template", ...(extension ? { extension } : {}) } }]);
	}
});
