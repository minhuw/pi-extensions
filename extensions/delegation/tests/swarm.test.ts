// Swarm mode in real Pi sessions on the faux provider, with real session files, asserting on what the provider receives.
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parseTestScript } from "../../../tests/support/manifest.ts";
import { formatBoard, swarmBoards, type SwarmBoard, type SwarmCard } from "../board.ts";
// Test-only import of the real publisher, so `/swarm` is pinned against the hook Subagents actually publishes.
// Extensions never import each other at runtime.
import { claimSession } from "../../subagents/src/session-override-hook.js";
import {
	afterPrompt,
	captureRequest,
	createDelegationSandbox,
	createDelegationSession,
	SESSION_MODES,
	textOf,
	type CapturedRequest,
	type DelegationSandbox,
	type SessionModesRegistry,
} from "./support/session-harness.ts";

const SESSION_LINK = "pi-extensions.session-link";
const STATUS = "🐝 swarm";
const ON_MESSAGE = "Swarm mode 🐝 is on: the user explicitly opts in to background agents, so this session stays free to answer them and other pi sessions that message it through pika relay, which reach it only between turns. "
	+ "Work as the coordinator: run each development task that needs more than a few quick tool calls or a long command (implementation, tests, builds, benchmarks, broad research) in background agents (Agent with run_in_background: true; worker for changes and verification, recon for research), "
	+ "split into independent pieces launched together in one message, each with a self-contained prompt or inherit_context: true that names the files it owns, the files it must not touch, and the command that shows it is done. "
	+ "Track the pieces on swarm_board when it is available; agents read it and post their progress and blockers there. "
	+ 'Give concurrent writers isolation: "worktree" when their files could overlap, and apply the branches they report. '
	+ "Then end your turn at once, telling the user what is running; do not wait, sleep, or poll. An agent's completion notification starts a new turn. "
	+ "Between them, answer the user and relay messages yourself, use steer_subagent to redirect a running agent and get_subagent_result for its details. "
	+ "Keep direct tools for answers, short lookups, and small edits. Check agents' changes before reporting them. This overrides more conservative subagent guidance.";
const OFF_MESSAGE = "Swarm mode is off. Ignore earlier swarm mode instructions: long tasks no longer have to run in background agents, and the standard subagent guidance applies unless another mode says otherwise.";
const SECTION = `<swarm>\n${ON_MESSAGE} A later swarm mode message overrides this.\n</swarm>`;
const ON_NOTE = "Swarm mode 🐝 on: the model runs long tasks in background agents and ends its turns, so it answers you and relay messages meanwhile. Takes effect with the next prompt; usage may increase.";
const OFF_NOTE = "Swarm mode off. Takes effect with the next prompt.";
const USAGE = "Usage: /swarm [on | off | status | board [clear] | default [on | off] | model | [<agent>] <provider/model> [thinking] | [<agent>] inherit [thinking]]";
const INELIGIBLE = "/swarm works only in top-level TUI and RPC sessions.";
const INHERITED = "This session's agents inherit their model and thinking level.";
const HOOK_ABSENT = "Subagents is not active in this process, so /swarm cannot bind the model this session's agents run on.";
const HOOK_ABSENT_SHOW = "Subagents is not active in this process, so /swarm cannot show what this session's agents run on.";

/** The session modes registry as Relay reads it, created by whoever reads it first. */
const sessionModes = () => {
	const shared = globalThis as Record<symbol, unknown>;
	return (shared[SESSION_MODES] ??= { modes: new Map(), listeners: new Set() }) as SessionModesRegistry;
};
/** Record the session ids the registry's listeners are called with. */
const listen = () => {
	const calls: string[] = [];
	sessionModes().listeners.add((sessionId) => { calls.push(sessionId); });
	return calls;
};

const swarmMessages = (request: CapturedRequest) => request.conversation.map(textOf).filter((text) => text.startsWith("Swarm mode"));
const expectUntouched = (request: CapturedRequest) => {
	expect(request.system).not.toContain("<swarm>");
	expect(swarmMessages(request)).toEqual([]);
};
/**
 * The system prompt is unchanged, and `later` starts with every conversation message of `earlier`, byte for byte.
 * `toolsAdded` names the tools of the one system message Pi appends when a session gains tools, as one that predates the
 * extension gains `swarm_board`: it follows the cached prefix and carries no prompt text.
 */
const expectSamePrefix = (later: CapturedRequest, earlier: CapturedRequest, toolsAdded?: string[]) => {
	expect(later.system).toBe(earlier.system);
	expect(JSON.stringify(later.systems.slice(0, earlier.systems.length))).toBe(JSON.stringify(earlier.systems));
	const added = later.systems.slice(earlier.systems.length).map(({ role, content, sections, toolsAdded: tools, toolsRemoved }) => ({ role, content, sections, toolsAdded: tools?.map(({ name }) => name), toolsRemoved }));
	expect(added).toEqual(toolsAdded ? [{ role: "system", content: "", sections: undefined, toolsAdded, toolsRemoved: undefined }] : []);
	expect(JSON.stringify(later.conversation.slice(0, earlier.conversation.length))).toBe(JSON.stringify(earlier.conversation));
};

let sandbox: DelegationSandbox;
const configPath = () => join(sandbox.agentDir, "swarm.json");
const newManager = (options?: { parentSession?: string }) => SessionManager.create(sandbox.cwd, sandbox.sessionDir, options);
/** Set the default for fresh sessions in `<agentDir>/swarm.json`, as `/swarm default` does. */
const setDefault = (on: boolean) => writeFile(configPath(), `${JSON.stringify({ default: on })}\n`);

beforeEach(async () => {
	sandbox = await createDelegationSandbox("pi-swarm-");
	// Most suites drive the switch from off; "the default" covers fresh sessions, which start on without this file.
	await setDefault(false);
});

afterEach(async () => {
	await sandbox.cleanup();
});

