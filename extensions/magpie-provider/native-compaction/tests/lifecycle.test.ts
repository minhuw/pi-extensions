import { afterEach, describe, expect, it, vi } from "vitest";
import { createEventBus, SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, type Model } from "@earendil-works/pi-ai";
import { piInput } from "../../tests/helpers/replay.ts";
import { registerNativeCompaction, type MagpieCompactionConfig } from "../lifecycle.ts";
import {
	MAX_COMPACT_RESPONSE_BYTES,
	modelKey,
	NATIVE_COMPACTION_KIND,
	NATIVE_COMPACTION_VERSION,
} from "../native-compaction.ts";

const model = (provider = "magpie", id = "test-model"): Model<any> => ({
	provider, api: "openai-responses", id, name: "Test",
	baseUrl: "https://gateway.example/v1", reasoning: true, input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000,
});
const opaque = { type: "compaction", encrypted_content: "sealed" };

function registration(overrides: Partial<MagpieCompactionConfig> = {}, brokenConfig = false) {
	const handlers: Record<string, (event: any, ctx: ExtensionContext) => any> = {};
	const commands: Record<string, any> = {};
	const config: MagpieCompactionConfig = {
		enabled: true, models: ["test-model"], fallbackToBuiltin: true, ...overrides,
	};
	const pi = {
		on: (name: string, handler: any) => { handlers[name] = handler; },
		registerCommand: (name: string, command: any) => { commands[name] = command; },
		appendEntry: () => {},
		getAllTools: () => [],
		getSettings: () => ({}),
		events: createEventBus(),
	} as unknown as ExtensionAPI;
	registerNativeCompaction(pi, () => {
		if (brokenConfig) throw new Error("bad config");
		return config;
	});
	return { handlers, commands };
}

function fixture(
	current: string | Model<any> = "magpie",
	checkpoint?: string | Model<any>,
	malformed = false,
) {
	const currentModel = typeof current === "string" ? model(current) : current;
	const checkpointModel = typeof checkpoint === "string" ? model(checkpoint) : checkpoint;
	const session = SessionManager.inMemory();
	const firstId = session.appendMessage({ role: "user", content: "task", timestamp: 0 });
	if (checkpointModel) session.appendCompaction("marker", firstId, 100, {
		kind: NATIVE_COMPACTION_KIND, version: NATIVE_COMPACTION_VERSION, endpoint: "responses",
		modelKey: modelKey(checkpointModel), replacementHistory: malformed ? [] : [opaque],
	});
	const abort = vi.fn();
	const notify = vi.fn();
	const auth = vi.fn(async () => ({ ok: true, apiKey: "secret", headers: {} }));
	const ctx = {
		model: currentModel, sessionManager: session, abort, hasUI: true, ui: { notify },
		modelRegistry: { getApiKeyAndHeaders: auth },
	} as unknown as ExtensionContext;
	const event = {
		type: "session_before_compact", branchEntries: session.getBranch(), reason: "manual", willRetry: false,
		preparation: { firstKeptEntryId: firstId, tokensBefore: 100 }, signal: new AbortController().signal,
	};
	const payload = { model: currentModel.id, input: ["stale"], messages: ["stale"], previous_response_id: "stale" };
	return { ctx, event, payload, abort, notify, auth };
}

afterEach(() => vi.unstubAllGlobals());

