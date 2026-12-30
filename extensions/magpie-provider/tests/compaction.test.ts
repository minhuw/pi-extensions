import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../catalog-pricing.ts", async importOriginal => ({ ...await importOriginal<object>(), loadModelsDevPricing: async () => undefined }));
import { createEventBus, SessionManager, type AgentSession, type ExtensionAPI, type ExtensionContext, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import spokesman, { HIDDEN_ORIGINAL_MARKER } from "../../spokesman/index.ts";
import { COMPACTION_CONFIG_FILE, loadMagpieCompactionConfig, registerMagpieCompaction } from "../compaction.ts";
import magpie, { parseModels } from "../index.ts";
import { piInput } from "./helpers/replay.ts";
import { createMagpieTestSession } from "./helpers/session.ts";

let root: string;
let agentDir: string;
let project: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-magpie-compaction-"));
	agentDir = join(root, "agent");
	project = join(root, "project");
	mkdirSync(agentDir);
	mkdirSync(join(project, ".pi"), { recursive: true });
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	rmSync(root, { recursive: true, force: true });
});
const saveConfig = (value: unknown, directory = agentDir) => writeFileSync(join(directory, COMPACTION_CONFIG_FILE), JSON.stringify(value));
const model = parseModels({ data: [{ id: "codex/gpt-6.1-sol", native_endpoints: ["/v1/responses"] }] }, "http://127.0.0.1:3425")[0];

