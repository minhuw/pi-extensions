import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { KeybindingsManager as AppKeys, Theme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, type TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sessionModes } from "../../session-modes.ts";
import { DEFAULT_AGENTS } from "../../subagents/src/default-agents.js";
import { claimSession } from "../../subagents/src/session-override-hook.js";
import { afterPrompt, createDelegationSandbox, createDelegationSession, type DelegationSandbox } from "./support/session-harness.ts";

const HOOK = "pi-extensions.subagent-model-overrides";
const shared = globalThis as Record<symbol, unknown>;
const alpha = { provider: "gateway/api", modelId: "alpha" };
const beta = { provider: "local", modelId: "beta" };
const addAlpha = [..."alpha", " ", "\r"];
let sandbox: DelegationSandbox;
const savedChoices = async () => JSON.parse(await readFile(join(sandbox.agentDir, "foreman.json"), "utf8"));

beforeEach(async () => { sandbox = await createDelegationSandbox("pi-foreman-picker-"); });
afterEach(async () => {
	vi.restoreAllMocks();
	for (const suffix of ["", ".hook-state", ".sessions"]) delete shared[Symbol.for(HOOK + suffix)];
	await sandbox.cleanup();
});

async function start(mode: "tui" | "rpc" = "tui") {
	const h = await createDelegationSession({ sandbox, mode, defaultResponses: 2 });
	const ctx = h.session.extensionRunner.createContext();
	const models = [alpha, beta].map(({ provider, modelId }) => ({ provider, id: modelId }));
	// The verifier may see a different catalog by the time the user confirms.
	const catalog = vi.spyOn(ctx.modelRegistry, "getAvailable").mockReturnValue(models.map(m => ({ ...ctx.model!, ...m, name: m.id })));
	claimSession(h.sessionId, {
		types: () => DEFAULT_AGENTS,
		modelRegistry: () => ({
			find: (provider, id) => models.find(m => m.provider === provider && m.id === id),
			getAvailable: () => models,
		}),
	});
	const input = vi.fn(async () => ["\x1b"]);
	h.ui.context.custom = factory => new Promise((done, reject) => {
		const tui = { requestRender() {}, terminal: { rows: 24 } } as TUI;
		const component = factory(tui, {} as Theme, new KeybindingsManager(TUI_KEYBINDINGS) as AppKeys, done);
		Promise.resolve(component).then(async picker => {
			for (const key of await input()) picker.handleInput!(key);
		}).catch(reject);
	});
	const command = async (text: string) => {
		await h.session.prompt(text);
		return h.ui.notes.at(-1)!;
	};
	const pool = () => sessionModes().foreman?.get(h.sessionId);
	const entries = () => h.session.sessionManager.getBranch()
		.flatMap(entry => entry.type === "custom" && entry.customType === "foreman" ? [entry.data] : []);
	return { h, input, command, pool, entries, models, catalog };
}

it.each(["/foreman", "/foreman on", "/foreman models"])("opens %s on first use and reuses the pool for toggles", async text => {
	const { h, input, command, pool, entries } = await start();
	await command(text); // Escape
	expect(entries()).toEqual([]);
	expect(sessionModes().modes.get(h.sessionId)).toEqual(new Set(["swarm"]));
	input.mockResolvedValueOnce(addAlpha);
	await command(text);
	expect(pool()).toEqual({ workers: [alpha], arena: true });
	await command("/foreman on");
	await command("/foreman");
	expect(pool()).toBeUndefined();
	await command("/foreman");
	expect(pool()).toEqual({ workers: [alpha], arena: true });
	expect(input).toHaveBeenCalledTimes(2);
	expect(h.errors).toEqual([]);
});

it("prefills a new session's picker and reuses its confirmed choices across sessions without prompting", async () => {
	const first = await start("rpc");
	await first.command("/foreman local/beta high");
	await first.command("/foreman off");
	const editor = await start();
	expect(editor.pool()).toBeUndefined();
	editor.input.mockResolvedValueOnce(addAlpha);
	await editor.command("/foreman models");
	const choices = { workers: [beta, alpha], thinking: "high" };
	expect(editor.pool()).toEqual({ ...choices, arena: true });
	await editor.command("/foreman arena off");
	expect(await savedChoices()).toEqual(choices);

	// Re-entering on the older branch neither takes nor overwrites the newer selection.
	await first.command("/foreman on");
	expect(first.pool()).toEqual({ workers: [beta], thinking: "high", arena: true });
	const fresh = await start();
	expect(fresh.pool()).toBeUndefined();
	await fresh.command("/foreman");
	expect(fresh.input).not.toHaveBeenCalled();
	expect(fresh.pool()).toEqual({ ...choices, arena: true });
	expect(fresh.h.errors).toEqual([]);
});

it("requires a new choice when a saved route now resolves to a different pair", async () => {
	const first = await start();
	first.input.mockResolvedValueOnce(addAlpha);
	await first.command("/foreman");
	const fresh = await start();
	fresh.models[0] = { provider: "gateway", id: "api/alpha" };
	await fresh.command("/foreman on"); // Escape
	expect(fresh.h.ui.notes).toContainEqual({ type: "warning", message: expect.stringContaining("Choose again") });
	expect(fresh.input).toHaveBeenCalledOnce();
	expect(fresh.pool()).toBeUndefined();
	expect(await savedChoices()).toEqual({ workers: [alpha] });
});