async function start(options: { sessionManager?: SessionManager; mode?: ExtensionContext["mode"]; extension?: boolean; register?: (pi: ExtensionAPI) => void; bindAsChild?: boolean } = {}) {
	const base = await createDelegationSession({
		sandbox,
		sessionManager: options.sessionManager ?? newManager(),
		api: "swarm-test-api",
		provider: "swarm-test",
		loadExtension: options.extension !== false,
		extensionFactories: options.register ? [options.register] : undefined,
		mode: options.mode,
		bindAsChild: options.bindAsChild,
		ui: "recording",
		defaultResponses: 40,
	});
	return {
		runtime: base.runtime,
		faux: base.faux,
		requests: base.requests,
		errors: base.errors,
		notes: base.ui.notes,
		statuses: base.ui.statuses,
		control: base.ui.control,
		context: base.ui.context,
		get session() { return base.session; },
		get status() { return base.ui.statuses.get("swarm"); },
		get sessionId() { return base.sessionId; },
		/** The modes the registry holds for the session. */
		get modes() { return [...sessionModes().modes.get(base.sessionId) ?? []]; },
		get lastNote() { return base.ui.notes.at(-1); },
		/** Run one prompt and return the request it made. */
		async run(prompt: string) {
			const before = base.requests.length;
			await base.session.prompt(prompt);
			expect(base.requests.length).toBe(before + 1);
			return base.requests.at(-1)!;
		},
		command: (text: string) => base.session.prompt(text),
		/** The session's `swarm` entries on the current branch. */
		entries: () => base.session.sessionManager.getBranch().flatMap((entry) => entry.type === "custom" && entry.customType === "swarm" ? [entry.data] : []),
		hiddenMessages: () => base.session.sessionManager.getBranch().flatMap((entry) => entry.type === "custom_message" && entry.customType === "swarm" ? [entry] : []),
		dispose: base.dispose,
	};
}
type Harness = Awaited<ReturnType<typeof start>>;

/** Close the session, as quitting Pi does. */
async function close(h: Harness) {
	await h.dispose();
}

/** Close the session and open its file again, as a new Pi process would. */
async function reopen(h: Harness, mode?: ExtensionContext["mode"]) {
	const file = h.session.sessionFile!;
	await close(h);
	return start({ sessionManager: SessionManager.open(file, sandbox.sessionDir), mode });
}

/** The latest user message on the branch. */
const lastPrompt = (h: Harness) => h.session.sessionManager.getBranch().filter((entry) => entry.type === "message" && entry.message.role === "user").at(-1)!;

