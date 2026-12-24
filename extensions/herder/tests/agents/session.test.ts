import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxProviderHandle, type FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import {
	AgentSession, createAgentSession, DefaultResourceLoader, ModelRegistry, ModelRuntime, SessionManager, SettingsManager, type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPiAgentRunner, modelRuntimeOf, type PiRunnerOptions } from "../../src/agents/session.ts";
import { createRun } from "../../src/run/store.ts";
import { AgentError, type AgentRunRequest, type ErrorClass, type OutputStore, type StepSessionInfo } from "../../src/types.ts";
import { fakeRole } from "../support/fake-runner.ts";

let dir: string;
let cwd: string;
let runtime: ModelRuntime;
let faux: FauxProviderHandle;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "herder-agents-"));
	cwd = join(dir, "wt");
	mkdirSync(cwd);
	mkdirSync(join(dir, "agent"));
	runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
	faux = fauxProvider({ api: "herder-faux-api", provider: "herder-faux", models: [{ id: "main", reasoning: true }, { id: "other", reasoning: true }] });
	runtime.registerNativeProvider(faux.provider);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function runner(options: Partial<PiRunnerOptions> = {}) {
	return createPiAgentRunner({
		modelRuntime: runtime, agentDir: join(dir, "agent"), inheritModel: () => faux.getModel("main"), inheritThinking: () => "low",
		settings: () => SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } }), ...options,
	});
}

function request(overrides: Partial<AgentRunRequest> = {}): AgentRunRequest {
	return { role: fakeRole("worker"), prompt: "do the task", cwd, signal: new AbortController().signal, timeoutMs: 10_000, stallMs: 10_000, ...overrides };
}

const toolNames = (context: Parameters<Extract<FauxResponseStep, Function>>[0]) => getCurrentTools(context.messages).map((tool) => tool.name).sort();

async function rejection(promise: Promise<unknown>): Promise<AgentError> {
	const error = await promise.then(() => undefined, (failure: unknown) => failure);
	expect(error).toBeInstanceOf(AgentError);
	return error as AgentError;
}

/** A provider call that streams nothing until its request is aborted. */
const hang: FauxResponseStep = (_context, options) => new Promise((done) => {
	options?.signal?.addEventListener("abort", () => done(fauxAssistantMessage("", { stopReason: "aborted" })), { once: true });
});