describe("Magpie-owned compaction configuration", () => {
	it("defaults to enabled and does not read legacy configuration", () => {
		writeFileSync(join(agentDir, "cliproxyapi-native-compaction.json"), JSON.stringify({ enabled: true, models: [model.id] }));
		expect(loadMagpieCompactionConfig(project, false)).toEqual({
			enabled: true, models: [], fallbackToBuiltin: true,
		});
	});
	it("merges only trusted project overrides and deduplicates exact IDs", () => {
		saveConfig({ enabled: true, models: [model.id, model.id] });
		saveConfig({ models: ["openai/another-model"], fallbackToBuiltin: false }, join(project, ".pi"));
		expect(loadMagpieCompactionConfig(project, false)).toMatchObject({ enabled: true, models: [model.id], fallbackToBuiltin: true });
		expect(loadMagpieCompactionConfig(project, true)).toMatchObject({ enabled: true, models: ["openai/another-model"], fallbackToBuiltin: false });
	});
	it("inherits the global model list when a trusted project overrides only booleans", () => {
		saveConfig({ enabled: false, models: ["verified"] });
		saveConfig({ enabled: true, fallbackToBuiltin: false }, join(project, ".pi"));
		const catalog = [model, { ...model, id: "relay/verified" }];
		expect(loadMagpieCompactionConfig(project, true, catalog)).toEqual({
			enabled: true, models: ["verified", "relay/verified"], fallbackToBuiltin: false,
		});
	});
	it("lets a trusted empty list replace the global list and its aliases", () => {
		saveConfig({ models: ["verified"] });
		saveConfig({ models: [] }, join(project, ".pi"));
		const catalog = [model, { ...model, id: "relay/verified" }];
		expect(loadMagpieCompactionConfig(project, false, catalog).models).toEqual(["verified", "relay/verified"]);
		expect(loadMagpieCompactionConfig(project, true, catalog).models).toEqual([]);
	});
	it("keeps unique configured IDs including undiscovered ones before aliases in registry order", () => {
		saveConfig({ models: ["old/beta", "offline/unseen", "alpha", "old/beta"] });
		const ids = ["relay/alpha", "beta", "alpha", "relay/alpha", "nested/route/beta", "beta", "relay/alpha@large"];
		const catalog = ids.map(id => ({ ...model, id }));
		expect(loadMagpieCompactionConfig(project, false, catalog).models).toEqual([
			"old/beta", "offline/unseen", "alpha", "relay/alpha", "beta", "nested/route/beta",
		]);
	});
	it("rejects malformed global models even when a trusted project supplies a valid replacement", () => {
		saveConfig({ models: ["gpt-*"] });
		saveConfig({ models: [model.id] }, join(project, ".pi"));
		expect(() => loadMagpieCompactionConfig(project, true, [model])).toThrow(
			`${join(agentDir, COMPACTION_CONFIG_FILE)}: models must contain exact bare or qualified model IDs, not wildcard patterns.`,
		);
	});
	it.each([{}, { models: [model.id] }])("reads the catalog once after validating both files with %j", config => {
		const catalog = [model];
		const readModel = vi.fn(() => model);
		Object.defineProperty(catalog, 0, { get: readModel });
		saveConfig(config);
		saveConfig({ enabled: "yes" }, join(project, ".pi"));
		expect(() => loadMagpieCompactionConfig(project, true, catalog)).toThrow("enabled must be a boolean");
		expect(readModel).not.toHaveBeenCalled();
		saveConfig({ enabled: true }, join(project, ".pi"));
		expect(loadMagpieCompactionConfig(project, true, catalog).models).toEqual([model.id]);
		expect(readModel).toHaveBeenCalledOnce();
	});
	it("automatically selects GPT, ChatGPT and o-series Responses names across arbitrary providers", () => {
		const ids = [model.id, "gpt-6.1-sol", "relay/gpt-future", "another/nested/o99", "o3-mini", "custom/chatgpt-future", "group/gpt-6-astra"];
		const catalog = [
			...ids.map(id => ({ ...model, id })), model,
			...[
				"group/fast", "deepseek/chat", "anthropic/claude", "alias/gpt", "openai/", "codex/",
				"openai/*", "codex/?", "openai/[model]", "openai/has space", "codex/line\n",
				"codex/future-model", "openai/claude-opus-4-6", "gpt-", "chatgpt-", "other/oops", "gpt4",
				"/gpt-6-astra", "relay//gpt-6-astra", "relay/gpt-6-astra*", "gpt-6\u0000-astra",
			].map(id => ({ ...model, id })),
			{ ...model, provider: "other" }, { ...model, api: "openai-completions" },
		];
		expect(loadMagpieCompactionConfig(project, false, catalog)).toMatchObject({
			enabled: true, models: ids, fallbackToBuiltin: true,
		});
	});
	it("uses the model name independently of owner while retaining the Responses requirement", () => {
		const catalog = parseModels({ data: [
			{ id: "gpt-6-astra", owned_by: "unrelated", native_endpoints: ["/v1/responses"] },
			{ id: "any-provider/gpt-6-astra", owned_by: null, native_endpoints: ["/v1/responses"] },
			{ id: "misleading/claude-opus-4-6", owned_by: "openai", native_endpoints: ["/v1/responses"] },
			{ id: "gpt-chat-only", native_endpoints: ["/v1/chat/completions"] },
			{ id: "gpt-messages-only", native_endpoints: ["/v1/messages"] },
			{ id: "gpt-group", owned_by: "codex" },
		] }, "http://127.0.0.1:3425");
		expect(loadMagpieCompactionConfig(project, false, [...catalog, catalog[0]]).models)
			.toEqual(["gpt-6-astra", "any-provider/gpt-6-astra"]);
	});
	it("accepts explicitly verified exact bare IDs and replaces automatic discovery", () => {
		saveConfig({ models: ["verified-bare", "verified-bare", "custom/verified"] });
		expect(loadMagpieCompactionConfig(project, false, [model]).models).toEqual(["verified-bare", "custom/verified"]);
	});
	it.each(["verified-bare", "old-provider/verified-bare"])("matches explicit %s by model name across gateway providers", configured => {
		saveConfig({ models: [configured] });
		const ids = ["verified-bare", "relay/verified-bare", "nested/provider/verified-bare"];
		const catalog = [
			...ids.map(id => ({ ...model, id })),
			{ ...model, id: "relay/unlisted" },
			{ ...model, id: "chat/verified-bare", api: "openai-completions" },
			{ ...model, id: "foreign/verified-bare", provider: "other" },
		];
		expect(loadMagpieCompactionConfig(project, false, catalog).models).toEqual([...new Set([configured, ...ids])]);
		saveConfig({ models: [] });
		expect(loadMagpieCompactionConfig(project, false, catalog).models).toEqual([]);
	});
	it("honors explicit optouts and lists instead of adding automatic IDs", () => {
		saveConfig({ models: [] });
		expect(loadMagpieCompactionConfig(project, false, [model]).models).toEqual([]);
		saveConfig({ enabled: false });
		expect(loadMagpieCompactionConfig(project, false, [model])).toMatchObject({ enabled: false, models: [model.id] });
		saveConfig({ models: ["custom/verified", "custom/verified"] });
		expect(loadMagpieCompactionConfig(project, false, [model]).models).toEqual(["custom/verified"]);
	});
	it("preserves trusted field overrides with automatic discovery", () => {
		saveConfig({ enabled: false });
		saveConfig({ enabled: true }, join(project, ".pi"));
		expect(loadMagpieCompactionConfig(project, false, [model])).toMatchObject({ enabled: false, models: [model.id] });
		expect(loadMagpieCompactionConfig(project, true, [model])).toMatchObject({ enabled: true, models: [model.id] });
		saveConfig({ models: [] }, join(project, ".pi"));
		expect(loadMagpieCompactionConfig(project, true, [model]).models).toEqual([]);
	});

	it.each([
		null, [], { enabled: "true" }, { fallbackToBuiltin: 1 }, { models: ["gpt-{a,b}"] },
		{ models: ["openai/*"] }, { models: ["gpt-*"] }, { models: ["gpt-?"] }, { models: ["gpt-[6]"] },
		{ models: ["gpt-6\n"] }, { models: ["gpt-6\u0000"] }, { models: ["relay//gpt-6"] },
		{ models: ["has space"] }, { models: ["/gpt"] }, { models: ["codex/"] }, { models: [" openai/gpt"] },
		{ models: [""] }, { models: [12] }, { models: "openai/gpt" },
		{ providerId: "other" }, { apiId: "openai-completions" }, { endpoint: "https://elsewhere.example/responses" },
	])("rejects invalid or unsafe configuration %j", value => {
		saveConfig(value);
		expect(() => loadMagpieCompactionConfig(project, false)).toThrow();
	});
	it("ignores an invalid untrusted project file", () => {
		writeFileSync(join(project, ".pi", COMPACTION_CONFIG_FILE), "invalid");
		expect(loadMagpieCompactionConfig(project, false).enabled).toBe(true);
		expect(() => loadMagpieCompactionConfig(project, true)).toThrow("valid JSON");
	});
});