it("keeps both picked pairs when their joined names are equal", async () => {
	const { h, input, command, pool, models, catalog } = await start();
	const lookalike = { provider: "gateway", modelId: "api/alpha" };
	models.push({ provider: lookalike.provider, id: lookalike.modelId });
	const { model } = h.session.extensionRunner.createContext();
	catalog.mockReturnValue(models.map(m => ({ ...model!, ...m, name: m.id })));
	input.mockResolvedValueOnce([" ", "\x1b[B", "\x1b[B", " ", "\r"]);
	await command("/foreman models");
	expect(pool()).toEqual({ workers: [alpha, lookalike], arena: true });
	expect(await savedChoices()).toEqual({ workers: [alpha, lookalike] });
	expect(h.errors).toEqual([]);
});

it("edits saved workers in order, enables once and keeps thinking and the cached prefix", async () => {
	const { h, input, command, pool, entries } = await start();
	expect(h.session.extensionRunner.getCommand("foreman")?.description).toContain("/foreman models");
	expect((await command("/foreman status")).message).toContain("/foreman models");
	await h.session.prompt("initial");
	await command("/foreman local/beta high");
	await command("/swarm on");
	const changed = vi.fn();
	sessionModes().listeners.add(changed);
	input.mockResolvedValueOnce(addAlpha).mockResolvedValueOnce(["\r"]);
	await command("/foreman models");
	await command("/foreman models"); // Unchanged confirmation
	expect(pool()).toEqual({ workers: [beta, alpha], thinking: "high", arena: true });
	expect(entries()).toHaveLength(2);
	expect(changed).toHaveBeenCalledExactlyOnceWith(h.sessionId);
	expect((await command("/foreman status")).message).toContain("/foreman models");
	await command("/foreman arena off");
	await h.session.prompt("delegate");
	expect(h.requests[1].systems).toEqual(h.requests[0].systems);
	expect(afterPrompt(h.requests[1], "delegate")).toEqual([expect.stringContaining("thinking high)\n1. local/beta\n2. gateway/api/alpha")]);
	expect(h.errors).toEqual([]);
});

it("leaves the active pool and bindings intact on cancel, invalid syntax and failed verification", async () => {
	const { h, input, command, pool, entries, models, catalog } = await start();
	await command("/swarm worker local/beta low");
	const binding = await command("/swarm model");
	expect(binding.message).toContain("worker: local/beta, thinking low");
	await command("/foreman local/beta high");
	input.mockResolvedValueOnce([" ", "\x1b"]);
	await command("/foreman models");
	expect((await command("/foreman models high")).type).toBe("warning");
	catalog.mockReturnValueOnce([]);
	expect((await command("/foreman models")).message).toContain("No worker models");
	expect(input).toHaveBeenCalledTimes(1);
	input.mockResolvedValue(addAlpha);
	models.shift();
	expect((await command("/foreman models")).message).toContain("not registered");
	models.push({ provider: "gateway", id: "api/alpha" });
	expect((await command("/foreman models")).message).toContain("Choose again");
	expect(await command("/swarm model")).toEqual(binding);
	delete shared[Symbol.for(HOOK)];
	expect((await command("/foreman models")).message).toContain("Subagents");
	expect(pool()).toEqual({ workers: [beta], thinking: "high", arena: true });
	expect(await savedChoices()).toEqual({ workers: [beta], thinking: "high" });
	expect(entries()).toHaveLength(1);
	expect(h.errors).toEqual([]);
});

it.each(["branch", "session"])("discards a picker result after a %s switch", async kind => {
	const { h, input, command, pool, entries } = await start();
	await h.session.prompt("anchor");
	const anchor = h.session.sessionManager.getLeafId()!;
	await command("/foreman local/beta high");
	input.mockImplementationOnce(async () => {
		if (kind === "branch") await h.session.navigateTree(anchor);
		else await h.runtime.newSession();
		return addAlpha;
	});
	await command("/foreman models");
	expect(input).toHaveBeenCalledOnce();
	expect(await savedChoices()).toEqual({ workers: [beta], thinking: "high" });
	expect(entries()).toEqual([]);
	expect(pool()).toBeUndefined();
	expect(sessionModes().modes.get(h.sessionId)).toEqual(new Set(["swarm"]));
	expect(h.errors).toEqual([]);
});

it("keeps RPC text-only and gives direct setup instructions", async () => {
	const { h, input, command, pool } = await start("rpc");
	for (const text of ["/foreman", "/foreman on", "/foreman models"]) {
		expect(await command(text)).toMatchObject({ type: "warning", message: expect.stringContaining("/foreman <provider/model>") });
	}
	await command("/foreman local/beta low");
	expect((await command("/foreman models")).type).toBe("warning");
	expect(pool()).toEqual({ workers: [beta], thinking: "low", arena: true });
	expect(input).not.toHaveBeenCalled();
	expect(h.errors).toEqual([]);
});
