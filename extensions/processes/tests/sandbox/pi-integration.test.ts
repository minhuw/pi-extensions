import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxProviderHandle } from "@earendil-works/pi-ai/providers/faux";
import {
	createAgentSession, createEventBus, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
	type AgentSession, type EventBusController, type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SANDBOX_ENTRY } from "../../../sandbox-contract.ts";
import { groupAlive, pidAlive } from "../../src/core/group.ts";
import { MESSAGE_TYPE } from "../../src/notify.ts";
import { sharedState } from "../../src/state.ts";

const workspace = fileURLToPath(new URL("../../../workspace/index.ts", import.meta.url));
const processes = fileURLToPath(new URL("../../index.ts", import.meta.url));
const hooks = Symbol.for("pi-extensions.child-session-hooks");
type Hook = { name: string; extensionFactory: ExtensionFactory };

function childFactories() {
	const published = (globalThis as { [hooks]?: Set<Hook> })[hooks];
	const factories = [...(published ?? [])].map(({ name, extensionFactory }) => ({ name, factory: extensionFactory }));
	expect(factories.map(({ name }) => name).sort()).toEqual(["processes-sandbox", "workspace"]);
	return factories;
}

let root: string, cwd: string, agentDir: string, sentinel: string, attempts: string;
let eventBus: EventBusController;
const sessions: AgentSession[] = [];
const errors: unknown[] = [];

async function start(options: { cwd?: string; paths?: string[]; manager?: SessionManager; parent?: AgentSession; tools?: string[]; headless?: boolean } = {}) {
	const { cwd: sessionCwd = cwd, parent, tools, paths = [workspace, processes] } = options;
	const sessionManager = options.manager ?? SessionManager.create(sessionCwd, join(agentDir, "sessions"), { parentSession: parent?.sessionFile });
	const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
	const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
	const faux = fauxProvider();
	const resourceLoader = new DefaultResourceLoader({
		cwd: sessionCwd, agentDir, settingsManager, eventBus,
		noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
		additionalExtensionPaths: parent ? [] : paths,
		extensionFactories: [(pi) => pi.registerProvider(faux.provider), ...(parent ? childFactories() : [])],
	});
	await resourceLoader.reload();
	expect(resourceLoader.getExtensions().errors).toEqual([]);
	const { session } = await createAgentSession({
		cwd: sessionCwd, agentDir, sessionManager, settingsManager, modelRuntime, resourceLoader, tools, model: faux.getModel(),
	});
	sessions.push(session);
	if (parent) sessionManager.appendCustomEntry("pi-extensions.session-link", {
		kind: "subagent", parentSessionId: parent.sessionId, parentSessionFile: parent.sessionFile,
	});
	const notes: string[] = [];
	await session.bindExtensions({
		...(!parent && !options.headless && {
			mode: "rpc" as const,
			uiContext: { ...session.extensionRunner.getUIContext(), notify: (message: string) => { notes.push(message); } },
		}),
		onError: (error) => { errors.push(error); },
	});
	expect(errors).toEqual([]);
	expect(session.extensionRunner.createContext().sessionManager).toBe(sessionManager);
	async function call(name: string, input: Parameters<typeof fauxToolCall>[1]) {
		const tool = fauxToolCall(name, input);
		faux.setResponses([fauxAssistantMessage(tool), fauxAssistantMessage("done")]);
		await session.prompt(`Run ${name}`);
		expect(errors).toEqual([]);
		const result = session.messages.findLast((m) => m.role === "toolResult" && m.toolCallId === tool.id);
		if (result?.role !== "toolResult") throw new Error(`Missing ${name} result for ${tool.id}`);
		const text = result.content.map((part) => part.type === "text" ? part.text : "").join("");
		return { isError: result.isError, text, details: result.details };
	}
	const switches = () => sessionManager.getEntries().flatMap((entry) =>
		entry.type === "custom" && entry.customType === SANDBOX_ENTRY ? [entry.data] : []);
	return { session, faux, notes, switches, call };
}