describe("Magpie-owned lifecycle", () => {
	it("replays, strips local markers, and compacts healthy Magpie checkpoints", async () => {
		const { handlers } = registration();
		const f = fixture("magpie", "magpie");
		const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ output: [opaque] }));
		vi.stubGlobal("fetch", fetchMock);
		const payload = { ...f.payload, input: await piInput(f.ctx, [handlers.context!]) };
		expect(handlers.before_provider_request!({ payload }, f.ctx)).toEqual({ model: "test-model", input: [opaque] });
		expect(handlers.context!({ messages: [{ role: "compactionSummary" }, { role: "user" }] }, f.ctx)).toEqual({
			messages: [expect.objectContaining({ role: "custom", customType: NATIVE_COMPACTION_KIND }), { role: "user" }],
		});
		const compact = await handlers.session_before_compact!(f.event, f.ctx);
		expect(compact.compaction.details.modelKey).toBe(modelKey(model("magpie")));
		expect(compact.compaction.summary).toContain("Magpie");
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(fetchMock.mock.calls[0]?.[0]).toBe("https://gateway.example/v1/responses");
		expect(f.abort).not.toHaveBeenCalled();
	});

	it("ignores non-Magpie sessions without native checkpoints", async () => {
		const { handlers } = registration();
		const f = fixture("other");
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		expect(handlers.before_provider_request!({ payload: f.payload }, f.ctx)).toBeUndefined();
		expect(handlers.context!({ messages: [{ role: "compactionSummary" }, { role: "user" }] }, f.ctx)).toBeUndefined();
		expect(await handlers.session_before_compact!(f.event, f.ctx)).toBeUndefined();
		expect(fetchMock).not.toHaveBeenCalled();
		expect(f.abort).not.toHaveBeenCalled();
	});

	it("resolves Magpie selection aliases to their physical checkpoint and request target", async () => {
		const target = model("magpie", "auto/gpt-6-astra");
		const alias = { ...target, id: "gpt-6-astra", magpieAliasTarget: target.id };
		const { handlers } = registration({ models: [target.id] });
		const f = fixture(alias, target);
		const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ output: [opaque] }));
		vi.stubGlobal("fetch", fetchMock);
		const payload = { ...f.payload, input: await piInput(f.ctx, [handlers.context!]) };
		expect(handlers.before_provider_request!({ payload }, f.ctx)).toEqual({ model: alias.id, input: [opaque] });
		const compact = await handlers.session_before_compact!(f.event, f.ctx);
		expect(compact.compaction.details.modelKey).toBe(modelKey(target));
		expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).model).toBe(target.id);
		expect(f.abort).not.toHaveBeenCalled();
	});

	it.each([{ enabled: false }, { models: [] }])("replays existing checkpoints despite %j, but creates no new ones", async (config) => {
		const { handlers } = registration(config);
		const f = fixture("magpie", "magpie");
		const payload = { ...f.payload, input: await piInput(f.ctx, [handlers.context!]) };
		expect(handlers.before_provider_request!({ payload }, f.ctx).input).toEqual([opaque]);
		expect(await handlers.session_before_compact!(f.event, f.ctx)).toEqual({ cancel: true });
		expect(f.auth).not.toHaveBeenCalled();
		const fresh = fixture("magpie");
		expect(await handlers.session_before_compact!(fresh.event, fresh.ctx)).toBeUndefined();
	});

	it.each([
		["magpie", "other"],
		["other", "magpie"],
	])("blocks model/checkpoint mismatch %s/%s", async (current, checkpoint) => {
		const { handlers } = registration();
		const f = fixture(current, checkpoint);
		expect(handlers.before_provider_request!({ payload: f.payload }, f.ctx)).toEqual({ model: "test-model", input: [] });
		expect(f.abort).toHaveBeenCalledOnce();
		expect(await handlers.session_before_compact!(f.event, f.ctx)).toEqual({ cancel: true });
		expect(f.auth).not.toHaveBeenCalled();
	});

	it("fails closed on malformed recognized checkpoints in Magpie scope", async () => {
		const { handlers } = registration();
		const f = fixture("magpie", "magpie", true);
		expect(handlers.before_provider_request!({ payload: f.payload }, f.ctx).input).toEqual([]);
		expect(f.abort).toHaveBeenCalledOnce();
		expect(await handlers.session_before_compact!(f.event, f.ctx)).toEqual({ cancel: true });
		expect(f.auth).not.toHaveBeenCalled();
	});

	it.each([false, true])("guards foreign history after its owning extension is removed (malformed=%s)", async (malformed) => {
		const { handlers } = registration();
		const f = fixture("third-party", "removed-provider", malformed);
		expect(handlers.before_provider_request!({ payload: f.payload }, f.ctx).input).toEqual([]);
		expect(f.abort).toHaveBeenCalledOnce();
		expect(await handlers.session_before_compact!(f.event, f.ctx)).toEqual({ cancel: true });
		expect(f.auth).not.toHaveBeenCalled();
	});

	it("fails closed on malformed foreign checkpoints even when the foreign provider matches", async () => {
		const { handlers } = registration();
		const f = fixture("removed-provider", "removed-provider", true);
		expect(handlers.before_provider_request!({ payload: f.payload }, f.ctx).input).toEqual([]);
		expect(f.abort).toHaveBeenCalledOnce();
		expect(await handlers.session_before_compact!(f.event, f.ctx)).toEqual({ cancel: true });
		expect(f.auth).not.toHaveBeenCalled();
	});

	it("cancels rather than throwing on configuration errors", async () => {
		const { handlers } = registration({}, true);
		const f = fixture("magpie");
		expect(await handlers.session_before_compact!(f.event, f.ctx)).toEqual({ cancel: true });
		expect(f.auth).not.toHaveBeenCalled();
	});

	it.each([
		{ checkpoint: undefined, fallbackToBuiltin: true, expected: undefined },
		{ checkpoint: undefined, fallbackToBuiltin: false, expected: { cancel: true } },
		{ checkpoint: "magpie", fallbackToBuiltin: true, expected: { cancel: true } },
	])("limits failure fallback: %j", async ({ checkpoint, fallbackToBuiltin, expected }) => {
		const { handlers } = registration({ fallbackToBuiltin });
		const f = fixture("magpie", checkpoint);
		f.auth.mockRejectedValue(new Error("authentication failed"));
		expect(await handlers.session_before_compact!(f.event, f.ctx)).toEqual(expected);
	});

	it("cancels an aborted compaction without falling back", async () => {
		const { handlers } = registration();
		const f = fixture("magpie");
		f.event.signal = AbortSignal.abort();
		f.auth.mockRejectedValue(new Error("aborted"));
		expect(await handlers.session_before_compact!(f.event, f.ctx)).toEqual({ cancel: true });
	});

	it("registers /magpie-native-compaction and retains argument validation", async () => {
		const { commands } = registration();
		const f = fixture("magpie");
		await commands["magpie-native-compaction"].handler("unexpected", f.ctx);
		expect(f.notify).toHaveBeenLastCalledWith("Usage: /magpie-native-compaction", "error");
		await commands["magpie-native-compaction"].handler("", f.ctx);
		expect(f.notify).toHaveBeenLastCalledWith(expect.stringContaining("Enabled for magpie/test-model"), "info");
	});

	it("notifies with error instead of throwing when /magpie-native-compaction encounters a configuration error", async () => {
		const { commands } = registration({}, true);
		const f = fixture("magpie");
		await expect(commands["magpie-native-compaction"].handler("", f.ctx)).resolves.toBeUndefined();
		expect(f.notify).toHaveBeenCalledOnce();
		expect(f.notify).toHaveBeenCalledWith(
			"Magpie native compaction configuration failed: bad config",
			"error",
		);
	});

	it("sanitizes upstream HTTP error bodies in UI notifications for both fallback and cancel paths", async () => {
		const secretToken = "synthetic-lifecycle-secret-token";
		const statusSecret = "synthetic-status-secret";
		const fetchMock = vi.fn<typeof fetch>(async () =>
			new Response(
				JSON.stringify({ error: { message: `auth_unavailable: secret=${secretToken}` } }),
				{ status: 503, statusText: statusSecret },
			),
		);
		vi.stubGlobal("fetch", fetchMock);

		const { handlers: fallbackHandlers } = registration({ fallbackToBuiltin: true });
		const fresh = fixture("magpie");
		expect(await fallbackHandlers.session_before_compact!(fresh.event, fresh.ctx)).toBeUndefined();
		expect(fresh.notify).toHaveBeenCalledWith(
			"Magpie native compaction failed; falling back to Pi's built-in summarizer. HTTP 503 (auth_unavailable).",
			"warning",
		);
		expect(String(fresh.notify.mock.calls[0]?.[0])).not.toContain(secretToken);
		expect(String(fresh.notify.mock.calls[0]?.[0])).not.toContain(statusSecret);

		const { handlers: strictHandlers } = registration({ fallbackToBuiltin: false });
		const strict = fixture("magpie");
		expect(await strictHandlers.session_before_compact!(strict.event, strict.ctx)).toEqual({ cancel: true });
		expect(strict.notify).toHaveBeenCalledWith(
			"Magpie native compaction failed: HTTP 503 (auth_unavailable).",
			"error",
		);
		expect(String(strict.notify.mock.calls[0]?.[0])).not.toContain(secretToken);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("sanitizes SSE stream errors and oversized responses in UI notifications", async () => {
		const secretToken = "synthetic-stream-secret-token";
		const { handlers } = registration({ fallbackToBuiltin: false });

		const sseFetch = vi.fn<typeof fetch>(async () =>
			new Response(
				`data: ${JSON.stringify({ type: "error", error: { message: `auth_unavailable: ${secretToken}` } })}\n\n`,
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			),
		);
		vi.stubGlobal("fetch", sseFetch);
		const sseFixture = fixture("magpie");
		expect(await handlers.session_before_compact!(sseFixture.event, sseFixture.ctx)).toEqual({ cancel: true });
		expect(sseFixture.notify).toHaveBeenCalledWith("Magpie native compaction failed: auth_unavailable.", "error");
		expect(String(sseFixture.notify.mock.calls[0]?.[0])).not.toContain(secretToken);

		const cancel = vi.fn();
		const oversizedBody = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(new Uint8Array(1024));
			},
			cancel,
		});
		const oversizedFetch = vi.fn<typeof fetch>(async () =>
			new Response(oversizedBody, {
				status: 200,
				headers: {
					"content-type": "application/json",
					"content-length": String(MAX_COMPACT_RESPONSE_BYTES + 1),
				},
			}),
		);
		vi.stubGlobal("fetch", oversizedFetch);
		const oversizedFixture = fixture("magpie");
		expect(await handlers.session_before_compact!(oversizedFixture.event, oversizedFixture.ctx)).toEqual({ cancel: true });
		expect(oversizedFixture.notify).toHaveBeenCalledWith(
			"Magpie native compaction failed: response_too_large.",
			"error",
		);
		expect(cancel).toHaveBeenCalledOnce();
		expect(oversizedBody.locked).toBe(false);
	});
});