function harness(selectedModel = model, catalog = [selectedModel]) {
	const handlers = new Map<string, (event: any, ctx: ExtensionContext) => any>();
	const commands = new Map<string, any>();
	registerMagpieCompaction({
		on: (name: string, handler: any) => { handlers.set(name, handler); },
		registerCommand: (name: string, command: any) => { commands.set(name, command); },
		appendEntry: () => {},
		getAllTools: () => [],
		getSettings: () => ({}),
		events: createEventBus(),
	} as unknown as ExtensionAPI);
	const session = SessionManager.inMemory();
	const firstId = session.appendMessage({ role: "user", content: "remember this", timestamp: 0 });
	const ctx = {
		cwd: project, model: selectedModel, hasUI: true, isProjectTrusted: () => false,
		sessionManager: session,
		modelRegistry: { getAll: () => catalog, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "magpie-pi", headers: {} }) },
		ui: { notify: vi.fn() }, abort: vi.fn(),
	} as unknown as ExtensionContext;
	const event = () => ({
		branchEntries: session.getBranch(), preparation: { firstKeptEntryId: firstId, tokensBefore: 100 },
		signal: new AbortController().signal, reason: "manual",
	});
	return { handlers, commands, session, ctx, event, input: () => piInput(ctx, [handlers.get("context")!]) };
}

it("compacts and replays through the Magpie-only registration, including after disabling new compactions", async () => {
	const { handlers, commands, session, ctx, event, input } = harness();
	const fetch = vi.fn().mockResolvedValue(Response.json({ output: [{ type: "compaction", encrypted_content: "sealed" }] }));
	vi.stubGlobal("fetch", fetch);
	expect(commands.has("magpie-native-compaction")).toBe(true);
	const result = await handlers.get("session_before_compact")!(event(), ctx);
	expect(fetch).toHaveBeenCalledOnce();
	expect(fetch.mock.calls[0][0]).toBe("http://127.0.0.1:3425/v1/responses");
	expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({ model: model.id, input: expect.arrayContaining([{ type: "compaction_trigger" }]) });
	expect(result.compaction.details.modelKey).toBe(`magpie:openai-responses:${model.id}`);
	const compacted = result.compaction;
	session.appendCompaction(compacted.summary, compacted.firstKeptEntryId, compacted.tokensBefore, JSON.parse(JSON.stringify(compacted.details)));
	session.appendMessage({ role: "user", content: "continue", timestamp: 1 });
	saveConfig({ enabled: false, models: [] });
	const payload = await handlers.get("before_provider_request")!({ payload: { input: await input(), previous_response_id: "obsolete" } }, ctx);
	expect(payload.input).toContainEqual({ type: "compaction", encrypted_content: "sealed" });
	expect(payload.input.at(-1)).toEqual({ role: "user", content: [{ type: "input_text", text: "continue" }] });
	expect(payload).not.toHaveProperty("previous_response_id");
	expect(await handlers.get("session_before_compact")!(event(), ctx)).toEqual({ cancel: true });
	expect(fetch).toHaveBeenCalledOnce();
});

it.each(["gpt-6-astra", "custom-relay/gpt-6-astra"])("compacts and replays %s while retaining exact checkpoint identity", async id => {
	const [bare] = parseModels({ data: [{ id, native_endpoints: ["/v1/responses"] }] }, "http://127.0.0.1:3425");
	const { handlers, session, ctx, event, input } = harness(bare);
	const fetch = vi.fn().mockResolvedValue(Response.json({ output: [{ type: "compaction", encrypted_content: "sealed-bare" }] }));
	vi.stubGlobal("fetch", fetch);
	const { compaction } = await handlers.get("session_before_compact")!(event(), ctx);
	expect(JSON.parse(fetch.mock.calls[0][1].body).model).toBe(bare.id);
	expect(compaction.details.modelKey).toBe(`magpie:openai-responses:${bare.id}`);
	session.appendCompaction(compaction.summary, compaction.firstKeptEntryId, compaction.tokensBefore, compaction.details);
	session.appendMessage({ role: "user", content: "continue", timestamp: 1 });
	const payload = await handlers.get("before_provider_request")!({ payload: { model: bare.id, input: await input() } }, ctx);
	expect(payload.model).toBe(bare.id);
	expect(payload.input).toContainEqual({ type: "compaction", encrypted_content: "sealed-bare" });
	ctx.model = { ...bare, id: "codex/gpt-6-astra" };
	expect(await handlers.get("before_provider_request")!({ payload: { input: [] } }, ctx)).toEqual({ input: [] });
	expect(ctx.abort).toHaveBeenCalledOnce();
	expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("request blocked"), "error");
});

it("replays an automatic alias's checkpoint after the gateway advertises its short ID only when both are one route", async () => {
	const name = "gpt-6-astra";
	const group = { id: `auto/${name}`, owned_by: "codex", native_endpoints: ["/v1/responses"], context_window: 272000 };
	const parse = (...rows: unknown[]) => parseModels({ data: [group, ...rows] }, "http://127.0.0.1:3425");
	const catalog = parse();
	const { handlers, session, ctx, event, input } = harness(catalog.find(model => model.id === name)!, catalog);
	const fetch = vi.fn().mockImplementation(async () => Response.json({ output: [{ type: "compaction", encrypted_content: "auto-sealed" }] }));
	vi.stubGlobal("fetch", fetch);
	const { compaction } = await handlers.get("session_before_compact")!(event(), ctx);
	expect(compaction.details.modelKey).toBe(`magpie:openai-responses:${group.id}`);
	session.appendCompaction(compaction.summary, compaction.firstKeptEntryId, compaction.tokensBefore, compaction.details);
	session.appendMessage({ role: "user", content: "continue", timestamp: 1 });
	const replay = async () => handlers.get("before_provider_request")!({ payload: { model: name, input: await input() } }, ctx);

	const select = (rows: ReturnType<typeof parse>) => {
		ctx.model = rows.find(model => model.id === name)!;
		expect(ctx.model).not.toHaveProperty("magpieAliasTarget");
		vi.spyOn(ctx.modelRegistry, "getAll").mockReturnValue(rows);
	};
	// A reload replaces the selected alias with the row the gateway now advertises under the same ID.
	select(parse({ ...group, id: name }));
	expect((await replay()).input).toContainEqual({ type: "compaction", encrypted_content: "auto-sealed" });
	expect((await handlers.get("session_before_compact")!(event(), ctx)).compaction).toBeDefined();
	expect(ctx.abort).not.toHaveBeenCalled();

	select(parse({ ...group, id: name, context_window: 128000 }));
	expect((await replay()).input).toEqual([]);
	expect(ctx.abort).toHaveBeenCalledOnce();
});