describe.runIf(process.platform === "darwin")("Pi command sandbox on macOS", () => {
	const itOnHost = it.skipIf(process.env.PI_SANDBOX === "seatbelt");
	const defaultSwitch = { enabled: true, source: "default", platform: "darwin" };

	beforeEach(() => {
		eventBus = createEventBus();
		root = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-integration-")));
		agentDir = join(root, "agent");
		mkdirSync(agentDir);
		vi.stubEnv("HOME", root);
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		vi.stubEnv("BASH_ENV", undefined);
		vi.stubEnv("LC_ALL", "C");
		// Temporary directories are writable. A sibling in the enclosing workspace store is protected even there.
		const store = join(root, ".pi/workspaces");
		cwd = join(store, "project");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(join(store, "peer"));
		sentinel = join(store, "peer/sentinel");
		attempts = join(cwd, "attempts");
		writeFileSync(sentinel, "original");
		// Neither target appears in the tool input. The inner shell records its own write result before returning.
		writeFileSync(join(cwd, "probe.sh"), `/bin/sh -c '
			if printf %s "$1" > ../peer/sentinel; then status=0; else status=37; fi
			echo "$1 $status" >> attempts || exit 99
			exit "$status"
		' descendant "$1"
		exit $?
		`);
	});

	afterEach(async () => {
		try {
			for (const session of sessions.splice(0).reverse()) {
				await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				session.dispose();
			}
			expect(errors.splice(0)).toEqual([]);
		} finally {
			eventBus.clear();
			vi.unstubAllEnvs();
			rmSync(root, { recursive: true, force: true });
		}
	});

	itOnHost("protects the first Bash call and lets only the interactive root switch its live child off and back on", async () => {
		const parent = await start();
		expect(parent.switches()).toStrictEqual([defaultSwitch]);
		const bash = (who: typeof parent, label: string) => who.call("bash", { command: `/bin/sh probe.sh ${label}`, timeout: 5 });
		const denied = { isError: true, text: expect.stringMatching(/Operation not permitted[\s\S]*code 37/) };
		expect(await bash(parent, "root")).toMatchObject(denied);
		expect(readFileSync(sentinel, "utf8")).toBe("original");
		await parent.session.prompt("/sandbox status");
		expect(parent.notes.at(-1)).toMatch(/on \(required\)[\s\S]*sandbox-exec[\s\S]*Probe passed/);
		expect(await parent.call("sandbox", { action: "off" })).toMatchObject({ isError: true, text: expect.stringMatching(/sandbox not found/i) });
		const child = await start({ parent: parent.session, tools: ["bash"] });
		expect(child.session.getActiveToolNames()).toEqual(["bash"]);
		await child.session.prompt("/sandbox off");
		expect(child.switches()).toEqual([]);
		expect(await bash(child, "child")).toMatchObject(denied);
		expect(readFileSync(sentinel, "utf8")).toBe("original");
		for (const { session } of [parent, child]) {
			expect(SessionManager.open(session.sessionFile!).getHeader()).toEqual(session.sessionManager.getHeader());
		}
		expect(child.session.sessionManager.getHeader()?.parentSession).toBe(parent.session.sessionFile);
		await parent.session.prompt("/sandbox off");
		expect(await bash(child, "off")).toMatchObject({ isError: false });
		expect(readFileSync(sentinel, "utf8")).toBe("off");
		await parent.session.prompt("/sandbox on");
		expect(await bash(child, "again")).toMatchObject(denied);
		expect(readFileSync(sentinel, "utf8")).toBe("off");
		expect(readFileSync(attempts, "utf8")).toBe("root 37\nchild 37\noff 0\nagain 37\n");
		expect(parent.switches()).toStrictEqual([
			defaultSwitch,
			{ enabled: false, source: "user", platform: "darwin" },
			{ enabled: true, source: "user", platform: "darwin" },
		]);
	}, 15_000);

	itOnHost("holds the parent's released workspace until its Bash-only child's group exits", async () => {
		const parent = await start();
		const create = (name: string) => parent.call("workspace", { action: "create", name });
		for (const name of ["owned", "second", "third"]) expect(await create(name)).toMatchObject({ isError: false });
		expect(await create("fourth")).toMatchObject({ isError: true, text: expect.stringMatching(/quota reached/i) });

		const store = join(cwd, ".pi/workspaces");
		const owned = join(store, "owned");
		const pidFile = join(owned, "child.pid");
		const entry = () => JSON.parse(readFileSync(join(store, ".registry.json"), "utf8")).workspaces
			.find((item: { name: string }) => item.name === "owned");
		const child = await start({ cwd: owned, parent: parent.session, tools: ["bash"] });
		expect(child.session.getActiveToolNames()).toEqual(["bash"]);
		// Keep the finish signal outside the workspace so cleanup works even if GC removes it early.
		const running = child.call("bash", {
			command: 'test "$PI_SANDBOX" = seatbelt && echo $$ > child.pid && while [ ! -f "$HOME/finish" ]; do sleep 0.05; done',
			timeout: 12,
		});
		let pid: number;
		try {
			pid = await vi.waitFor(() => {
				const pid = Number(readFileSync(pidFile, "utf8"));
				expect(pid).toBeGreaterThan(1);
				expect(entry().holds).toMatchObject([{ hostPid: process.pid, groupPid: pid }]);
				return pid;
			}, { timeout: 5000 });
			expect(await parent.call("workspace", { action: "release", name: "owned" })).toMatchObject({
				isError: false, details: { status: "ACTIVE", removed: false },
			});
			expect(await create("fourth")).toMatchObject({ isError: false });
			await parent.session.prompt("/workspace gc --yes");
			expect(entry()).toMatchObject({ releasedAt: expect.any(String), holds: [{ groupPid: pid }] });
			expect(readFileSync(pidFile, "utf8").trim()).toBe(String(pid));
			expect(pidAlive(pid)).toBe(true);
		} finally {
			writeFileSync(join(root, "finish"), "");
			expect(await running).toMatchObject({ isError: false });
		}
		expect(groupAlive(pid)).toBe(false);
		expect(entry().holds).toBeUndefined();
		await parent.session.prompt("/workspace gc --yes");
		expect(existsSync(owned)).toBe(false);
		expect(entry()).toBeUndefined();
	}, 20_000);

	itOnHost("rechecks the current sandbox on each restart of a live managed command", async () => {
		const { call, session } = await start();
		const name = "probe";
		const started = await call("process_start", { name, command: "/bin/sh probe.sh job; exec /bin/sleep 45" });
		expect(started).toMatchObject({ isError: false, details: { reused: false, process: { owner: session.sessionId } } });
		const check = (expected: string) => vi.waitFor(() => expect(readFileSync(attempts, "utf8")).toBe(expected), { timeout: 5000 });
		await check("job 37\n");
		expect(readFileSync(sentinel, "utf8")).toBe("original");
		await session.prompt("/sandbox off");
		expect(await call("process_restart", { name })).toMatchObject({ isError: false });
		await check("job 37\njob 0\n");
		expect(readFileSync(sentinel, "utf8")).toBe("job");
		writeFileSync(sentinel, "reset");
		await session.prompt("/sandbox on");
		expect(await call("process_restart", { name })).toMatchObject({ isError: false });
		await check("job 37\njob 0\njob 37\n");
		expect(readFileSync(sentinel, "utf8")).toBe("reset");
		expect(await call("process_stop", { name })).toMatchObject({ isError: false });
	}, 20_000);

	it("rejects unpaired publishers even when two real loaders share a bus, session id and file", async () => {
		const guard = await start({ paths: [workspace], headless: true });
		await guard.session.prompt("/sandbox off");
		expect(guard.switches()).toStrictEqual([defaultSwitch]);
		const command = "/bin/sh probe.sh unexpected";
		expect(await guard.call("bash", { command })).toMatchObject({ isError: true, text: expect.stringContaining("Processes") });
		const manager = SessionManager.open(guard.session.sessionFile!);
		expect(manager.getHeader()).toEqual(guard.session.sessionManager.getHeader());
		const executor = await start({ paths: [processes], manager });
		expect(await guard.call("bash", { command })).toMatchObject({ isError: true, text: expect.stringContaining("Processes") });
		for (const name of ["bash", "process_start"]) {
			expect(await executor.call(name, { command })).toMatchObject({ isError: true, text: expect.stringContaining("Workspace") });
		}
		expect(existsSync(attempts)).toBe(false);
		expect(readFileSync(sentinel, "utf8")).toBe("original");
	}, 10_000);

	it("does not give a read-only child Bash via the published foreground hook", async () => {
		const parent = await start({ headless: true });
		const child = await start({ parent: parent.session, tools: ["read"] });
		expect(child.session.getActiveToolNames()).toEqual(["read"]);
		expect(await child.call("bash", { command: "/bin/sh probe.sh unexpected" })).toMatchObject({ isError: true, text: expect.stringMatching(/bash not found/i) });
		expect(existsSync(attempts)).toBe(false);
	}, 10_000);
});

