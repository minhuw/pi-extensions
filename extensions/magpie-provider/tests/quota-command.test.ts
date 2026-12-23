import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore, type Provider } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, type Component } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import magpie, { parseModels } from "../index.ts";

type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
let directory: string;
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "magpie-quota-command-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", directory);
	vi.stubEnv("PI_OFFLINE", "1");
	vi.stubEnv("MAGPIE_BASE_URL", "https://ambient.example");
	vi.stubEnv("MAGPIE_API_KEY", "ambient-key");
	vi.stubGlobal(Symbol.for("pi-extensions.session-modes"), undefined);
	vi.stubGlobal("fetch", vi.fn());
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

async function setup() {
	const credentials = new InMemoryCredentialStore();
	await credentials.modify("magpie", async () => ({ type: "api_key", key: "saved-key", env: { MAGPIE_BASE_URL: "https://saved.example" } }));
	const runtime = await ModelRuntime.create({ credentials, modelsPath: null,
		modelsStorePath: join(directory, "models-cache.json"), refreshOnCreate: false });
	const refresh = vi.spyOn(runtime, "refresh");
	const commands = new Map<string, Command>();
	const appendEntry = vi.fn();
	await magpie({
		registerProvider: (provider: Provider) => runtime.registerNativeProvider(provider), registerTool: vi.fn(),
		registerCommand: (name: string, command: Command) => { commands.set(name, command); },
		appendEntry, registerMcpServer: vi.fn(), unregisterMcpServer: vi.fn(), on: vi.fn(), getSettings: () => ({}),
	} as unknown as ExtensionAPI);
	// Finish Pi's offline registration before enabling the intercepted quota request.
	await refresh.mock.results[0].value;
	expect(fetch).not.toHaveBeenCalled();
	vi.stubEnv("PI_OFFLINE", undefined);
	const command = commands.get("quota")!;
	expect(command).toBeDefined();
	const registry = new ModelRegistry(runtime);
	const auth = vi.spyOn(registry, "getApiKeyAndHeaders");
	const getAll = vi.spyOn(registry, "getAll").mockReturnValue(parseModels({ data: [
		{ id: "codex/small", owned_by: "codex" }, { id: "west/condor", owned_by: "west" },
	] }, "https://saved.example"));
	const notify = vi.fn();
	const tui = { mode: "regular", terminal: { rows: 40, columns: 120 }, requestRender: vi.fn() };
	const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
	let view: Component;
	const custom = vi.fn((factory: (...args: unknown[]) => Component) => new Promise<void>(done => {
		view = factory(tui, theme, getKeybindings(), done);
	}));
	const ctx = { mode: "tui", hasUI: true, ui: { custom, notify }, modelRegistry: registry,
		model: { provider: "other", id: "main" } } as unknown as ExtensionCommandContext;
	return { ctx, auth, getAll, notify, custom, appendEntry, run: (args = "") => command.handler(args, ctx),
		render: () => view.render(110).join("\n"), escape: () => view.handleInput!("\x1b") };
}

it("opens /quota outside Foreman with another provider selected and filters the Magpie catalog locally", async () => {
	const { auth, getAll, custom, notify, appendEntry, run, render, escape } = await setup();
	const pin = "codex/hidden-account";
	vi.mocked(fetch).mockResolvedValueOnce(Response.json({ object: "list", data: [
		{ provider: "codex", pin, kind: "subscription", user: "owner@example.com", windows: [{ remaining: 73, used: 27 }] },
		{ provider: "west", kind: "plan", windows: [{ remaining: 19, used: 81 }] },
	] })).mockResolvedValueOnce(Response.json({ object: "list", data: [
		{ on: true, provider: "codex", kind: "account", pin, models: ["small"] },
	] }));
	const opened = run("  small  ");
	await vi.waitFor(() => expect(render()).toContain("73%"));
	expect(custom).toHaveBeenCalledExactlyOnceWith(expect.any(Function), expect.objectContaining({ overlay: true }));
	expect(render()).toContain("Magpie quota");
	expect(render()).toContain("codex");
	expect(render()).toContain("small");
	expect(render()).not.toMatch(/condor|19%|hidden-account|owner@|saved-key|ambient-key/);
	escape();
	await opened;
	expect(getAll).toHaveBeenCalled();
	expect(auth).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ provider: "magpie" }));
	const options = expect.objectContaining({
		method: "GET", headers: expect.objectContaining({ Authorization: "Bearer saved-key" }), redirect: "error",
	});
	expect(fetch).toHaveBeenCalledTimes(2);
	expect(fetch).toHaveBeenNthCalledWith(1, "https://saved.example/v1/magpie/quotas", options);
	expect(fetch).toHaveBeenNthCalledWith(2, "https://saved.example/v1/magpie/accounts?models=1", options);
	expect(notify).not.toHaveBeenCalled();
	expect(appendEntry).toHaveBeenCalledExactlyOnceWith("pi-extensions.command", { command: "quota", kind: "extension", extension: "magpie-provider" });
});

it.each(["Escape", "session abort"])("cancels the pending quota request on %s", async source => {
	const { ctx, run, escape } = await setup();
	const controller = new AbortController();
	ctx.signal = controller.signal;
	vi.mocked(fetch).mockImplementationOnce(() => new Promise<Response>(() => {}));
	const opened = run();
	await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
	const signal = vi.mocked(fetch).mock.calls[0][1]?.signal;
	expect(signal?.aborted).toBe(false);
	if (source === "Escape") escape();
	else controller.abort();
	await opened;
	expect(signal?.aborted).toBe(true);
});

it.each([
	["rpc", true, undefined, /TUI/], ["print", false, undefined, /TUI/], ["json", false, undefined, /TUI/],
	["tui", false, undefined, /TUI/], ["tui", true, "yEs", /offline/],
] as const)("warns without opening a popup or resolving auth in %s (hasUI=%s, PI_OFFLINE=%s)", async (mode, hasUI, offline, warning) => {
	const { ctx, run, custom, notify, auth, getAll } = await setup();
	ctx.mode = mode;
	ctx.hasUI = hasUI;
	vi.stubEnv("PI_OFFLINE", offline);
	await run();
	expect(notify).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(warning), "warning");
	expect(custom).not.toHaveBeenCalled();
	expect(auth).not.toHaveBeenCalled();
	expect(getAll).not.toHaveBeenCalled();
	expect(fetch).not.toHaveBeenCalled();
});