it("binds a local Claude alias's compaction and replay to its physical source", async () => {
	const catalog = parseModels({ data: [{ id: "claude1/claude-opus-5-5", owned_by: "claude1", native_endpoints: ["/v1/responses"] }] }, "http://127.0.0.1:3425");
	const source = catalog[0];
	const alias = catalog.find(model => model.magpieAliasTarget)!;
	saveConfig({ models: [alias.id], fallbackToBuiltin: false });
	const { handlers, session, ctx, event, input } = harness(alias, catalog);
	const fetch = vi.fn().mockResolvedValue(Response.json({ output: [{ type: "compaction", encrypted_content: "claude-sealed" }] }));
	vi.stubGlobal("fetch", fetch);
	const { compaction } = await handlers.get("session_before_compact")!(event(), ctx);
	expect(JSON.parse(fetch.mock.calls[0][1].body).model).toBe(source.id);
	expect(compaction.details.modelKey).toBe(`magpie:openai-responses:${source.id}`);
	session.appendCompaction(compaction.summary, compaction.firstKeptEntryId, compaction.tokensBefore, compaction.details);
	session.appendMessage({ role: "user", content: "continue", timestamp: 1 });
	const replay = async () => handlers.get("before_provider_request")!({ payload: { model: source.id, input: await input() } }, ctx);
	expect((await replay()).input).toContainEqual({ type: "compaction", encrypted_content: "claude-sealed" });
	ctx.model = source;
	expect((await replay()).input).toContainEqual({ type: "compaction", encrypted_content: "claude-sealed" });
	expect(ctx.abort).not.toHaveBeenCalled();
	const changed = parseModels({ data: [{ id: "claude2/claude-opus-5-5", owned_by: "claude2", native_endpoints: ["/v1/responses"] }] }, "http://127.0.0.1:3425");
	ctx.model = changed.find(model => model.magpieAliasTarget)!;
	expect((await replay()).input).toEqual([]);
	expect(ctx.abort).toHaveBeenCalledOnce();
});

it("shows the automatic exact allowlist without a config file or network", async () => {
	const { commands, ctx } = harness();
	const fetch = vi.fn();
	vi.stubGlobal("fetch", fetch);
	await commands.get("magpie-native-compaction").handler("", ctx);
	expect(ctx.ui.notify).toHaveBeenCalledWith(
		`Enabled for magpie/${model.id}. Fallback to built-in: on. Allowlist: ${model.id}.`, "info",
	);
	expect(fetch).not.toHaveBeenCalled();
});

it("does not enable a stale selected model absent from the registry", async () => {
	const { handlers, ctx, event } = harness();
	vi.spyOn(ctx.modelRegistry, "getAll").mockReturnValue([]);
	const fetch = vi.fn();
	vi.stubGlobal("fetch", fetch);
	expect(await handlers.get("session_before_compact")!(event(), ctx)).toBeUndefined();
	expect(fetch).not.toHaveBeenCalled();
});

it.each([{ enabled: false }, { models: [] }])("uses built-in compaction for explicit optout %j", async config => {
	saveConfig(config);
	const { handlers, ctx, event } = harness();
	const fetch = vi.fn();
	vi.stubGlobal("fetch", fetch);
	expect(await handlers.get("session_before_compact")!(event(), ctx)).toBeUndefined();
	expect(fetch).not.toHaveBeenCalled();
});

it("defaults to fallback only before a checkpoint and cancels failures after it", async () => {
	const { handlers, session, ctx, event, input } = harness();
	const fetch = vi.fn().mockImplementation(async () => new Response("native compaction unsupported", { status: 400 }));
	vi.stubGlobal("fetch", fetch);
	expect(await handlers.get("session_before_compact")!(event(), ctx)).toBeUndefined();
	expect(session.getBranch().some(entry => entry.type === "compaction")).toBe(false);
	expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("falling back"), "warning");
	fetch.mockResolvedValueOnce(Response.json({ output: [{ type: "compaction", encrypted_content: "sealed" }] }));
	const { compaction } = await handlers.get("session_before_compact")!(event(), ctx);
	session.appendCompaction(compaction.summary, compaction.firstKeptEntryId, compaction.tokensBefore, compaction.details);
	session.appendMessage({ role: "user", content: "continue", timestamp: 1 });
	expect(await handlers.get("session_before_compact")!(event(), ctx)).toEqual({ cancel: true });
	expect(fetch).toHaveBeenCalledTimes(3);
	const payload = await handlers.get("before_provider_request")!({ payload: { input: await input() } }, ctx);
	expect(payload.input).toContainEqual({ type: "compaction", encrypted_content: "sealed" });
});