describe("process notices in Pi's steering queue", () => {
	beforeEach(() => {
		eventBus = createEventBus();
		root = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-notify-")));
		agentDir = join(root, "agent");
		cwd = join(root, "project");
		mkdirSync(agentDir);
		mkdirSync(cwd, { recursive: true });
		vi.stubEnv("HOME", root);
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	});

	afterEach(async () => {
		try {
			for (const session of sessions.splice(0).reverse()) {
				await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				session.dispose();
			}
			expect(errors.splice(0)).toEqual([]);
		} finally {
			eventBus.clear();
			vi.unstubAllEnvs();
			rmSync(root, { recursive: true, force: true });
		}
	});

	function deferred() {
		let resolve!: () => void;
		const promise = new Promise<void>((settle) => { resolve = settle; });
		return { promise, resolve };
	}

	const notices = (session: AgentSession) => session.messages.flatMap((message) => (message.role === "custom" && message.customType === MESSAGE_TYPE ? [message] : []));
	const steered = (session: AgentSession) => session.messages
		.flatMap((message) => (message.role === "user" && typeof message.content !== "string" ? message.content : []))
		.flatMap((part) => (part.type === "text" ? [part.text] : []))
		.filter((text) => text === "also check the logs");

	/**
	 * A run whose first turn ends after a process exit, so the notice is steered behind a user message that came first.
	 * Returns once the second turn began: that turn took the user's message, and the notice still waits in Pi's queue.
	 */
	async function queueNoticeBehindUserMessage(session: AgentSession, faux: FauxProviderHandle, release: string) {
		const firstTurn = deferred();
		const secondTurn = deferred();
		const gates = [deferred(), deferred()];
		faux.setResponses([
			async () => { firstTurn.resolve(); await gates[0]!.promise; return fauxAssistantMessage("working"); },
			async () => { secondTurn.resolve(); await gates[1]!.promise; return fauxAssistantMessage("checked the logs"); },
			fauxAssistantMessage("noted the exit"),
		]);
		const running = session.prompt("Run the job");
		await firstTurn.promise;
		await session.steer("also check the logs");
		// The notifier must hold the exit before the turn ends, since it steers the notice at turn_end.
		const exited = new Promise<void>((settle) => {
			const off = sharedState().manager!.subscribe((event) => { if (event.type === "exit") { off(); settle(); } });
		});
		writeFileSync(release, "");
		await exited;
		gates[0]!.resolve();
		await secondTurn.promise;
		return { running, gates };
	}

	/** Starts a job that exits once `release` exists, and queues its notice behind a steered user message. */
	async function queueNotice() {
		const { session, faux, call } = await start({ paths: [processes] });
		const release = join(root, "release");
		const job = await call("process_start", { name: "job", kind: "task", command: `while [ ! -f "${release}" ]; do sleep 0.05; done` });
		expect(job).toMatchObject({ isError: false });
		return { session, ...(await queueNoticeBehindUserMessage(session, faux, release)) };
	}

	it("delivers a notice once after Esc cleared it from the steering queue", async () => {
		const { session, running, gates } = await queueNotice();
		expect(session.agent.peekQueuedMessages().map((message) => message.role)).toEqual(["custom"]);
		// Esc in the TUI: the queued messages go, then the run stops.
		session.clearQueue();
		const aborted = session.abort();
		gates[1]!.resolve();
		await aborted;
		await running;

		const delivered = notices(session);
		expect(delivered).toHaveLength(1);
		expect(delivered[0]!.content).toEqual(expect.stringContaining("[process job] exited with code 0"));
	}, 20_000);

	it("delivers the user's message and the notice once each without Esc", async () => {
		const { session, running, gates } = await queueNotice();
		expect(session.agent.peekQueuedMessages().map((message) => message.role)).toEqual(["custom"]);
		gates[1]!.resolve();
		await running;

		expect(notices(session)).toHaveLength(1);
		expect(steered(session)).toHaveLength(1);
	}, 20_000);
});