describe("replayed input", () => {
	const history = [{ role: "user", content: [{ type: "input_text", text: "retained question" }] }, opaque];
	const tool = (name: string) => ({ name, description: name, parameters: { type: "object", properties: {} } }) as any;
	const text = (value: string) => ({ role: "user", content: [{ type: "input_text", text: value }] });

	/** A session whose raw messages from before the checkpoint are still in Pi's context, as after a real compaction. */
	function compacted({ reasoning = true, checkpointType = "compaction" }: { reasoning?: boolean; checkpointType?: "compaction" | "custom" } = {}) {
		const current = { ...model(), reasoning };
		const session = SessionManager.inMemory();
		const answer = (value: string, timestamp: number) => session.appendMessage({
			...fauxAssistantMessage(value, { timestamp }), provider: current.provider, api: current.api, model: current.id, providerThinkingLevel: "low",
		});
		session.appendMessage({ role: "system", content: "", sections: { rules: "Pi rules", memory: "Pinned memory" }, toolsAdded: [tool("read")], timestamp: 1 });
		session.appendMessage({ role: "user", content: "summarized question", timestamp: 2 });
		const keptId = answer("<!-- rewritten -->\nkept answer", 3);
		session.appendMessage({ role: "user", content: "kept question", timestamp: 4 });
		const details = {
			kind: NATIVE_COMPACTION_KIND, version: NATIVE_COMPACTION_VERSION, endpoint: "responses",
			modelKey: modelKey(current), replacementHistory: history,
		};
		if (checkpointType === "compaction") session.appendCompaction("marker", keptId, 100, details);
		else session.appendCustomEntry(NATIVE_COMPACTION_KIND, details);
		const abort = vi.fn();
		const notify = vi.fn();
		const ctx = { model: current, sessionManager: session, abort, hasUI: true, ui: { notify } } as unknown as ExtensionContext;
		return { ctx, session, answer, abort, notify };
	}
	const prompt = { role: "developer", content: "Pi rules\n\nPinned memory" };

	it.each([["developer", true], ["system", false]] as const)("keeps Pi's leading %s prompt first and once", async (role, reasoning) => {
		const { handlers } = registration();
		const { ctx, session, abort } = compacted({ reasoning });
		session.appendMessage({ role: "user", content: "new question", timestamp: 5 });
		const input = await piInput(ctx, [handlers.context!]);
		expect(input[0]).toEqual({ ...prompt, role });
		expect(handlers.before_provider_request!({ payload: { input } }, ctx).input).toEqual([{ ...prompt, role }, ...history, text("new question")]);
		expect(abort).not.toHaveBeenCalled();
	});

	it.each(["compaction", "custom"] as const)("sends only what follows a %s checkpoint, even when queued messages share a timestamp", async (checkpointType) => {
		const { handlers } = registration();
		const { ctx, session } = compacted({ checkpointType });
		session.appendMessage({ role: "user", content: "queued with the kept question", timestamp: 4 });
		session.appendMessage({ role: "user", content: "new question", timestamp: 5 });
		const input = await piInput(ctx, [handlers.context!]);
		expect(handlers.before_provider_request!({ payload: { input } }, ctx).input).toEqual([
			prompt, ...history, text("queued with the kept question"), text("new question"),
		]);
	});

	it("leaves the kept messages in the context for later handlers, ahead of the checkpoint's place", () => {
		const { handlers } = registration();
		const { ctx, session } = compacted();
		session.appendMessage({ role: "user", content: "new question", timestamp: 5 });
		const messages = session.buildSessionProjection().messages.filter((message) => message.role !== "system");
		expect(handlers.context!({ messages }, ctx).messages).toEqual([
			expect.objectContaining({ role: "assistant", timestamp: 3 }),
			expect.objectContaining({ content: "kept question" }),
			expect.objectContaining({ role: "custom", customType: NATIVE_COMPACTION_KIND }),
			expect.objectContaining({ content: "new question" }),
		]);
	});

	it("keeps tool declarations, thinking levels, and later prompt changes that Pi puts into input", async () => {
		const { handlers } = registration();
		const { ctx, session, answer } = compacted();
		session.appendMessage({ role: "user", content: "new question", timestamp: 5 });
		answer("new answer", 6);
		session.appendMessage({ role: "system", content: "", sections: { memory: "Updated memory" }, toolsAdded: [tool("grep")], timestamp: 7 });
		session.appendMessage({ role: "user", content: "follow-up", timestamp: 8 });
		const input = await piInput(ctx, [handlers.context!], {
			supportsMidConvoSystemMessages: true, supportsAdditionalTools: true, configurationUpdateEffort: "high",
		});
		expect(handlers.before_provider_request!({ payload: { input } }, ctx).input).toEqual([
			{ type: "additional_tools", role: "developer", tools: [expect.objectContaining({ name: "read" }), expect.objectContaining({ name: "grep" })] },
			{ ...prompt, content: "Pi rules\n\nUpdated memory" },
			...history,
			text("new question"),
			{ type: "configuration_update", reasoning: { effort: "low" } },
			expect.objectContaining({ type: "message", role: "assistant", content: [{ type: "output_text", text: "new answer", annotations: [] }] }),
			text("follow-up"),
			{ type: "configuration_update", reasoning: { effort: "high" } },
		]);
	});

	it.each(["before", "after"])("sends the context as another extension's handler changed it %s this one", async (order) => {
		const { handlers } = registration();
		const { ctx, session, answer } = compacted();
		answer("<!-- rewritten -->\nnew answer", 5);
		session.appendMessage({ role: "user", content: "follow-up", timestamp: 6 });
		const strip = ({ messages }: any) => ({ messages: messages.map((message: any) => message.role !== "assistant" ? message : {
			...message, content: message.content.map((part: any) => ({ ...part, text: part.text.replace("<!-- rewritten -->\n", "") })),
		}) });
		const input = await piInput(ctx, order === "before" ? [strip, handlers.context!] : [handlers.context!, strip]);
		expect(handlers.before_provider_request!({ payload: { input } }, ctx).input).toEqual([
			prompt, ...history,
			expect.objectContaining({ role: "assistant", content: [{ type: "output_text", text: "new answer", annotations: [] }] }),
			text("follow-up"),
		]);
	});

	it("blocks a request that lost the checkpoint's place instead of sending part of the history", async () => {
		const { handlers } = registration();
		const { ctx, session, abort, notify } = compacted();
		session.appendMessage({ role: "user", content: "new question", timestamp: 5 });
		const newest = ({ messages }: any) => ({ messages: messages.slice(-1) });
		for (const contextHandlers of [[], [newest], [handlers.context!, newest], [newest, handlers.context!]]) {
			abort.mockClear();
			const input = await piInput(ctx, contextHandlers);
			expect(handlers.before_provider_request!({ payload: { input } }, ctx)).toEqual({ input: [] });
			expect(abort).toHaveBeenCalledOnce();
			expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("request blocked"), "error");
		}
	});
});