it("pairs the resolved login key with its gateway, not a stale selected model endpoint", async () => {
	saveConfig({ enabled: true, models: [model.id], fallbackToBuiltin: false });
	const { handlers, ctx, event } = harness();
	vi.spyOn(ctx.modelRegistry, "getApiKeyAndHeaders").mockResolvedValue({
		ok: true, apiKey: "saved-key", baseUrl: "https://saved-gateway.example/v1", headers: {},
	});
	const fetch = vi.fn().mockResolvedValue(Response.json({ output: [{ type: "compaction", encrypted_content: "sealed" }] }));
	vi.stubGlobal("fetch", fetch);
	const result = await handlers.get("session_before_compact")!(event(), ctx);
	expect(result.compaction).toBeDefined();
	expect(fetch).toHaveBeenCalledOnce();
	expect(fetch.mock.calls[0][0]).toBe("https://saved-gateway.example/v1/responses");
	expect(new Headers(fetch.mock.calls[0][1].headers).get("authorization")).toBe("Bearer saved-key");
	expect(ctx.model?.baseUrl).toBe("http://127.0.0.1:3425/v1");
});

it("uses ordinary compaction for a non-eligible model and cancels on bad configuration", async () => {
	const { handlers, ctx, event } = harness();
	ctx.model = { ...model, id: "deepseek/chat" };
	const fetch = vi.fn();
	vi.stubGlobal("fetch", fetch);
	expect(await handlers.get("session_before_compact")!(event(), ctx)).toBeUndefined();
	saveConfig({ enabled: "true" });
	expect(await handlers.get("session_before_compact")!(event(), ctx)).toEqual({ cancel: true });
	expect(fetch).not.toHaveBeenCalled();
});

const COMMUNICATOR = "codex/gpt-communicator";
type ResponsesBody = { input: Record<string, any>[]; [key: string]: unknown };

/**
 * Real Pi sessions on one session log, with a gateway that answers from `outputs` and seals every compaction. An output
 * with an `error` fails the request; the communicator model answers every request with a numbered clear reply.
 */