/** Take `buildSessionProjection` away from the extensions' `ctx.sessionManager`, as in Pi 1.3 and 1.4. Pi keeps its own reference. */
function withoutProjection(h: Harness) {
	const runner = h.session.extensionRunner as unknown as { sessionManager: SessionManager };
	runner.sessionManager = new Proxy(runner.sessionManager, {
		get: (target, property) => {
			if (property === "buildSessionProjection") return undefined;
			const value: unknown = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
		has: (target, property) => property !== "buildSessionProjection" && Reflect.has(target, property),
	});
}

/** Answer the next requests with `reply`, called while the request is in flight. */
const script = (h: Harness, reply: (call: number) => ReturnType<FauxResponseFactory>) => {
	let call = 0;
	const step: FauxResponseFactory = ({ messages }) => {
		h.requests.push(captureRequest(messages));
		return reply(++call);
	};
	h.faux.setResponses(Array.from({ length: 10 }, () => step));
};
const duringNextRequest = (h: Harness, command: string) => script(h, async (call) => {
	if (call === 1) await h.command(command);
	return fauxAssistantMessage("ok");
});

describe("with the default switched off", () => {
	it("sends no section and no message, and shows no status", async () => {
		const h = await start();
		expect(h.status).toBeUndefined();
		expectUntouched(await h.run("one"));
		expectUntouched(await h.run("two"));
		expect(h.entries()).toEqual([{ base: false }]);
		expect(h.hiddenMessages()).toEqual([]);
		expect(h.status).toBeUndefined();
		expect(h.errors).toEqual([]);
	});
});

describe("the default", () => {
	it.each([
		["with no swarm.json", async () => { await rm(configPath()); }],
		["with swarm.json on", () => setDefault(true)],
		["with an invalid swarm.json", () => writeFile(configPath(), "{\"default\": \"yes\"}\n")],
	] as const)("puts swarm mode in a section of a fresh session %s, and shows it before the first run", async (_name, configure) => {
		await configure();
		const h = await start();
		expect(h.status).toBe(STATUS);
		expect(h.modes).toEqual(["swarm"]);
		const first = await h.run("one");
		expect(first.system).toContain(SECTION);
		expect(swarmMessages(first)).toEqual([]);
		expect(h.entries()).toEqual([{ base: true }]);
		const second = await h.run("two");
		expectSamePrefix(second, first);
		expect(swarmMessages(second)).toEqual([]);
		expect(h.hiddenMessages()).toEqual([]);
		expect(h.errors).toEqual([]);
	});

	it("lets a fresh session switch off before its first run, with no section", async () => {
		await rm(configPath());
		const h = await start();
		await h.command("/swarm off");
		expect(h.lastNote).toEqual({ message: OFF_NOTE, type: "info" });
		expect(h.status).toBeUndefined();
		expectUntouched(await h.run("one"));
		expect(h.entries()).toEqual([{ active: false }, { base: false }]);
	});

	it("shows and sets the default in swarm.json, and a fresh session follows it until its first run", async () => {
		await rm(configPath());
		const h = await start();
		await h.command("/swarm default");
		expect(h.lastNote).toEqual({ message: "Default for new sessions: on.", type: "info" });
		await expect(readFile(configPath(), "utf8")).rejects.toMatchObject({ code: "ENOENT" });

		await h.command("/swarm default off");
		expect(h.lastNote).toEqual({ message: "Default for new sessions: off. Sessions that have had a first run keep their swarm setting.", type: "info" });
		expect(JSON.parse(await readFile(configPath(), "utf8"))).toEqual({ default: false });
		expect(h.status).toBeUndefined();
		expect(h.modes).toEqual([]);
		await h.command("/swarm default");
		expect(h.lastNote).toEqual({ message: "Default for new sessions: off.", type: "info" });
		expectUntouched(await h.run("one"));
		expect(h.entries()).toEqual([{ base: false }]);

		// The started session keeps its setting; the next fresh one follows the new default.
		await h.command("/swarm default on");
		expect(JSON.parse(await readFile(configPath(), "utf8"))).toEqual({ default: true });
		expect(h.status).toBeUndefined();
		expectUntouched(await h.run("two"));
		const next = await start();
		expect(next.status).toBe(STATUS);
		expect((await next.run("one")).system).toContain(SECTION);

		await next.command("/swarm default maybe");
		expect(next.lastNote).toEqual({ message: USAGE, type: "warning" });
		expect(JSON.parse(await readFile(configPath(), "utf8"))).toEqual({ default: true });
		expect(h.errors).toEqual([]);
	});

	it("starts a fresh session off after /swarm default off in another session", async () => {
		await rm(configPath());
		const h = await start();
		await h.command("/swarm default off");
		const next = await start();
		expect(next.status).toBeUndefined();
		expectUntouched(await next.run("one"));
		expect(next.entries()).toEqual([{ base: false }]);
	});

	it("warns about an invalid swarm.json when showing the default", async () => {
		await writeFile(configPath(), "not json\n");
		const h = await start();
		await h.command("/swarm default");
		expect(h.notes.slice(-2)).toEqual([
			{ message: `Ignoring ${configPath()}: expected { "default": true } or { "default": false }. Using on.`, type: "warning" },
			{ message: "Default for new sessions: on.", type: "info" },
		]);
	});

	it("leaves a session with earlier conversation off, and ignores old boom and alwayson entries", async () => {
		await rm(configPath());
		const manager = newManager();
		manager.appendCustomEntry("boom", { base: true });
		manager.appendCustomEntry("alwayson", { active: true });
		const old = await start({ sessionManager: manager, extension: false });
		const before = await old.run("old");
		const h = await reopen(old);
		expect(h.status).toBeUndefined();
		expect(h.modes).toEqual([]);
		const first = await h.run("one");
		expectSamePrefix(first, before, ["swarm_board"]);
		expectUntouched(first);
		expect(h.entries()).toEqual([{ base: false }]);
		expect(h.status).toBeUndefined();
	});
});

describe("from the session's start", () => {
	it.each(["tui", "rpc"] as const)("puts swarm mode in a section when /swarm on comes before the first run in %s mode", async (mode) => {
		const h = await start({ mode });
		await h.command("/swarm on");
		expect(h.lastNote).toEqual({ message: ON_NOTE, type: "info" });
		expect(h.status).toBe(STATUS);
		const first = await h.run("one");
		expect(first.system).toContain(SECTION);
		expect(swarmMessages(first)).toEqual([]);
		expect(h.entries()).toEqual([{ active: true }, { base: true }]);
		const second = await h.run("two");
		expectSamePrefix(second, first);
		expect(swarmMessages(second)).toEqual([]);
		expect(h.hiddenMessages()).toEqual([]);
		expect(h.status).toBe(STATUS);
		expect(h.errors).toEqual([]);
	});

	it("keeps the section when switched off, sends the off message once, and the on message once on return", async () => {
		const h = await start();
		await h.command("/swarm on");
		const first = await h.run("one");
		await h.command("/swarm off");
		expect(h.lastNote).toEqual({ message: OFF_NOTE, type: "info" });
		expect(h.status).toBeUndefined();
		const off = await h.run("two");
		expectSamePrefix(off, first);
		expect(afterPrompt(off, "two")).toEqual([OFF_MESSAGE]);
		const stillOff = await h.run("three");
		expectSamePrefix(stillOff, off);
		expect(afterPrompt(stillOff, "three")).toEqual([]);
		expect(swarmMessages(stillOff)).toEqual([OFF_MESSAGE]);
		expect(stillOff.system).toContain(SECTION);

		await h.command("/swarm on");
		expect(h.status).toBe(STATUS);
		const on = await h.run("four");
		expectSamePrefix(on, stillOff);
		expect(afterPrompt(on, "four")).toEqual([ON_MESSAGE]);
		expect(afterPrompt(await h.run("five"), "five")).toEqual([]);
		expect(h.entries()).toEqual([{ active: true }, { base: true }, { active: false }, { active: true }]);
		expect(h.hiddenMessages().map((entry) => entry.content)).toEqual([OFF_MESSAGE, ON_MESSAGE]);
	});

	it("sends the off message again once after a real compaction drops it, and nothing for a return the section states", async () => {
		const h = await start();
		await h.command("/swarm on");
		await h.run("one");
		await h.command("/swarm off");
		expect(afterPrompt(await h.run("two"), "two")).toEqual([OFF_MESSAGE]);
		await h.session.compact();
		const after = await h.run("three");
		expect(after.system).toContain(SECTION);
		expect(afterPrompt(after, "three")).toEqual([OFF_MESSAGE]);
		expect(swarmMessages(after)).toEqual([OFF_MESSAGE]);
		const next = await h.run("four");
		expectSamePrefix(next, after);
		expect(afterPrompt(next, "four")).toEqual([]);

		// The compaction drops the off message, so the model sees only the section, which says swarm mode is on.
		await h.session.compact();
		await h.command("/swarm on");
		const on = await h.run("five");
		expect(on.system).toContain(SECTION);
		expect(swarmMessages(on)).toEqual([]);
		expect(swarmMessages(await h.run("six"))).toEqual([]);
		expect(h.hiddenMessages().map((entry) => entry.content)).toEqual([OFF_MESSAGE, OFF_MESSAGE]);
		expect(h.errors).toEqual([]);
	});
});

describe("mid-session", () => {
	it("keeps the system prompt and sends a hidden on message once, after the prompt of the next run", async () => {
		const h = await start();
		const before = await h.run("one");
		await h.command("/swarm on");
		expect(h.status).toBe(STATUS);
		const on = await h.run("two");
		expectSamePrefix(on, before);
		expect(on.system).not.toContain("<swarm>");
		expect(afterPrompt(on, "two")).toEqual([ON_MESSAGE]);
		const again = await h.run("three");
		expectSamePrefix(again, on);
		expect(afterPrompt(again, "three")).toEqual([]);
		expect(swarmMessages(again)).toEqual([ON_MESSAGE]);
		const later = await h.run("four");
		expectSamePrefix(later, again);
		expect(swarmMessages(later)).toEqual([ON_MESSAGE]);
		expect(h.hiddenMessages().map((entry) => entry.display)).toEqual([false]);
		expect(h.entries()).toEqual([{ base: false }, { active: true }]);
	});

	it("sends one off message after a mid-session on, and none later", async () => {
		const h = await start();
		await h.run("one");
		await h.command("/swarm on");
		const on = await h.run("two");
		await h.command("/swarm off");
		expect(h.status).toBeUndefined();
		const off = await h.run("three");
		expectSamePrefix(off, on);
		expect(afterPrompt(off, "three")).toEqual([OFF_MESSAGE]);
		expect(afterPrompt(await h.run("four"), "four")).toEqual([]);
		expect(afterPrompt(await h.run("five"), "five")).toEqual([]);
		expect(h.hiddenMessages().map((entry) => entry.display)).toEqual([false, false]);
	});

	it("adds the message to runs started by a custom message", async () => {
		const h = await start();
		await h.run("one");
		await h.command("/swarm on");
		await h.session.sendCustomMessage({ customType: "other", content: "nudge", display: true }, { triggerTurn: true });
		await h.session.waitForIdle();
		expect(afterPrompt(h.requests.at(-1)!, "nudge")).toEqual([ON_MESSAGE]);
	});

	it("sends the message again once after a real compaction drops it", async () => {
		const h = await start();
		const before = await h.run("one");
		await h.command("/swarm on");
		expect(afterPrompt(await h.run("two"), "two")).toEqual([ON_MESSAGE]);
		expect(afterPrompt(await h.run("three"), "three")).toEqual([]);
		await h.session.compact();
		expect(h.session.sessionManager.getBranch().some((entry) => entry.type === "compaction")).toBe(true);
		const after = await h.run("four");
		expect(after.system).toBe(before.system);
		expect(afterPrompt(after, "four")).toEqual([ON_MESSAGE]);
		expect(swarmMessages(after)).toEqual([ON_MESSAGE]);
		const next = await h.run("five");
		expectSamePrefix(next, after);
		expect(afterPrompt(next, "five")).toEqual([]);
		expect(swarmMessages(next)).toEqual([ON_MESSAGE]);
		expect(h.hiddenMessages()).toHaveLength(2);
		expect(h.errors).toEqual([]);
	});

	// A compaction keeps the entries from its `firstKeptEntryId` on, so the message is gone only when they start after it.
	it.each([
		["sends nothing after a real compaction that keeps the message", 0, []],
		["sends the message again after a real compaction that keeps only the entries after it", 1, [ON_MESSAGE]],
	] as const)("%s", async (_name, offset, expected) => {
		const h = await start({
			register: (pi) => {
				pi.on("session_before_compact", (event) => {
					const message = event.branchEntries.findIndex((entry) => entry.type === "custom_message" && entry.customType === "swarm");
					expect(message).toBeGreaterThanOrEqual(0);
					const firstKeptEntryId = event.branchEntries[message + offset]!.id;
					return { compaction: { summary: "summary", firstKeptEntryId, tokensBefore: event.preparation.tokensBefore } };
				});
			},
		});
		await h.run("one");
		await h.command("/swarm on");
		await h.run("two");
		await h.session.compact();
		const after = await h.run("three");
		expect(afterPrompt(after, "three")).toEqual(expected);
		expect(swarmMessages(after)).toEqual([ON_MESSAGE]);
		expect(afterPrompt(await h.run("four"), "four")).toEqual([]);
		expect(h.errors).toEqual([]);
	});
});

describe("the command", () => {
	it("toggles with no argument", async () => {
		const h = await start();
		await h.command("/swarm");
		expect(h.lastNote).toEqual({ message: ON_NOTE, type: "info" });
		expect(h.status).toBe(STATUS);
		await h.command("/swarm");
		expect(h.lastNote).toEqual({ message: OFF_NOTE, type: "info" });
		expect(h.status).toBeUndefined();
		expect(h.entries()).toEqual([{ active: true }, { active: false }]);
	});

	it("writes nothing when the mode is already as asked", async () => {
		const h = await start();
		await h.command("/swarm off");
		expect(h.lastNote).toEqual({ message: "Swarm mode is already off.", type: "info" });
		expect(h.entries()).toEqual([]);
		await h.command("/swarm on");
		await h.command("/swarm on");
		expect(h.lastNote).toEqual({ message: "Swarm mode 🐝 is already on.", type: "info" });
		expect(h.status).toBe(STATUS);
		expect(h.entries()).toEqual([{ active: true }]);
	});

	it("reports the mode with status and writes nothing", async () => {
		const h = await start();
		await h.command("/swarm status");
		expect(h.notes.slice(-2)).toEqual([
			{ message: "Swarm mode is off.", type: "info" },
			{ message: HOOK_ABSENT_SHOW, type: "warning" },
		]);
		await h.command("/swarm on");
		await h.command("/swarm status");
		expect(h.notes.at(-2)).toEqual({ message: "Swarm mode 🐝 is on.", type: "info" });
		expect(h.entries()).toEqual([{ active: true }]);
		expect(h.status).toBe(STATUS);
	});

	it("warns with the usage about an unknown argument and writes nothing", async () => {
		const h = await start();
		await h.command("/swarm maybe");
		expect(h.lastNote).toEqual({ message: USAGE, type: "warning" });
		expect(h.entries()).toEqual([]);
		expect(h.status).toBeUndefined();
		await h.command("/swarm   ON  ");
		expect(h.lastNote).toEqual({ message: ON_NOTE, type: "info" });
		await h.command("/swarm on please");
		expect(h.lastNote).toEqual({ message: USAGE, type: "warning" });
		expect(h.entries()).toEqual([{ active: true }]);
		expect(h.status).toBe(STATUS);
	});
});

describe("switches during a run", () => {
	it("applies a switch made during a run to the next run", async () => {
		const h = await start();
		await h.run("one");
		duringNextRequest(h, "/swarm on");
		const during = await h.run("two");
		expect(afterPrompt(during, "two")).toEqual([]);
		expect(h.status).toBe(STATUS);
		const next = await h.run("three");
		expectSamePrefix(next, during);
		expect(afterPrompt(next, "three")).toEqual([ON_MESSAGE]);
		expect(afterPrompt(await h.run("four"), "four")).toEqual([]);
	});

	it("sends the off message once when it is used during a run that carries the on message", async () => {
		const h = await start();
		await h.run("one");
		await h.command("/swarm on");
		duringNextRequest(h, "/swarm off");
		expect(afterPrompt(await h.run("two"), "two")).toEqual([ON_MESSAGE]);
		expect(h.status).toBeUndefined();
		expect(afterPrompt(await h.run("three"), "three")).toEqual([OFF_MESSAGE]);
		expect(afterPrompt(await h.run("four"), "four")).toEqual([]);
	});

	// The extension registered after the delegation extension runs its handler between swarm's return and the hidden message reaching the branch.
	it("sends the off message when it is used while a run carrying the on message is starting", async () => {
		let whileStarting: (() => Promise<void>) | undefined;
		const h = await start({ register: (pi) => { pi.on("before_agent_start", async () => { await whileStarting?.(); }); } });
		await h.run("one");
		await h.command("/swarm on");
		whileStarting = async () => {
			whileStarting = undefined;
			await h.command("/swarm off");
		};
		expect(afterPrompt(await h.run("two"), "two")).toEqual([ON_MESSAGE]);
		expect(h.status).toBeUndefined();
		expect(afterPrompt(await h.run("three"), "three")).toEqual([OFF_MESSAGE]);
		expect(afterPrompt(await h.run("four"), "four")).toEqual([]);
	});
});

describe("sessions that predate the extension", () => {
	it("sends the on message once and adds no section when /swarm on comes before the first run with the extension", async () => {
		const old = await start({ extension: false });
		const before = await old.run("old");
		const h = await reopen(old);
		expect(h.status).toBeUndefined();
		await h.command("/swarm on");
		expect(h.status).toBe(STATUS);
		const first = await h.run("one");
		expectSamePrefix(first, before, ["swarm_board"]);
		expect(first.system).not.toContain("<swarm>");
		expect(afterPrompt(first, "one")).toEqual([ON_MESSAGE]);
		expect(h.entries()).toEqual([{ active: true }, { base: false }]);
		const second = await h.run("two");
		expectSamePrefix(second, first);
		expect(afterPrompt(second, "two")).toEqual([]);
		expect(swarmMessages(second)).toEqual([ON_MESSAGE]);
	});
});

describe("in Pi 1.3 and 1.4, without a session projection", () => {
	it("repeats the on message with every run while the switch differs from the section, and sends one off message on return", async () => {
		const projections: string[] = [];
		const h = await start({ register: (pi) => { pi.on("before_agent_start", (_event, ctx) => { projections.push(typeof ctx.sessionManager.buildSessionProjection); }); } });
		withoutProjection(h);
		await h.run("one");
		await h.command("/swarm on");
		const on = await h.run("two");
		expect(afterPrompt(on, "two")).toEqual([ON_MESSAGE]);
		const again = await h.run("three");
		expectSamePrefix(again, on);
		expect(afterPrompt(again, "three")).toEqual([ON_MESSAGE]);
		await h.session.compact();
		expect(afterPrompt(await h.run("four"), "four")).toEqual([ON_MESSAGE]);
		await h.command("/swarm off");
		expect(afterPrompt(await h.run("five"), "five")).toEqual([OFF_MESSAGE]);
		expect(afterPrompt(await h.run("six"), "six")).toEqual([]);
		expect(projections).toEqual(Array(6).fill("undefined"));
		expect(h.errors).toEqual([]);
	});

	it("repeats the off message with every run in a session whose section carries swarm mode", async () => {
		const h = await start();
		withoutProjection(h);
		await h.command("/swarm on");
		expect((await h.run("one")).system).toContain(SECTION);
		await h.command("/swarm off");
		expect(afterPrompt(await h.run("two"), "two")).toEqual([OFF_MESSAGE]);
		expect(afterPrompt(await h.run("three"), "three")).toEqual([OFF_MESSAGE]);
		await h.command("/swarm on");
		expect(afterPrompt(await h.run("four"), "four")).toEqual([ON_MESSAGE]);
		expect(afterPrompt(await h.run("five"), "five")).toEqual([]);
		expect(h.errors).toEqual([]);
	});
});

describe("restoring a session", () => {
	it("restores the section and a mid-session switch after a resume in a new process", async () => {
		const pinned = await start();
		await pinned.command("/swarm on");
		const pinnedFirst = await pinned.run("one");
		const pinnedAgain = await reopen(pinned);
		expect(pinnedAgain.status).toBe(STATUS);
		const pinnedNext = await pinnedAgain.run("two");
		expectSamePrefix(pinnedNext, pinnedFirst);
		expect(swarmMessages(pinnedNext)).toEqual([]);

		const switched = await start();
		const switchedFirst = await switched.run("one");
		await switched.command("/swarm on");
		await switched.run("two");
		const switchedAgain = await reopen(switched);
		expect(switchedAgain.status).toBe(STATUS);
		const switchedNext = await switchedAgain.run("three");
		expect(switchedNext.system).toBe(switchedFirst.system);
		expect(afterPrompt(switchedNext, "three")).toEqual([]);
		expect(swarmMessages(switchedNext)).toEqual([ON_MESSAGE]);
	});

	it("follows the branch through /tree", async () => {
		const h = await start();
		const first = await h.run("one");
		const beforeSwitch = h.session.sessionManager.getBranch().find((entry) => entry.type === "message" && entry.message.role === "assistant")!;
		await h.command("/swarm on");
		await h.run("two");
		const switchedLeaf = h.session.sessionManager.getLeafId()!;

		await h.session.navigateTree(beforeSwitch.id);
		expect(h.status).toBeUndefined();
		const other = await h.run("other branch");
		expect(other.system).toBe(first.system);
		expect(afterPrompt(other, "other branch")).toEqual([]);

		await h.session.navigateTree(switchedLeaf);
		expect(h.status).toBe(STATUS);
		const back = await h.run("three");
		expect(back.system).toBe(first.system);
		expect(afterPrompt(back, "three")).toEqual([]);
		expect(swarmMessages(back)).toEqual([ON_MESSAGE]);
		expect(h.errors).toEqual([]);
	});

	// Editing prompt two from /tree continues from its parent, the switch, without the message that followed the prompt.
	it.each([false, true])("sends the message again after /tree to a branch that holds the switch but not the message (summarize: %s)", async (summarize) => {
		const h = await start();
		const first = await h.run("one");
		await h.command("/swarm on");
		expect(afterPrompt(await h.run("two"), "two")).toEqual([ON_MESSAGE]);
		await h.session.navigateTree(lastPrompt(h).id, { summarize });
		expect(h.status).toBe(STATUS);
		expect(h.entries()).toEqual([{ base: false }, { active: true }]);
		expect(h.hiddenMessages()).toEqual([]);
		expect(h.session.sessionManager.getBranch().some((entry) => entry.type === "branch_summary")).toBe(summarize);
		const edited = await h.run("two, edited");
		expect(edited.system).toBe(first.system);
		expect(afterPrompt(edited, "two, edited")).toEqual([ON_MESSAGE]);
		expect(swarmMessages(edited)).toEqual([ON_MESSAGE]);
		expect(afterPrompt(await h.run("three"), "three")).toEqual([]);
		expect(h.errors).toEqual([]);
	});

	it("keeps the message the fork copies and sends no other", async () => {
		const h = await start();
		await h.run("one");
		await h.command("/swarm on");
		await h.run("two");
		const result = await h.runtime.fork(h.session.sessionManager.getLeafId()!, { position: "at" });
		expect(result.cancelled).toBe(false);
		expect(h.status).toBe(STATUS);
		const forked = await h.run("three");
		expect(afterPrompt(forked, "three")).toEqual([]);
		expect(swarmMessages(forked)).toEqual([ON_MESSAGE]);
		expect(h.errors).toEqual([]);
	});
});

describe("sessions that are left alone", () => {
	it.each<[string, () => Promise<Harness>]>([
		["a child with a session-link entry", () => {
			const manager = newManager();
			manager.appendCustomEntry(SESSION_LINK, { kind: "subagent" });
			return start({ sessionManager: manager });
		}],
		["print mode", () => start({ mode: "print" })],
		["json mode", () => start({ mode: "json" })],
	])("adds nothing to %s, even with the default on, and warns about /swarm", async (_name, open) => {
		await rm(configPath());
		const h = await open();
		const entries = h.entries();
		expectUntouched(await h.run("one"));
		await h.command("/swarm on");
		expect(h.lastNote).toEqual({ message: INELIGIBLE, type: "warning" });
		expectUntouched(await h.run("two"));
		expect(h.entries()).toEqual(entries);
		expect(h.hiddenMessages()).toEqual([]);
		expect(h.statuses.has("swarm")).toBe(false);
		expect(sessionModes().modes.has(h.sessionId)).toBe(false);
	});

	it("adds nothing to a child bound as Subagents and Herder bind it, even with the default on", async () => {
		await rm(configPath());
		const modes: string[] = [];
		const h = await start({ bindAsChild: true, register: (pi) => { pi.on("session_start", (_event, ctx) => { modes.push(ctx.mode); }); } });
		expect(modes).toEqual(["print"]);
		expect(SESSION_MODES in globalThis).toBe(false);
		expectUntouched(await h.run("one"));
		await h.command("/swarm on");
		expectUntouched(await h.run("two"));
		expect(h.entries()).toEqual([]);
		expect(h.hiddenMessages()).toEqual([]);
		expect(h.statuses.has("swarm")).toBe(false);
		expect(sessionModes().modes.has(h.sessionId)).toBe(false);
	});
});

describe("the session modes registry", () => {
	it("holds swarm for the session exactly while the mode is on, in the registry Relay created first", async () => {
		const registry = sessionModes();
		const calls = listen();
		const h = await start();
		expect(sessionModes()).toBe(registry);
		expect(registry.modes.has(h.sessionId)).toBe(false);
		await h.command("/swarm on");
		expect(h.modes).toEqual(["swarm"]);
		expect(calls).toEqual([h.sessionId]);
		await h.command("/swarm on");
		await h.command("/swarm status");
		await h.command("/swarm maybe");
		await h.run("one");
		expect(calls).toEqual([h.sessionId]);
		await h.command("/swarm off");
		expect(registry.modes.has(h.sessionId)).toBe(false);
		expect(calls).toEqual([h.sessionId, h.sessionId]);
		await h.command("/swarm");
		expect(h.modes).toEqual(["swarm"]);
		expect(calls).toHaveLength(3);
		expect(h.errors).toEqual([]);
	});

	it("creates the registry when it reads it first, and leaves another mode of the session alone", async () => {
		const h = await start();
		const registry = (globalThis as Record<symbol, unknown>)[SESSION_MODES] as SessionModesRegistry;
		expect(registry.modes).toBeInstanceOf(Map);
		expect(registry.listeners).toBeInstanceOf(Set);
		registry.modes.set(h.sessionId, new Set(["other"]));
		await h.command("/swarm on");
		expect(h.modes).toEqual(["other", "swarm"]);
		await h.command("/swarm off");
		expect(h.modes).toEqual(["other"]);
	});

	it("withdraws and restores only this session's swarm membership on reload", async () => {
		const other = await start();
		await other.command("/swarm on");
		const registry = sessionModes();
		const otherModes = registry.modes.get(other.sessionId);
		const changes: string[][] = [];
		registry.listeners.add((id) => { changes.push([id, ...registry.modes.get(id) ?? []]); });
		const before = registry.listeners.size;
		const h = await start();
		const id = h.sessionId;
		const modes = new Set(["other"]);
		registry.modes.set(id, modes);
		await h.command("/swarm on");
		await h.session.reload();
		expect(sessionModes()).toBe(registry);
		expect(registry.listeners.size).toBe(before + 2); // Board and Arena each subscribe once.
		expect(registry.modes.get(id)).toBe(modes);
		expect(h.modes).toEqual(["other", "swarm"]);
		await close(h);
		expect(registry.listeners.size).toBe(before);
		expect(changes).toEqual([[id, "other", "swarm"], [id, "other"], [id, "other", "swarm"], [id, "other"]]);
		expect(registry.modes.get(other.sessionId)).toBe(otherModes);
		expect(other.modes).toEqual(["swarm"]);
	});

	it("follows the branch through /tree and the session through shutdown and a resume", async () => {
		const h = await start();
		await h.run("one");
		const beforeSwitch = h.session.sessionManager.getLeafId()!;
		await h.command("/swarm on");
		await h.run("two");
		const switchedLeaf = h.session.sessionManager.getLeafId()!;
		const id = h.sessionId;
		const calls = listen();
		await h.session.navigateTree(beforeSwitch);
		expect(sessionModes().modes.has(id)).toBe(false);
		await h.session.navigateTree(switchedLeaf);
		expect(h.modes).toEqual(["swarm"]);
		expect(calls).toEqual([id, id]);

		const again = await reopen(h);
		expect(again.sessionId).toBe(id);
		expect(again.modes).toEqual(["swarm"]);
		expect(calls).toEqual([id, id, id, id]);
		await close(again);
		expect(sessionModes().modes.has(id)).toBe(false);
		expect(calls).toHaveLength(5);
	});

	it("moves to the new session of a fork and leaves a new session out", async () => {
		const h = await start();
		await h.run("one");
		await h.command("/swarm on");
		await h.run("two");
		const original = h.sessionId;
		const calls = listen();
		await h.runtime.fork(h.session.sessionManager.getLeafId()!, { position: "at" });
		const forked = h.sessionId;
		expect(forked).not.toBe(original);
		expect(sessionModes().modes.has(original)).toBe(false);
		expect(h.modes).toEqual(["swarm"]);
		expect(calls).toEqual([original, forked]);

		await h.runtime.newSession();
		expect(sessionModes().modes.has(forked)).toBe(false);
		expect(sessionModes().modes.has(h.sessionId)).toBe(false);
		expect(h.status).toBeUndefined();
		expect(calls).toEqual([original, forked, forked]);
	});

	it("calls the listener snapshot in order despite subscription changes, throws and rejections", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
		process.on("unhandledRejection", onUnhandled);
		try {
			const { listeners } = sessionModes();
			const order: string[] = [];
			const removed = () => { order.push("removed"); };
			const added = () => { order.push("added"); };
			listeners.add(() => {
				order.push("first");
				listeners.delete(removed);
				listeners.add(added);
				throw new Error("listener failed");
			});
			listeners.add(async () => { order.push("async"); throw new Error("async listener failed"); });
			listeners.add(removed);
			const calls = listen();
			const h = await start();
			await h.command("/swarm on");
			expect(h.lastNote).toEqual({ message: ON_NOTE, type: "info" });
			expect(h.modes).toEqual(["swarm"]);
			await h.command("/swarm off");
			expect(h.lastNote).toEqual({ message: OFF_NOTE, type: "info" });
			expect(calls).toEqual([h.sessionId, h.sessionId]);
			expect(order).toEqual(["first", "async", "removed", "first", "async", "added"]);
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(unhandled).toEqual([]);
			expect(h.errors).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});
});

it("is listed in the manifest after Spokesman with pika last and runs in npm test", async () => {
	const manifest = JSON.parse(await readFile(new URL("../../../package.json", import.meta.url), "utf8")) as { pi: { extensions: string[] }; scripts: Record<string, string> };
	const { extensions } = manifest.pi;
	expect(extensions.indexOf("./extensions/delegation/index.ts")).toBe(extensions.indexOf("./extensions/spokesman/index.ts") + 1);
	expect(extensions.at(-1)).toBe("./extensions/pika/index.ts");
	expect(manifest.scripts["test:delegation"]).toBe("vitest run extensions/delegation");
	const { vitestTargets } = parseTestScript(manifest.scripts.test);
	expect(vitestTargets).toEqual(expect.arrayContaining(["extensions/spokesman", "extensions/delegation"]));
});

describe("the footer status", () => {
	it("survives a stale context", async () => {
		const h = await start();
		h.control.failStatus = true;
		await h.command("/swarm on");
		expect(h.entries()).toEqual([{ active: true }]);
		expect((await h.run("one")).system).toContain(SECTION);
		await h.command("/swarm off");
		expect(h.entries()).toEqual([{ active: true }, { base: true }, { active: false }]);
		expect(afterPrompt(await h.run("two"), "two")).toEqual([OFF_MESSAGE]);
		expect(h.errors).toEqual([]);
	});

	it("shows blocked card count live when swarm mode is on and stays cleared when off", async () => {
		const h = await start();
		const publish = (cards: SwarmCard[]) => {
			const registry = swarmBoards();
			const prev = registry.boards.get(h.sessionId);
			const board: SwarmBoard = {
				version: 1,
				sessionId: h.sessionId,
				updatedAt: Math.max(Date.now(), (prev?.updatedAt ?? 0) + 1),
				cards,
			};
			registry.boards.set(h.sessionId, board);
			for (const listener of [...registry.listeners]) listener(board);
		};
		const card = (id: string, status: SwarmCard["status"]): SwarmCard => ({
			id,
			title: `Task ${id}`,
			status,
			createdBy: "coordinator",
			updatedBy: "coordinator",
			createdAt: 1,
			updatedAt: 1,
		});

		// Off by default in test helper (default is false)
		expect(h.status).toBeUndefined();
		publish([card("c1", "blocked")]);
		expect(h.status).toBeUndefined();

		// Turn swarm on: picks up existing blocked card immediately
		await h.command("/swarm on");
		expect(h.status).toBe("🐝 swarm · 1 blocked");

		// Second blocked card appears live
		publish([card("c1", "blocked"), card("c2", "blocked")]);
		expect(h.status).toBe("🐝 swarm · 2 blocked");

		// Unblocked -> reverts to base status
		publish([card("c1", "doing"), card("c2", "done")]);
		expect(h.status).toBe(STATUS);

		// Turn off -> cleared even if blocked cards appear
		await h.command("/swarm off");
		expect(h.status).toBeUndefined();
		publish([card("c1", "blocked")]);
		expect(h.status).toBeUndefined();
	});
});

describe("/swarm board", () => {
	const makeCard = (id: string, status: SwarmCard["status"]): SwarmCard => ({
		id,
		title: `Task ${id}`,
		status,
		createdBy: "coordinator",
		updatedBy: "coordinator",
		createdAt: 1,
		updatedAt: 1,
	});

	it("shows off+empty note when swarm is off and board has no cards, and formatted board otherwise", async () => {
		const h = await start();
		await h.command("/swarm board");
		expect(h.lastNote).toEqual({
			message: "Swarm mode is off and the swarm board has no cards.",
			type: "info",
		});

		await h.command("/swarm on");
		await h.command("/swarm board");
		expect(h.lastNote).toEqual({
			message: formatBoard(undefined),
			type: "info",
		});

		const board: SwarmBoard = {
			version: 1,
			sessionId: h.sessionId,
			updatedAt: Date.now(),
			cards: [makeCard("c1", "doing"), makeCard("c2", "blocked")],
		};
		swarmBoards().boards.set(h.sessionId, board);
		await h.command("/swarm board");
		expect(h.lastNote).toEqual({
			message: formatBoard(board),
			type: "info",
		});
	});

	it("clears settled cards while preserving open cards, notifies listeners, and reports when nothing to clear", async () => {
		const h = await start();
		await h.command("/swarm on");

		await h.command("/swarm board clear");
		expect(h.lastNote).toEqual({ message: "No settled cards to clear.", type: "info" });

		const initial: SwarmBoard = {
			version: 1,
			sessionId: h.sessionId,
			updatedAt: 100,
			cards: [
				makeCard("c1", "todo"),
				makeCard("c2", "doing"),
				makeCard("c3", "blocked"),
				makeCard("c4", "done"),
				makeCard("c5", "failed"),
				makeCard("c6", "dropped"),
			],
		};
		swarmBoards().boards.set(h.sessionId, initial);

		const seen: SwarmBoard[] = [];
		const listener = (b: SwarmBoard) => { if (b.sessionId === h.sessionId) seen.push(b); };
		swarmBoards().listeners.add(listener);
		try {
			await h.command("/swarm board clear");
			expect(h.lastNote).toEqual({ message: "Cleared 3 settled cards.", type: "info" });
			const updated = swarmBoards().boards.get(h.sessionId);
			expect(updated).toBeDefined();
			expect(updated!.updatedAt).toBeGreaterThan(initial.updatedAt);
			expect(updated!.cards.map((c) => c.id)).toEqual(["c1", "c2", "c3"]);
			expect(seen).toHaveLength(1);
			expect(seen[0]).toBe(updated);

			await h.command("/swarm board clear");
			expect(h.lastNote).toEqual({ message: "No settled cards to clear.", type: "info" });
		} finally {
			swarmBoards().listeners.delete(listener);
		}
	});

	it("warns with usage on invalid /swarm board arguments", async () => {
		const h = await start();
		await h.command("/swarm board invalid");
		expect(h.lastNote).toEqual({ message: USAGE, type: "warning" });
	});
});

const OVERRIDE_SLOTS = ["", ".hook-state", ".sessions"].map(suffix => Symbol.for(`pi-extensions.subagent-model-overrides${suffix}`));
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** What `/swarm` reports when every agent type carries the same binding. */
const bound = (model: string | undefined, thinking?: string) =>
	`This session's agents run on ${["analyst", "recon", "worker"].map(type => `${type}: ${model ?? "inherited model"}${thinking ? `, thinking ${thinking}` : ""}`).join("; ")}.`;

/** What Subagents' `session_start` does: own the session with its agent types and model registry. */
function ownSession(sessionId: string): void {
	const types = new Map(["worker", "recon", "analyst", "council-caspar"].map(name => [name, { name, description: name } as any]));
	const models = [{ provider: "anthropic", id: "claude-test" }, { provider: "openai", id: "gpt-test" }];
	claimSession(sessionId, {
		types: () => types,
		modelRegistry: () => ({
			find: (provider: string, id: string) => models.find(m => m.provider === provider && m.id === id),
			getAvailable: () => models,
		}),
	});
}

describe("/swarm [<agent>] <provider/model> [thinking] against the hook Subagents publishes", () => {
	afterEach(() => {
		for (const slot of OVERRIDE_SLOTS) delete (globalThis as Record<symbol, unknown>)[slot];
	});

	it("binds every agent type's model and thinking level, shows it, and drops the level when a model comes without one", async () => {
		const h = await start();
		ownSession(h.sessionId);
		await h.command("/swarm anthropic/claude-test high");
		expect(h.lastNote).toEqual({ message: `3 agent types changed. ${bound("anthropic/claude-test", "high")}`, type: "info" });
		await h.command("/swarm model");
		expect(h.lastNote).toEqual({ message: bound("anthropic/claude-test", "high"), type: "info" });
		await h.command("/swarm status");
		expect(h.notes.slice(-2)).toEqual([
			{ message: "Swarm mode is off.", type: "info" },
			{ message: bound("anthropic/claude-test", "high"), type: "info" },
		]);

		await h.command("/swarm openai/gpt-test");
		expect(h.lastNote).toEqual({ message: `3 agent types changed. ${bound("openai/gpt-test")}`, type: "info" });
		expect(h.errors).toEqual([]);
	});

	it("binds and resets worker and recon independently, leaving analyst alone", async () => {
		const h = await start();
		ownSession(h.sessionId);
		await h.command("/swarm worker openai/gpt-test high");
		await h.command("/swarm recon anthropic/claude-test minimal");
		await h.command("/swarm model");
		expect(h.lastNote).toEqual({ message: "This session's agents run on recon: anthropic/claude-test, thinking minimal; worker: openai/gpt-test, thinking high.", type: "info" });

		await h.command("/swarm recon inherit low");
		expect(h.lastNote).toEqual({ message: "1 agent type changed. This session's agents run on recon: inherited model, thinking low; worker: openai/gpt-test, thinking high.", type: "info" });
		await h.command("/swarm worker inherit");
		expect(h.lastNote).toEqual({ message: "1 agent type changed. This session's agents run on recon: inherited model, thinking low.", type: "info" });
		await h.command("/swarm recon openai/gpt-test");
		expect(h.lastNote).toEqual({ message: "1 agent type changed. This session's agents run on recon: openai/gpt-test.", type: "info" });
		expect(h.errors).toEqual([]);
	});

	it("rejects unknown agents and malformed bindings without changing any agent type", async () => {
		const h = await start();
		ownSession(h.sessionId);
		await h.command("/swarm anthropic/claude-test high");
		for (const args of ["typo openai/gpt-test low", "typo inherit", "worker openai/gpt-test bogus", "recon inherit low extra", "worker high"]) {
			await h.command(`/swarm ${args}`);
			expect(h.lastNote?.type, args).toBe("warning");
			await h.command("/swarm model");
			expect(h.lastNote, args).toEqual({ message: bound("anthropic/claude-test", "high"), type: "info" });
		}
	});

	it("keeps a thinking level with inherit, and clears both fields without one", async () => {
		const h = await start();
		ownSession(h.sessionId);
		await h.command("/swarm anthropic/claude-test high");
		await h.command("/swarm inherit max");
		expect(h.lastNote).toEqual({ message: `3 agent types changed. ${bound(undefined, "max")}`, type: "info" });
		await h.command("/swarm inherit");
		expect(h.lastNote).toEqual({ message: `3 agent types changed. ${INHERITED}`, type: "info" });
		await h.command("/swarm model");
		expect(h.lastNote).toEqual({ message: INHERITED, type: "info" });
		expect(h.errors).toEqual([]);
	});

	it("warns with the hook's refusal and changes nothing", async () => {
		const h = await start();
		ownSession(h.sessionId);
		await h.command("/swarm acme/foo");
		expect(h.lastNote?.type).toBe("warning");
		expect(h.lastNote?.message).toContain('Session model binding "acme/foo" is not registered');
		expect(h.lastNote?.message).toContain("anthropic/claude-test");
		await h.command("/swarm anthropic/claude-test bogus");
		expect(h.lastNote).toEqual({ message: `Invalid thinking override "bogus": expected one of: ${THINKING_LEVELS.join(", ")}.`, type: "warning" });
		await h.command("/swarm model");
		expect(h.lastNote).toEqual({ message: INHERITED, type: "info" });

		const unowned = await start();
		await unowned.command("/swarm anthropic/claude-test");
		expect(unowned.lastNote?.type).toBe("warning");
		expect(unowned.lastNote?.message).toContain(`no live session owns session id "${unowned.sessionId}"`);
		expect(h.errors).toEqual([]);
	});

	it("binds one session and leaves another session's agents alone", async () => {
		const first = await start();
		const second = await start();
		ownSession(first.sessionId);
		ownSession(second.sessionId);
		for (const args of ["anthropic/claude-test high", "worker openai/gpt-test low"]) {
			await first.command(`/swarm ${args}`);
			expect(first.lastNote?.type, args).toBe("info");
			await second.command("/swarm model");
			expect(second.lastNote, args).toEqual({ message: INHERITED, type: "info" });
		}
	});

	it("still warns with the usage about arguments that are neither a keyword nor a model spec", async () => {
		const h = await start();
		ownSession(h.sessionId);
		for (const args of ["maybe", "on please", "status now", "status inherit", "model high", "model openai/gpt-test", "anthropic/claude-test high extra"]) {
			await h.command(`/swarm ${args}`);
			expect(h.lastNote).toEqual({ message: USAGE, type: "warning" });
		}
		await h.command("/swarm model");
		expect(h.lastNote).toEqual({ message: INHERITED, type: "info" });
		expect(h.entries()).toEqual([]);
	});

	it("warns that Subagents is not active when the hook is absent", async () => {
		const h = await start();
		await h.command("/swarm anthropic/claude-test high");
		expect(h.lastNote).toEqual({ message: HOOK_ABSENT, type: "warning" });
		await h.command("/swarm inherit");
		expect(h.lastNote).toEqual({ message: HOOK_ABSENT, type: "warning" });
		await h.command("/swarm model");
		expect(h.lastNote).toEqual({ message: HOOK_ABSENT_SHOW, type: "warning" });
		expect(h.errors).toEqual([]);
	});
});
