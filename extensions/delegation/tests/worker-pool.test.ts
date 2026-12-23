import { expect, it, vi } from "vitest";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { foremanQuota } from "../../magpie-provider/quota-tool.ts";
import { sessionModes } from "../../session-modes.ts";
import { DEFAULT_AGENTS } from "../../subagents/src/default-agents.js";
import { resolveSpawnModel } from "../../subagents/src/spawn-model.js";
import { createDelegationSandbox, createDelegationSession } from "./support/session-harness.ts";

it.for(["pre-upgrade", "fresh"])("defaults Foreman to Arena and preserves quota slot 2 across opt-out with %s hook state", async (state, { onTestFinished }) => {
	const key = "pi-extensions.subagent-model-overrides";
	onTestFinished(() => { vi.unstubAllGlobals(); });
	vi.stubGlobal(Symbol.for(key), undefined);
	vi.stubGlobal(Symbol.for(`${key}.sessions`), undefined);
	// After /reload the last owner has gone, but the old hook without verifyWorker survives.
	vi.stubGlobal(Symbol.for(`${key}.hook-state`), state === "pre-upgrade" ? {
		hook: { set: () => [], clear: () => [], get: () => ({}) },
		owners: new Map(),
	} : undefined);
	const { claimSession, releaseSession } = await import("../../subagents/src/session-override-hook.js");
	const sandbox = await createDelegationSandbox();
	onTestFinished(() => sandbox.cleanup());

	// Both routes serve the same model name. The catalog and quota cards are in reverse command order.
	const { provider } = fauxProvider({ provider: "magpie", models: [{ id: "east/test" }, { id: "west/test" }] });
	const auth = { apiKey: "fake-key", baseUrl: "https://magpie.invalid" };
	const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
	const fetchQuota = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
		object: "list",
		data: [
			{ provider: "east", kind: "subscription", windows: [{ remaining: 87, resetsAt }] },
			{ provider: "west", kind: "subscription", windows: [{ remaining: 0, resetsAt }] },
		],
	}));
	onTestFinished(() => fetchQuota.mockRestore());

	const { session, sessionId, ui, errors } = await createDelegationSession({
		sandbox,
		extensionFactories: [(pi) => pi.registerProvider({
			...provider,
			auth: { apiKey: { name: "Faux", resolve: async () => ({ auth }) } },
		})],
	});
	const ctx = session.extensionRunner.createContext();
	const owner = { types: () => DEFAULT_AGENTS, modelRegistry: () => ctx.modelRegistry };
	claimSession(sessionId, owner);
	onTestFinished(() => { releaseSession(sessionId, owner); });
	const worker = { agentType: "worker", sessionId, cwd: ctx.cwd, modelRegistry: ctx.modelRegistry, parentModel: ctx.model };

	expect(sessionModes().modes.get(sessionId)).toEqual(new Set(["swarm"]));
	await session.prompt("/foreman magpie/west/test magpie/east/test high");
	expect(ui.notes.at(-1)).toEqual({ type: "info", message: expect.stringContaining("2. magpie/east/test") });
	expect(sessionModes().modes.get(sessionId)).toEqual(new Set(["foreman"]));
	const approved = {
		workers: [{ provider: "magpie", modelId: "west/test" }, { provider: "magpie", modelId: "east/test" }],
		thinking: "high",
	};
	const pool = () => sessionModes().foreman?.get(sessionId);
	expect(pool()).toEqual({ ...approved, arena: true });

	// Ordinary Foreman exposes the numbered quota report for manual slot selection.
	await session.prompt("/foreman arena off");
	expect(pool()).toEqual(approved);
	const quota = await foremanQuota(ctx, undefined, false);
	expect(fetchQuota).toHaveBeenCalledExactlyOnceWith(`${auth.baseUrl}/v1/magpie/quotas`, expect.objectContaining({
		headers: expect.objectContaining({ Authorization: `Bearer ${auth.apiKey}` }),
	}));
	expect(quota).toMatch(/^1\. magpie\/west\/test .*\b0% remaining/m);
	expect(quota).toMatch(/^2\. magpie\/east\/test .*\b87% remaining/m);
	expect(resolveSpawnModel({ ...worker, workerSlot: 2 })).toMatchObject({
		ok: true, model: { provider: "magpie", id: "east/test" }, foremanThinking: "high", scope: { kind: "ok" },
	});

	await session.prompt("/foreman off");
	expect(resolveSpawnModel(worker)).toMatchObject({ ok: true, model: worker.parentModel });
	await session.prompt("/foreman on");
	expect(pool()).toEqual({ ...approved, arena: true });
	expect(errors).toEqual([]);
});