function piGateway(outputs: Record<string, unknown>[]) {
	const origin = "http://127.0.0.1:3425";
	const fixture = { id: "codex/gpt-fixture", native_endpoints: ["/v1/responses"], reasoning_levels: ["low", "high"], context_window: 200000,
		modalities: { input: ["text", "image"] } };
	const catalog = { data: [fixture, { id: COMMUNICATOR, native_endpoints: ["/v1/responses"] }] };
	/** What the gateway says the fixture model accepts, for the sessions opened afterwards. */
	const advertise = (...input: string[]) => { fixture.modalities.input = input; };
	let rewrites = 0;
	const requests: ResponsesBody[] = [];
	const compactions: ResponsesBody[] = [];
	vi.stubEnv("PI_OFFLINE", undefined);
	vi.stubEnv("MAGPIE_BASE_URL", origin);
	vi.stubEnv("MAGPIE_API_KEY", "fixture-key");
	vi.stubGlobal("fetch", vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		const request = new Request(input, init);
		if (request.url === `${origin}/v1/models`) return Response.json(catalog);
		if (request.url !== `${origin}/v1/responses`) throw new Error("Unexpected network request");
		const body = await request.json() as ResponsesBody;
		if (body.input.at(-1)?.type === "compaction_trigger") {
			compactions.push(body);
			return Response.json({ output: [{ type: "compaction", encrypted_content: `sealed-${compactions.length}` }] });
		}
		const rewrite = body.model === COMMUNICATOR;
		if (!rewrite) requests.push(body);
		const item: Record<string, unknown> | undefined = rewrite ? answer(`msg_clear_${++rewrites}`, `Clear reply ${rewrites}.`) : outputs.shift();
		if (!item) throw new Error("Unexpected model request");
		if (item.error) return Response.json({ error: item.error }, { status: 400 });
		const events = [
			{ type: "response.output_item.added", output_index: 0, item },
			{ type: "response.output_item.done", output_index: 0, item },
			{ type: "response.completed", response: { id: "resp", status: "completed", usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } } },
		];
		return new Response(events.map(data => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`).join(""),
			{ headers: { "content-type": "text/event-stream" } });
	}));
	const sessionManager = SessionManager.inMemory(project);
	const open = async (extension: ExtensionFactory = () => {}, options: { factories?: ExtensionFactory[]; autoCompact?: boolean; blockImages?: boolean } = {}) => (await createMagpieTestSession({
		cwd: project, agentDir, modelsStorePath: join(agentDir, "models-cache.json"), sessionManager,
		model: parseModels(catalog, origin)[0], thinkingLevel: "high", noTools: "builtin",
		settings: { defaultTools: [], compaction: { enabled: options.autoCompact === true, keepRecentTokens: 1 }, retry: { enabled: false },
			images: { blockImages: options.blockImages === true } },
		extensionFactories: options.factories ?? [magpie, extension],
		// Spokesman rewrites only in sessions with a user interface.
		bindExtensions: { mode: options.factories ? "rpc" : "print", onError: error => { throw new Error(error.error); } },
	})).session;
	return { requests, compactions, sessionManager, advertise, open };
}
const answer = (id: string, text: string) => ({ type: "message", id, role: "assistant", status: "completed",
	content: [{ type: "output_text", text, annotations: [] }] });
const userItem = (text: string) => ({ role: "user", content: [{ type: "input_text", text }] });

it("sends a real Pi session's prompt, checkpoint and later turns after native compaction", async () => {
	const { requests, compactions, sessionManager, open } = piGateway([
		answer("msg_1", "First answer."), answer("msg_2", "Kept answer."),
		{ type: "function_call", id: "fc_1", call_id: "call_1", name: "lookup", arguments: '{"key":"a"}', status: "completed" },
		answer("msg_3", "[internal] Tool answer."), answer("msg_4", "Resumed answer."), answer("msg_5", "Last answer."),
	]);
	const extension = (pi: ExtensionAPI) => {
		pi.registerTool({ name: "lookup", label: "Lookup", description: "Look up a key.",
			parameters: { type: "object", properties: { key: { type: "string" } }, required: ["key"] } as any,
			execute: async () => ({ content: [{ type: "text", text: "value of a" }], details: undefined }) });
		// Like Spokesman: the session keeps an internal marker that only the context handler removes.
		pi.on("context", event => ({ messages: event.messages.map(message => message.role !== "assistant" ? message : {
			...message, content: message.content.map(part => part.type === "text" ? { ...part, text: part.text.replace("[internal] ", "") } : part),
		}) }));
	};
	const sessions: AgentSession[] = [];
	try {
		let session = await open(extension);
		sessions.push(session);
		await session.prompt("First question.");
		await session.prompt("Second question.");
		const prompt = requests[0].input[0];
		expect(prompt).toEqual({ role: "developer", content: session.systemPrompt });
		expect(session.systemPrompt).not.toBe("");
		await session.compact();
		const replacement = [userItem("First question."), userItem("Second question."), { type: "compaction", encrypted_content: "sealed-1" }];

		await session.prompt("Use the tool.");
		const toolCall = { type: "function_call", id: "fc_1", call_id: "call_1", name: "lookup", arguments: '{"key":"a"}', status: "completed" };
		const toolResult = { type: "function_call_output", call_id: "call_1", output: "value of a" };
		expect(requests[2].input).toEqual([prompt, ...replacement, userItem("Use the tool.")]);
		expect(requests[3].input).toEqual([...requests[2].input, toolCall, toolResult]);
		expect(requests[3].tools).toEqual(requests[0].tools);

		// The log now holds an existing checkpoint; a reopened session extends the same prefix.
		session.dispose();
		session = await open(extension);
		sessions.push(session);
		await session.prompt("Continue.");
		expect(requests[4].input.slice(0, requests[3].input.length)).toEqual(requests[3].input);
		expect(JSON.stringify(requests[4].input).startsWith(JSON.stringify(requests[3].input).slice(0, -1))).toBe(true);
		expect(requests[4].input.slice(requests[3].input.length)).toEqual([
			expect.objectContaining({ role: "assistant", content: [{ type: "output_text", text: "Tool answer.", annotations: [] }] }),
			userItem("Continue."),
		]);

		await session.compact();
		for (const compaction of compactions) {
			expect(compaction.instructions).toBe("");
			expect(compaction.input.filter(item => item.role === "developer" || item.role === "system")).toEqual([]);
		}
		const latest = sessionManager.getBranch().findLast(entry => entry.type === "compaction");
		const second = [
			...replacement.slice(0, 2), userItem("Use the tool."), userItem("Continue."), { type: "compaction", encrypted_content: "sealed-2" },
		];
		expect(latest?.details).toMatchObject({ replacementHistory: second });
		await session.prompt("Finish.");
		expect(requests[5].input).toEqual([prompt, ...second, userItem("Finish.")]);
		expect(requests).toHaveLength(6);
	} finally {
		for (const session of sessions) session.dispose();
	}
}, 15_000);

it("sends nothing when another extension removes the checkpoint from a real Pi session's context", async () => {
	const { requests, open } = piGateway([answer("msg_1", "First answer."), answer("msg_2", "Kept answer.")]);
	const session = await open(pi => {
		pi.on("context", event => ({ messages: event.messages.slice(-1) }));
	});
	try {
		await session.prompt("First question.");
		await session.prompt("Second question.");
		await session.compact();
		await session.prompt("New question.");
		expect(requests).toHaveLength(2);
		expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
	} finally {
		session.dispose();
	}
}, 15_000);

describe.each([["Magpie", [magpie, spokesman]], ["Spokesman", [spokesman, magpie]]] as const)("with %s loaded first", (_first, order) => {
	const factories = [...order];
	const sealed = (index: number) => ({ type: "compaction", encrypted_content: `sealed-${index}` });
	const trigger = { type: "compaction_trigger" };
	const clear = (index: number) => expect.objectContaining({
		role: "assistant", content: [{ type: "output_text", text: `Clear reply ${index}.`, annotations: [] }],
	});
	const storedReplies = (manager: SessionManager) => manager.getEntries().flatMap(entry =>
		entry.type === "message" && entry.message.role === "assistant" ? entry.message.content.flatMap(part => part.type === "text" ? [part.text] : []) : []);
	beforeEach(() => writeFileSync(join(agentDir, "spokesman.json"), JSON.stringify({ default: `magpie/${COMMUNICATOR}`, mode: "always" })));

	it("compacts the replies as Spokesman shows them, again after reopening and after /tree", async () => {
		const { requests, compactions, sessionManager, open } = piGateway(["One", "Two", "Three", "Four", "Five"].map((text, index) => answer(`msg_${index}`, `Dense ${text}.`)));
		const sessions: AgentSession[] = [];
		try {
			let session = await open(undefined, { factories });
			sessions.push(session);
			await session.prompt("First question.");
			await session.prompt("Second question.");
			await session.compact();
			expect(storedReplies(sessionManager)).toEqual([1, 2].map(index => `${HIDDEN_ORIGINAL_MARKER}Clear reply ${index}.`));
			expect(compactions[0]?.input).toEqual([userItem("First question."), clear(1), userItem("Second question."), clear(2), trigger]);

			session.dispose();
			session = await open(undefined, { factories });
			sessions.push(session);
			const replacement = [userItem("First question."), userItem("Second question."), sealed(1)];
			await session.prompt("Third question.");
			await session.compact();
			expect(compactions[1]?.input).toEqual([...replacement, userItem("Third question."), clear(3), trigger]);

			const third = sessionManager.getEntries().find(entry =>
				entry.type === "message" && entry.message.role === "user" && JSON.stringify(entry.message.content).includes("Third question."))!;
			await session.navigateTree(third.id);
			await session.prompt("Other question.");
			await session.prompt("Last question.");
			expect(requests[4]?.input.slice(1)).toEqual([...replacement, userItem("Other question."), clear(4), userItem("Last question.")]);
			await session.compact();
			expect(compactions[2]?.input).toEqual([
				...replacement, userItem("Other question."), clear(4), userItem("Last question."), clear(5), trigger,
			]);
			expect(JSON.stringify(compactions)).not.toContain("spokesman:rewritten");
			for (const compaction of compactions) expect(compaction).not.toHaveProperty("tools");
		} finally {
			for (const session of sessions) session.dispose();
		}
	}, 15_000);

	it("sends every message once and in order when Pi compacts and retries after an overflow", async () => {
		const { requests, compactions, open } = piGateway([
			answer("msg_1", "Dense one."), { error: { message: "Your input exceeds the context window of this model.", code: "context_length_exceeded" } },
			answer("msg_2", "Dense two."), answer("msg_3", "Dense three."),
		]);
		const session = await open(undefined, { factories, autoCompact: true });
		try {
			await session.prompt("First question.");
			await session.prompt("Second question.");
			expect(compactions).toHaveLength(1);
			expect(compactions[0]?.input).toEqual([userItem("First question."), clear(1), userItem("Second question."), trigger]);
			const replacement = [userItem("First question."), userItem("Second question."), sealed(1)];
			expect(requests).toHaveLength(3);
			expect(requests[2]?.input.slice(1)).toEqual(replacement);
			await session.prompt("Third question.");
			await session.compact();
			expect(compactions[1]?.input).toEqual([...replacement, clear(2), userItem("Third question."), clear(3), trigger]);
		} finally {
			session.dispose();
		}
	}, 15_000);
});

describe("images in a real Pi session", () => {
	const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
	const image = { type: "image" as const, data, mimeType: "image/png" };
	const sentImage = { type: "input_image", detail: "auto", image_url: `data:image/png;base64,${data}` };
	const blocked = { type: "input_text", text: "Image reading is disabled." };
	const omitted = { type: "input_text", text: "(image omitted: model does not support images)" };
	const question = (...parts: object[]) => ({ role: "user", content: [{ type: "input_text", text: "What is this?" }, ...parts] });
	const gateway = () => piGateway([
		{ type: "function_call", id: "fc_1", call_id: "call_1", name: "screenshot", arguments: "{}", status: "completed" },
		answer("msg_1", "A dot."), answer("msg_2", "Second answer."), answer("msg_3", "Third answer."), answer("msg_4", "Fourth answer."),
	]);
	const screenshot = (pi: ExtensionAPI) => pi.registerTool({ name: "screenshot", label: "Screenshot", description: "Take a screenshot.",
		parameters: { type: "object", properties: {} } as any,
		execute: async () => ({ content: [{ type: "text", text: "captured" }, image], details: undefined }) });

	it("are left out of the compaction request while Pi blocks them", async () => {
		const { requests, compactions, open } = gateway();
		const session = await open(screenshot, { blockImages: true });
		try {
			await session.prompt("What is this?", { images: [image, image] });
			await session.compact();
			const sent = requests[1]!.input.slice(1);
			expect(sent).toEqual([question(blocked), expect.objectContaining({ type: "function_call" }),
				{ type: "function_call_output", call_id: "call_1", output: "captured\nImage reading is disabled." }]);
			expect(compactions[0]?.input).toEqual([...sent, expect.objectContaining({ role: "assistant" }), { type: "compaction_trigger" }]);
			expect(JSON.stringify(compactions)).not.toContain(data);
		} finally {
			session.dispose();
		}
	}, 15_000);

	it("are left out of the replayed history only while Pi blocks them", async () => {
		const { requests, compactions, sessionManager, open } = gateway();
		const session = await open(screenshot);
		try {
			await session.prompt("What is this?", { images: [image, image] });
			await session.compact();
			expect(compactions[0]?.input[0]).toEqual(question(sentImage, sentImage));
			expect(compactions[0]?.input[2]).toMatchObject({ output: [{ type: "input_text", text: "captured" }, sentImage] });
			const checkpoint = () => sessionManager.getBranch().findLast(entry => entry.type === "compaction");
			const stored = structuredClone(checkpoint());
			const opaque = { type: "compaction", encrypted_content: "sealed-1" };
			expect(stored?.details).toMatchObject({ replacementHistory: [question(sentImage, sentImage), opaque] });

			session.settingsManager.setBlockImages(true);
			await session.prompt("Second question.");
			await session.prompt("Third question.");
			expect(requests[2]?.input.slice(1)).toEqual([question(blocked), opaque, userItem("Second question.")]);
			expect(requests[3]?.input.slice(0, requests[2]!.input.length)).toEqual(requests[2]?.input);
			expect(checkpoint()).toEqual(stored);

			session.settingsManager.setBlockImages(false);
			await session.prompt("Fourth question.");
			expect(requests[4]?.input.slice(1, 3)).toEqual([question(sentImage, sentImage), opaque]);

			session.settingsManager.setBlockImages(true);
			await session.compact();
			expect(compactions[1]?.input.slice(0, 3)).toEqual([question(blocked), opaque, userItem("Second question.")]);
			expect(JSON.stringify(compactions[1])).not.toContain(data);
		} finally {
			session.dispose();
		}
	}, 15_000);

	it.each([
		["", false, omitted.text, "(tool image omitted: model does not support images)"],
		[" while Pi blocks them", true, blocked.text, blocked.text],
	])("are Pi's text in the compaction request and history of a model without image input%s", async (_when, blockImages, text, toolText) => {
		const { requests, compactions, sessionManager, advertise, open } = gateway();
		advertise("text");
		const session = await open(screenshot, { blockImages });
		try {
			await session.prompt("What is this?", { images: [image, image] });
			await session.compact();
			const sent = requests[1]!.input.slice(1);
			expect(sent).toEqual([question({ type: "input_text", text }), expect.objectContaining({ type: "function_call" }),
				{ type: "function_call_output", call_id: "call_1", output: `captured\n${toolText}` }]);
			expect(compactions[0]?.input).toEqual([...sent, expect.objectContaining({ role: "assistant" }), { type: "compaction_trigger" }]);
			expect(sessionManager.getBranch().findLast(entry => entry.type === "compaction")?.details)
				.toMatchObject({ replacementHistory: [sent[0], { type: "compaction", encrypted_content: "sealed-1" }] });
		} finally {
			session.dispose();
		}
	}, 15_000);

	it("are Pi's text when a model without image input replays a checkpoint that holds them", async () => {
		const { requests, compactions, sessionManager, advertise, open } = gateway();
		const sessions: AgentSession[] = [];
		try {
			let session = await open(screenshot);
			sessions.push(session);
			await session.prompt("What is this?", { images: [image, image] });
			await session.compact();
			const checkpoint = () => sessionManager.getBranch().findLast(entry => entry.type === "compaction");
			const stored = structuredClone(checkpoint());
			const opaque = { type: "compaction", encrypted_content: "sealed-1" };
			expect(stored?.details).toMatchObject({ replacementHistory: [question(sentImage, sentImage), opaque] });

			session.dispose();
			advertise("text");
			session = await open(screenshot);
			sessions.push(session);
			// Pi converts the repeated question itself, after the checkpoint.
			await session.prompt("What is this?", { images: [image, image] });
			const asked = requests[2]!.input.at(-1);
			expect(asked).toEqual(question(omitted));
			expect(requests[2]?.input.slice(1)).toEqual([asked, opaque, asked]);
			expect(checkpoint()).toEqual(stored);

			session.settingsManager.setBlockImages(true);
			await session.prompt("Third question.");
			expect(requests[3]?.input.slice(1, 4)).toEqual([question(blocked), opaque, question(blocked)]);
			session.settingsManager.setBlockImages(false);
			await session.compact();
			expect(compactions[1]?.input.slice(0, 3)).toEqual([asked, opaque, asked]);
			expect(JSON.stringify(compactions[1])).not.toContain(data);
		} finally {
			for (const session of sessions) session.dispose();
		}
	}, 15_000);
});

it("loads and registers compaction from the Magpie directory alone", () => {
	const extensions = join(root, "extensions");
	mkdirSync(extensions);
	cpSync(resolve("extensions/magpie-provider"), join(extensions, "magpie-provider"), { recursive: true });
	symlinkSync(resolve("node_modules"), join(root, "node_modules"), "dir");
	writeFileSync(join(root, "package.json"), '{"type":"module"}');
	const entry = pathToFileURL(join(extensions, "magpie-provider/index.ts")).href;
	const script = `
		import assert from 'node:assert/strict';
		globalThis.fetch = () => { throw new Error('No network allowed'); };
		const { default: extension } = await import(${JSON.stringify(entry)});
		const events = [], commands = [], providers = [], tools = [];
		await extension({ registerProvider: p => providers.push(p), on: n => events.push(n), registerCommand: n => commands.push(n), registerTool: t => tools.push(t.name) });
		assert.equal(providers[0].id, 'magpie');
		assert.ok(tools.includes('magpie_quota'));
		assert.ok(events.includes('session_before_compact'));
		assert.ok(events.includes('before_provider_request'));
		assert.ok(commands.includes('magpie-native-compaction'));
	`;
	expect(() => execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], {
		cwd: root, env: { ...process.env, PI_OFFLINE: "1", MAGPIE_BASE_URL: "http://127.0.0.1:3425", MAGPIE_API_KEY: "", PI_CODING_AGENT_DIR: agentDir }, timeout: 15000,
		stdio: "pipe",
	})).not.toThrow();
	// The outer deadline must exceed the child process's 15-second SDK-loading bound.
}, 20_000);