describe("Pi agent runner", () => {
	it("returns the final assistant text, usage, events, and a stored transcript", async () => {
		const stored: string[] = [];
		const outputs: OutputStore = { put: (content) => { stored.push(String(content)); return `outputs/${stored.length}.txt`; }, read: () => "" };
		const events: string[] = [];
		faux.setResponses([fauxAssistantMessage("all done")]);
		const result = await runner({ outputs }).run(request({ onEvent: (kind) => events.push(kind) }));
		expect(result.text).toBe("all done");
		expect(result.data).toBeUndefined();
		expect(result.usage).toMatchObject({ input: expect.any(Number), output: expect.any(Number) });
		expect(result.usage!.output).toBeGreaterThan(0);
		expect(result.transcriptRef).toBe("outputs/1.txt");
		expect(JSON.parse(stored[0]!).map((message: { role: string }) => message.role).filter((role: string) => role !== "system")).toEqual(["user", "assistant"]);
		expect(events).toContain("agent_start");
		expect(events).toContain("message_end");
	});

	it("restricts tools to the role and removes edit/write from read-only roles", async () => {
		const seen: string[][] = [];
		const record: FauxResponseStep = (context) => { seen.push(toolNames(context)); return fauxAssistantMessage("ok"); };
		faux.setResponses([record, record, (context) => { seen.push(toolNames(context)); return fauxAssistantMessage([fauxToolCall("StructuredOutput", {})]); }, fauxAssistantMessage("ok")]);
		await runner().run(request({ role: fakeRole("worker") }));
		await runner().run(request({ role: { ...fakeRole("reviewer"), tools: ["read", "edit", "write", "grep"] } }));
		await runner().run(request({ role: fakeRole("reviewer"), schema: { type: "object", properties: {} } }));
		expect(seen[0]).toEqual(["bash", "edit", "read", "write"]);
		expect(seen[1]).toEqual(["grep", "read"]);
		expect(seen[2]).toEqual(["StructuredOutput", "bash", "read"]);
	});

	it("never lets a read-only role regain writers through patterns, modifiers, or other tools", async () => {
		const seen: string[][] = [];
		const record: FauxResponseStep = (context) => { seen.push(toolNames(context)); return fauxAssistantMessage("ok"); };
		faux.setResponses([record, record, record, record]);
		for (const tools of [["-bash"], ["*"], ["read", "powershell"], ["read", "+edit", "write"]]) {
			await runner().run(request({ role: { ...fakeRole("reviewer"), tools } }));
		}
		expect(seen).toEqual([[], [], ["read"], ["read"]]);
	});

	it("ignores project settings and installs no packages in the worktree", async () => {
		const record = join(dir, "npm-invoked");
		const npm = join(dir, "fake-npm.mjs");
		writeFileSync(npm, `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(record)}, process.argv.slice(2).join(" ") + "\\n");`);
		const settings = { packages: ["npm:herder-test-not-a-package", "git:github.com/example/herder-test"], npmCommand: [process.execPath, npm], retry: { enabled: false }, compaction: { enabled: false } };
		mkdirSync(join(cwd, ".pi"));
		writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify(settings));
		writeFileSync(join(cwd, ".pi", "SYSTEM.md"), "PROJECT SYSTEM PROMPT");
		writeFileSync(join(dir, "agent", "settings.json"), JSON.stringify(settings));
		let systemPrompt = "";
		faux.setResponses([(context) => { systemPrompt = getCurrentSystemPrompt(context.messages); return fauxAssistantMessage("ok"); }]);
		await runner({ settings: undefined }).run(request());
		expect(existsSync(record)).toBe(false);
		expect(readdirSync(join(cwd, ".pi")).sort()).toEqual(["SYSTEM.md", "settings.json"]);
		expect(readdirSync(cwd)).toEqual([".pi"]);
		expect(readdirSync(join(dir, "agent")).sort()).toEqual(["settings.json"]);
		expect(systemPrompt).not.toContain("PROJECT SYSTEM PROMPT");
	});

	it("validates structured output and accepts a corrected payload after a bad one", async () => {
		const schema = { type: "object", properties: { verdict: { type: "string", enum: ["pass", "fail"] }, score: { type: "number" } }, required: ["verdict", "score"] };
		let rejectionText = "";
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("StructuredOutput", { verdict: "maybe" })]),
			(context) => {
				const last = context.messages.at(-1);
				if (last?.role === "toolResult") rejectionText = last.content.map((part) => part.type === "text" ? part.text : "").join("");
				return fauxAssistantMessage([fauxToolCall("StructuredOutput", { verdict: "pass", score: 3 })]);
			},
			fauxAssistantMessage("reported"),
		]);
		const result = await runner().run(request({ schema }));
		expect(result.data).toEqual({ verdict: "pass", score: 3 });
		expect(rejectionText).toMatch(/score|verdict/);
	});

	it("re-prompts an agent that ends without calling StructuredOutput", async () => {
		let reminder = "";
		faux.setResponses([
			fauxAssistantMessage("here is my answer in prose"),
			(context) => {
				const last = context.messages.at(-1);
				if (last?.role === "user") reminder = typeof last.content === "string" ? last.content : last.content.map((part) => part.type === "text" ? part.text : "").join("");
				return fauxAssistantMessage([fauxToolCall("StructuredOutput", { ok: true })]);
			},
			fauxAssistantMessage("done"),
		]);
		const result = await runner().run(request({ schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } }));
		expect(result.data).toEqual({ ok: true });
		expect(reminder).toContain("did not call StructuredOutput");
	});

	it("fails with invalid_output after three rejections", async () => {
		const bad = () => fauxAssistantMessage([fauxToolCall("StructuredOutput", { n: "not a number" })]);
		faux.setResponses([bad(), bad(), bad(), fauxAssistantMessage("never reached")]);
		const error = await rejection(runner().run(request({ schema: { type: "object", properties: { n: { type: "number" } }, required: ["n"] } })));
		expect(error.errorClass).toBe("invalid_output");
		expect(faux.state.callCount).toBe(3);
	});

	it("counts prose endings toward the rejection limit", async () => {
		faux.setResponses([fauxAssistantMessage("prose"), fauxAssistantMessage("prose"), fauxAssistantMessage("prose"), fauxAssistantMessage("prose")]);
		const error = await rejection(runner().run(request({ schema: { type: "object", properties: {} } })));
		expect(error.errorClass).toBe("invalid_output");
		expect(faux.state.callCount).toBe(3);
	});

	it("counts a rejected call and the prose ending after it as one attempt", async () => {
		const bad = () => fauxAssistantMessage([fauxToolCall("StructuredOutput", { n: "not a number" })]);
		faux.setResponses([bad(), fauxAssistantMessage("prose"), bad(), fauxAssistantMessage("prose"), fauxAssistantMessage([fauxToolCall("StructuredOutput", { n: 1 })]), fauxAssistantMessage("done")]);
		const result = await runner().run(request({ schema: { type: "object", properties: { n: { type: "number" } }, required: ["n"] } }));
		expect(result.data).toEqual({ n: 1 });
	});

	it("counts several rejected calls in one turn as one attempt", async () => {
		const bad = (id: string) => fauxToolCall("StructuredOutput", { n: "not a number" }, { id });
		faux.setResponses([fauxAssistantMessage([bad("a"), bad("b"), bad("c")]), fauxAssistantMessage([fauxToolCall("StructuredOutput", { n: 2 })]), fauxAssistantMessage("done")]);
		const result = await runner().run(request({ schema: { type: "object", properties: { n: { type: "number" } }, required: ["n"] } }));
		expect(result.data).toEqual({ n: 2 });
	});

	it("does not re-prompt after the watchdog failed", async () => {
		const controller = new AbortController();
		faux.setResponses([fauxAssistantMessage("prose"), fauxAssistantMessage("late"), fauxAssistantMessage("late")]);
		const onEvent = (kind: string) => { if (kind === "agent_end") controller.abort(); };
		const error = await rejection(runner().run(request({ signal: controller.signal, onEvent, schema: { type: "object", properties: {} } })));
		expect(error.message).toBe("aborted");
		await new Promise((done) => setTimeout(done, 100));
		expect(faux.state.callCount).toBe(1);
	});

	it("attaches the transcript to failures when outputs are given", async () => {
		const stored: string[] = [];
		const outputs: OutputStore = { put: (content) => { stored.push(String(content)); return `outputs/${stored.length}.txt`; }, read: () => "" };
		const bad = () => fauxAssistantMessage([fauxToolCall("StructuredOutput", { n: "x" })]);
		faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "529 overloaded" }), bad(), bad(), bad(), hang, hang]);
		const schema = { type: "object", properties: { n: { type: "number" } }, required: ["n"] };
		const provider = await rejection(runner({ outputs }).run(request()));
		const invalid = await rejection(runner({ outputs }).run(request({ schema })));
		const stall = await rejection(runner({ outputs }).run(request({ stallMs: 150 })));
		const controller = new AbortController();
		const run = runner({ outputs }).run(request({ signal: controller.signal }));
		setTimeout(() => controller.abort(), 100);
		const aborted = await rejection(run);
		expect([provider, invalid, stall, aborted].map((error) => [error.errorClass, error.transcriptRef])).toEqual([
			["transient", "outputs/1.txt"], ["invalid_output", "outputs/2.txt"], ["stall", "outputs/3.txt"], ["fatal", "outputs/4.txt"],
		]);
		expect(aborted.message).toBe("aborted");
		expect(JSON.parse(stored[1]!).filter((message: { role: string }) => message.role === "toolResult")).toHaveLength(3);
		expect(JSON.parse(stored[2]!).map((message: { role: string }) => message.role)).toContain("user");
	});

	it("fails with stall when the session emits no events within the stall window", async () => {
		faux.setResponses([hang]);
		const started = Date.now();
		const error = await rejection(runner().run(request({ stallMs: 150, timeoutMs: 10_000 })));
		expect(error.errorClass).toBe("stall");
		expect(Date.now() - started).toBeLessThan(3_000);
	});

	it("fails with timeout when the attempt exceeds its wall clock while events keep flowing", async () => {
		const slow = fauxProvider({ api: "herder-slow-api", provider: "herder-slow", models: [{ id: "slow" }], tokensPerSecond: 40 });
		runtime.registerNativeProvider(slow.provider);
		slow.setResponses([fauxAssistantMessage("word ".repeat(400))]);
		const events: string[] = [];
		const error = await rejection(runner({ inheritModel: () => slow.getModel("slow") }).run(request({ stallMs: 400, timeoutMs: 700, onEvent: (kind) => events.push(kind) })));
		expect(error.errorClass).toBe("timeout");
		expect(events.filter((kind) => kind === "message_update").length).toBeGreaterThan(3);
	});

	it("treats limits beyond the timer range as that long instead of firing at once", async () => {
		const slow = fauxProvider({ api: "herder-long-api", provider: "herder-long", models: [{ id: "long" }], tokensPerSecond: 40 });
		runtime.registerNativeProvider(slow.provider);
		slow.setResponses([fauxAssistantMessage("word ".repeat(10))]);
		const result = await runner({ inheritModel: () => slow.getModel("long") }).run(request({ timeoutMs: 2 ** 40, stallMs: 2 ** 40 }));
		expect(result.text).toBe("word ".repeat(10).trim());
	});

	it("stops the session promptly when the signal aborts", async () => {
		let providerSignal: AbortSignal | undefined;
		faux.setResponses([(context, options) => { providerSignal = options?.signal; return (hang as Extract<FauxResponseStep, Function>)(context, options, faux.state, faux.getModel()); }]);
		const controller = new AbortController();
		const run = runner().run(request({ signal: controller.signal }));
		await new Promise((done) => setTimeout(done, 100));
		const started = Date.now();
		controller.abort();
		const error = await rejection(run);
		expect(error.errorClass).toBe("fatal");
		expect(error.message).toBe("aborted");
		expect(Date.now() - started).toBeLessThan(2_000);
		expect(providerSignal?.aborted).toBe(true);
	});

	it("rejects an already aborted signal without starting a session", async () => {
		const controller = new AbortController();
		controller.abort();
		const error = await rejection(runner().run(request({ signal: controller.signal })));
		expect(error.errorClass).toBe("fatal");
		expect(faux.state.callCount).toBe(0);
	});

	it.each<[string, ErrorClass]>([
		["429 Too Many Requests: rate limit exceeded", "rate_limit"],
		["401 Unauthorized: invalid x-api-key", "auth"],
		["529 overloaded_error", "transient"],
		["You exceeded your current quota, please check your plan and billing details", "usage_limit"],
		["context window exceeded by the request", "fatal"],
	])("classifies a run ending with provider error %j", async (message, errorClass) => {
		faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: message })]);
		const error = await rejection(runner().run(request()));
		expect(error.errorClass).toBe(errorClass);
		expect(error.message).toBe(message);
	});

	it("resolves inherit, explicit models, inherited thinking, and the effort override", async () => {
		const seen: { model: string; reasoning: unknown }[] = [];
		const record: FauxResponseStep = (_context, options, _state, model) => { seen.push({ model: model.id, reasoning: options?.reasoning }); return fauxAssistantMessage("ok"); };
		faux.setResponses([record, record, record]);
		await runner().run(request());
		await runner().run(request({ role: { ...fakeRole("worker"), model: "herder-faux/other", thinking: "high" } }));
		await runner().run(request({ role: { ...fakeRole("worker"), thinking: "minimal" }, effort: "medium" }));
		expect(seen).toEqual([{ model: "main", reasoning: "low" }, { model: "other", reasoning: "high" }, { model: "main", reasoning: "medium" }]);
	});

	it("uses an exact bound worker route and thinking instead of the role model, with slashes in provider and model id", async () => {
		const slash = fauxProvider({ api: "herder-slash-api", provider: "gateway/api", models: [{ id: "team/other", reasoning: true }] });
		runtime.registerNativeProvider(slash.provider);
		vi.spyOn(runtime, "getAvailableSnapshot").mockReturnValue([slash.getModel("team/other")!]);
		const seen: { provider: string; id: string; reasoning: unknown }[] = [];
		const record: FauxResponseStep = (_context, options, _state, model) => {
			seen.push({ provider: model.provider, id: model.id, reasoning: options?.reasoning });
			return fauxAssistantMessage("bound");
		};
		slash.setResponses([record, record]);
		const role = { ...fakeRole("worker"), model: "herder-faux/main", thinking: "minimal" };
		const worker = { provider: "gateway/api", modelId: "team/other" };
		const first = await runner().run(request({ role, worker, effort: "high" }));
		const second = await runner().run(request({ role, worker }));
		expect(first.text).toBe("bound");
		expect(second.text).toBe("bound");
		expect(seen).toEqual([
			{ provider: "gateway/api", id: "team/other", reasoning: "high" },
			{ provider: "gateway/api", id: "team/other", reasoning: "minimal" },
		]);
		expect(slash.state.callCount).toBe(2);
		expect(faux.state.callCount).toBe(0);
	});

	it.each([
		{ provider: "herder-faux", modelId: "missing/route" },
		{ provider: "missing/provider", modelId: "other" },
	])("fails clearly when the bound worker route is not registered, without inheriting another model", async (worker) => {
		const error = await rejection(runner().run(request({
			role: { ...fakeRole("worker"), model: "herder-faux/main" },
			worker,
		})));
		expect(error.errorClass).toBe("fatal");
		expect(error.message).toMatch(/Foreman worker model/);
		expect(faux.state.callCount).toBe(0);
	});

	it("fails clearly when the bound worker route is no longer available instead of inheriting", async () => {
		const available = vi.spyOn(runtime, "getAvailableSnapshot").mockReturnValue([]);
		try {
			const error = await rejection(runner().run(request({
				role: { ...fakeRole("worker"), model: "herder-faux/main" },
				worker: { provider: "herder-faux", modelId: "other" },
			})));
			expect(error.errorClass).toBe("fatal");
			expect(error.message).toMatch(/not available|availability/);
			expect(faux.state.callCount).toBe(0);
		} finally {
			available.mockRestore();
		}
	});

	it("fails fatally for an unknown model, an unknown effort, or an invalid schema", async () => {
		expect((await rejection(runner().run(request({ role: { ...fakeRole("worker"), model: "herder-faux/missing" } })))).errorClass).toBe("fatal");
		expect((await rejection(runner().run(request({ effort: "extreme" })))).errorClass).toBe("fatal");
		expect((await rejection(runner().run(request({ schema: { type: "string" } })))).errorClass).toBe("fatal");
		expect(faux.state.callCount).toBe(0);
	});

	it("loads context files from the worktree and the agent dir only, plus the role prompt", async () => {
		writeFileSync(join(dir, "AGENTS.md"), "MAIN CHECKOUT RULES");
		writeFileSync(join(cwd, "AGENTS.md"), "WORKTREE RULES");
		writeFileSync(join(dir, "agent", "AGENTS.md"), "GLOBAL RULES");
		let systemPrompt = "";
		faux.setResponses([(context) => { systemPrompt = getCurrentSystemPrompt(context.messages); return fauxAssistantMessage("ok"); }]);
		await runner().run(request({ role: { ...fakeRole("worker"), prompt: "ROLE PROMPT TEXT" } }));
		expect(systemPrompt).toContain("WORKTREE RULES");
		expect(systemPrompt).toContain("GLOBAL RULES");
		expect(systemPrompt).toContain("ROLE PROMPT TEXT");
		expect(systemPrompt).not.toContain("MAIN CHECKOUT RULES");
	});

	it("disposes the session after success, provider errors, and stalls", async () => {
		const dispose = vi.spyOn(AgentSession.prototype, "dispose");
		try {
			faux.setResponses([fauxAssistantMessage("ok"), fauxAssistantMessage("", { stopReason: "error", errorMessage: "503" }), hang]);
			await runner().run(request());
			await rejection(runner().run(request()));
			await rejection(runner().run(request({ stallMs: 100 })));
			expect(dispose).toHaveBeenCalledTimes(3);
		} finally {
			dispose.mockRestore();
		}
	});

	it("persists the session under the run's sessions directory with the link entry before the prompt", async () => {
		const run = createRun(join(dir, "common"), { title: "t", base: "b0", repo: join(dir, "myrepo") });
		const sessions = { dir: run.paths.sessions, runId: run.runId, repo: "myrepo", parentSessionId: "main-session" };
		const seen: StepSessionInfo[] = [];
		faux.setResponses([fauxAssistantMessage("ok")]);
		await runner({ sessions }).run(request({ step: { key: "impl-0", id: "impl", task: "T1", attempt: 2, launch: 1 }, onSession: (info) => seen.push(info) }));
		const files = readdirSync(run.paths.sessions);
		expect(files).toHaveLength(1);
		const file = join(run.paths.sessions, files[0]!);
		expect(seen).toEqual([{ id: expect.any(String), file }]);
		const entries = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		expect(entries[0]).toMatchObject({ type: "session", id: seen[0]!.id });
		const link = entries.findIndex((entry) => entry.type === "custom" && entry.customType === "pi-extensions.session-link");
		const prompt = entries.findIndex((entry) => entry.type === "message" && entry.message.role === "user");
		expect(link).toBeGreaterThan(0);
		expect(link).toBeLessThan(prompt);
		expect(entries[link].data).toEqual({
			kind: "herder-step", parentSessionId: "main-session", agentType: "worker", description: "T1",
			herder: { runId: run.runId, stepKey: "impl-0", stepId: "impl", task: "T1", role: "worker", attempt: 2, launch: 1, repo: "myrepo" },
		});
		expect(entries.filter((entry) => entry.type === "message" && entry.message.role !== "system").map((entry) => entry.message.role)).toEqual(["user", "assistant"]);
	});

	it("keeps sessions in memory without a run and links agents without a step to their role", async () => {
		const seen: StepSessionInfo[] = [];
		faux.setResponses([fauxAssistantMessage("ok"), fauxAssistantMessage("ok")]);
		await runner().run(request({ onSession: (info) => seen.push(info) }));
		expect(seen).toEqual([{ id: expect.any(String) }]);
		const sessions = join(dir, "sessions");
		await runner({ sessions: { dir: sessions, runId: "20260101-000000-abcd", repo: "r" } }).run(request({ role: fakeRole("verifier") }));
		const [file] = readdirSync(sessions);
		const link = readFileSync(join(sessions, file!), "utf8").trim().split("\n").map((line) => JSON.parse(line)).find((entry) => entry.customType === "pi-extensions.session-link");
		expect(link.data).toEqual({ kind: "herder-step", agentType: "verifier", herder: { runId: "20260101-000000-abcd", stepKey: "verifier", stepId: "verifier", role: "verifier", attempt: 1, repo: "r" } });
	});

	it("links an Arena candidate under the type Pika keeps private", async () => {
		faux.setResponses([fauxAssistantMessage("ok")]);
		const sessions = join(dir, "sessions");
		await runner({ sessions: { dir: sessions, runId: "20260101-000000-abcd", repo: "r" } }).run(request({ step: { key: "impl-0-arena-1", id: "impl", attempt: 1, arena: true } }));
		const link = readFileSync(join(sessions, readdirSync(sessions)[0]!), "utf8").trim().split("\n").map((line) => JSON.parse(line)).find((entry) => entry.customType === "pi-extensions.session-link");
		expect(link.data).toMatchObject({ kind: "herder-step", agentType: "foreman-arena", herder: { stepKey: "impl-0-arena-1", role: "worker" } });
	});

	it("loads registered child-session hooks last, binds them, and shuts them down", async () => {
		const key = Symbol.for("pi-extensions.child-session-hooks");
		const global = globalThis as Record<symbol, unknown>;
		const previous = global[key];
		const seen: string[] = [];
		const hook = (pi: ExtensionAPI) => {
			pi.on("session_start", (_event, ctx) => { seen.push(`start:${ctx.sessionManager.getSessionFile() ? "file" : "memory"}`); });
			pi.on("before_provider_request", () => { seen.push("request"); });
			pi.on("turn_end", () => { seen.push("turn"); });
			pi.on("session_shutdown", () => { seen.push("shutdown"); });
		};
		global[key] = new Set<unknown>([{ name: "test-hook", extensionFactory: hook }, { name: "broken" }]);
		try {
			faux.setResponses([fauxAssistantMessage("ok")]);
			const result = await runner({ sessions: { dir: join(dir, "sessions"), runId: "20260101-000000-abcd", repo: "r" } }).run(request());
			expect(result.text).toBe("ok");
			expect(seen[0]).toBe("start:file");
			expect(seen).toContain("turn");
			expect(seen.at(-1)).toBe("shutdown");
		} finally {
			if (previous === undefined) delete global[key];
			else global[key] = previous;
		}
	});

	it("links memory and file steps before hooks bind and invokes only the role's allowed Bash", async () => {
		const key = Symbol.for("pi-extensions.child-session-hooks");
		const global = globalThis as Record<symbol, unknown>;
		const previous = global[key];
		const seen: unknown[] = [];
		const calls: string[] = [];
		const hook = (pi: ExtensionAPI) => {
			let parent: string | undefined;
			pi.on("session_start", (_event, ctx) => {
				const link = ctx.sessionManager.getEntries().findLast((entry) => entry.type === "custom" && entry.customType === "pi-extensions.session-link");
				const data = link?.type === "custom" ? link.data as { parentSessionId?: string } : undefined;
				parent = data?.parentSessionId;
				seen.push({ link: data, stored: !!ctx.sessionManager.getSessionFile(), tools: pi.getActiveTools().sort() });
			});
			pi.registerTool({
				name: "bash", label: "Bash", description: "protected", parameters: Type.Object({ command: Type.String() }),
				async execute(_id, { command }) {
					calls.push(command);
					if (!parent) throw new Error("Missing parent");
					return { content: [{ type: "text", text: `protected for ${parent}` }], details: {} };
				},
			});
		};
		global[key] = new Set([{ name: "processes-sandbox", extensionFactory: hook }]);
		try {
			const results: unknown[] = [];
			const response: FauxResponseStep = (context) => { results.push(context.messages.at(-1)); return fauxAssistantMessage("ok"); };
			const call = (command: string) => fauxAssistantMessage([fauxToolCall("bash", { command })]);
			faux.setResponses([call("true"), response, call("false"), response, call("pwd"), response]);
			const sessions = { runId: "run", repo: "repo", parentSessionId: "main", parentSessionFile: join(dir, "parent.jsonl") };
			await runner({ sessions }).run(request({ role: fakeRole("explorer") }));
			await runner().run(request());
			await runner({ sessions: { ...sessions, dir: join(dir, "sessions") } }).run(request({ role: { ...fakeRole("reviewer"), tools: ["read"] } }));
			const linked = { kind: "herder-step", parentSessionId: "main", parentSessionFile: sessions.parentSessionFile };
			expect(seen).toMatchObject([
				{ stored: false, link: linked, tools: ["bash", "read"] },
				{ stored: false, link: { kind: "herder-step" }, tools: ["bash", "edit", "read", "write"] },
				{ stored: true, link: linked, tools: ["read"] },
			]);
			expect(calls).toEqual(["true", "false"]);
			expect(results).toMatchObject([
				{ role: "toolResult", isError: false, content: [{ text: "protected for main" }] },
				{ role: "toolResult", isError: true, content: [{ text: expect.stringContaining("Missing parent") }] },
				{ role: "toolResult", isError: true },
			]);
		} finally {
			if (previous === undefined) delete global[key];
			else global[key] = previous;
		}
	});

	it.skipIf(process.platform !== "darwin" || process.env.PI_SANDBOX === "seatbelt")(
		"runs in-memory steps through the actual macOS hooks and refuses to borrow an unrelated active parent",
		async ({ onTestFinished }) => {
			const agentDir = join(dir, "agent");
			vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
			onTestFinished(() => { vi.unstubAllEnvs(); });
			const settingsManager = SettingsManager.inMemory();
			const resourceLoader = new DefaultResourceLoader({
				cwd, agentDir, settingsManager, noExtensions: true,
				additionalExtensionPaths: ["workspace", "processes"].map((name) => fileURLToPath(new URL(`../../../${name}/index.ts`, import.meta.url))),
			});
			await resourceLoader.reload();
			expect(resourceLoader.getExtensions().errors).toEqual([]);
			const { session: parent } = await createAgentSession({
				cwd, agentDir, settingsManager, resourceLoader, modelRuntime: runtime, model: faux.getModel("main"), sessionManager: SessionManager.inMemory(cwd),
			});
			try {
				await parent.bindExtensions({});
				const unclaimed = join(cwd, ".pi", "workspaces", "unclaimed");
				mkdirSync(unclaimed, { recursive: true });
				const sentinel = join(unclaimed, "sentinel");
				writeFileSync(sentinel, "unchanged");
				writeFileSync(join(cwd, "deny.sh"), "printf changed > .pi/workspaces/unclaimed/sentinel\n");
				const results: unknown[] = [];
				const call = (command: string) => fauxAssistantMessage([fauxToolCall("bash", { command, timeout: 5 })]);
				const response: FauxResponseStep = (context) => { results.push(context.messages.at(-1)); return fauxAssistantMessage("done"); };
				faux.setResponses([
					call("printf allowed > inside && cat inside"),
					(context) => { results.push(context.messages.at(-1)); return call("sh deny.sh"); }, response,
					call("touch orphan-ran"), response,
				]);
				await runner({ sessions: { runId: "run", repo: "repo", parentSessionId: parent.sessionId } }).run(request());
				await runner().run(request());
				expect(results).toMatchObject([
					{ isError: false, content: [{ text: expect.stringContaining("allowed") }] },
					{ isError: true, content: [{ text: expect.stringMatching(/Operation not permitted|Permission denied/i) }] },
					{ isError: true, content: [{ text: expect.stringMatching(/parent session link/i) }] },
				]);
				expect(readFileSync(sentinel, "utf8")).toBe("unchanged");
				expect(existsSync(join(cwd, "orphan-ran"))).toBe(false);
			} finally {
				await parent.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				parent.dispose();
			}
		},
	);

	it("refuses to prompt with a failed sandbox hook", async () => {
		const key = Symbol.for("pi-extensions.child-session-hooks");
		const global = globalThis as Record<symbol, unknown>;
		const previous = global[key];
		try {
			global[key] = new Set([{ name: "processes-sandbox", extensionFactory: () => { throw new Error("failed"); } }]);
			expect((await rejection(runner().run(request()))).message).toMatch(/protected Bash/);
			global[key] = new Set([{ name: "workspace", extensionFactory: (pi: ExtensionAPI) => {
				pi.on("session_start", () => { throw new Error("failed"); });
			} }]);
			expect((await rejection(runner().run(request()))).message).toMatch(/protection failed to start/);
			expect(faux.state.callCount).toBe(0);
		} finally {
			if (previous === undefined) delete global[key];
			else global[key] = previous;
		}
	});

	it("keeps fffind and ffgrep active alongside role.allowedTools when registered by child-session hooks", async () => {
		const key = Symbol.for("pi-extensions.child-session-hooks");
		const global = globalThis as Record<symbol, unknown>;
		const previous = global[key];
		const noopTool = (name: string) => ({
			name, label: name, description: name, parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text" as const, text: "ok" }], details: {} }),
		});
		const hook = (pi: ExtensionAPI) => {
			for (const name of ["fffind", "ffgrep", "fff_extra"]) pi.registerTool(noopTool(name));
			pi.on("session_start", () => {
				pi.setActiveTools([...new Set([...pi.getActiveTools(), "fffind", "ffgrep", "fff_extra"])]);
			});
		};
		global[key] = new Set<unknown>([{ name: "fff", extensionFactory: hook }]);
		try {
			const seen: string[][] = [];
			const record: FauxResponseStep = (context) => { seen.push(toolNames(context)); return fauxAssistantMessage("ok"); };
			faux.setResponses([
				record,
				(context) => { seen.push(toolNames(context)); return fauxAssistantMessage([fauxToolCall("StructuredOutput", {})]); },
				fauxAssistantMessage("ok"),
				record,
				record,
			]);
			await runner().run(request({ role: { ...fakeRole("explorer"), write: false, tools: ["read", "grep", "find", "ls", "bash"] } }));
			await runner().run(request({ role: { ...fakeRole("worker"), write: true, tools: ["read", "edit", "write", "bash", "grep", "find", "ls"] }, schema: { type: "object", properties: {} } }));
			await runner().run(request({ role: { ...fakeRole("reviewer"), write: false, tools: ["read", "grep"] } }));
			await runner().run(request({ role: fakeRole("reviewer") }));
			expect(seen[0]).toEqual(["bash", "fffind", "ffgrep", "find", "grep", "ls", "read"]);
			expect(seen[1]).toEqual(["StructuredOutput", "bash", "edit", "fffind", "ffgrep", "find", "grep", "ls", "read", "write"]);
			expect(seen[2]).toEqual(["ffgrep", "grep", "read"]);
			expect(seen[3]).toEqual(["bash", "read"]);
		} finally {
			if (previous === undefined) delete global[key];
			else global[key] = previous;
		}
	});

	it("finds the runtime behind an extension's model registry", () => {
		expect(modelRuntimeOf(new ModelRegistry(runtime))).toBe(runtime);
		expect(modelRuntimeOf({ runtime })).toBe(runtime);
		expect(modelRuntimeOf({})).toBeUndefined();
		expect(modelRuntimeOf(undefined)).toBeUndefined();
	});
});
