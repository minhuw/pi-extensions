// Test-only import of the hook publisher. The extensions communicate through their process registries.
import { afterEach, beforeEach, expect, it } from "vitest";
import { claimSession } from "../../subagents/src/session-override-hook.js";
import type { AgentConfig } from "../../subagents/src/types.js";
import { sessionModes } from "../../session-modes.ts";
import { createDelegationSandbox, createDelegationSession, type DelegationSandbox } from "./support/session-harness.ts";

let sandbox: DelegationSandbox;

beforeEach(async () => { sandbox = await createDelegationSandbox("pi-foreman-hook-"); });
afterEach(async () => {
	for (const suffix of ["", ".hook-state", ".sessions"]) {
		delete (globalThis as Record<symbol, unknown>)[Symbol.for(`pi-extensions.subagent-model-overrides${suffix}`)];
	}
	await sandbox.cleanup();
});

it("uses the session's actual worker verifier, preserves Swarm bindings and refuses a different reading of a saved pair", async () => {
	const h = await createDelegationSession({ sandbox });
	const worker: AgentConfig = {
		name: "worker", description: "worker", extensions: false, skills: false, systemPrompt: "worker", promptMode: "replace",
	};
	const models = [
		{ provider: "magpie/codex", id: "small" },
		{ provider: "local", id: "family/beta" },
		{ provider: "other", id: "bound" },
	];
	claimSession(h.sessionId, {
		types: () => new Map([[worker.name, worker]]),
		modelRegistry: () => ({
			find: (provider, id) => models.find(model => model.provider === provider && model.id === id),
			getAvailable: () => models,
		}),
	});
	const command = async (text: string) => {
		await h.session.prompt(text);
		return h.ui.notes.at(-1)!;
	};
	const pool = () => sessionModes().foreman?.get(h.sessionId);
	await command("/swarm worker other/bound low");
	const binding = await command("/swarm model");
	expect(binding.message).toContain("worker: other/bound, thinking low");
	expect((await command("/foreman magpie/codex/small local/family/beta HIGH")).type).toBe("info");
	const expected = {
		workers: [{ provider: "magpie/codex", modelId: "small" }, { provider: "local", modelId: "family/beta" }],
		thinking: "high",
		arena: true,
	};
	expect(pool()).toEqual(expected);
	// Another reading of a saved name makes the typed route ambiguous, not the saved pair.
	models.push({ provider: "local/family", id: "beta" });
	expect((await command("/foreman local/family/beta")).message).toContain("ambiguous");
	await command("/foreman off");
	expect((await command("/foreman on")).type).toBe("info");
	expect(pool()).toEqual(expected);
	models.pop();
	for (const args of ["local/family/beta missing/model", "local/family/beta wrong-level", "local/family/beta local/family/beta"]) {
		expect((await command(`/foreman ${args}`)).type).toBe("warning");
		expect(pool()).toEqual(expected);
	}
	expect(await command("/swarm model")).toEqual(binding);
	await command("/swarm on");
	expect(pool()).toBeUndefined();
	expect(await command("/swarm model")).toEqual(binding);
	models.shift();
	expect((await command("/foreman on")).message).toContain("not registered");
	models.push({ provider: "magpie", id: "codex/small" });
	expect((await command("/foreman")).message).toContain("Choose again");
	expect(pool()).toBeUndefined();
	expect(sessionModes().modes.get(h.sessionId)).toEqual(new Set(["swarm"]));
	expect(h.requests).toEqual([]);
	expect(h.errors).toEqual([]);
});
