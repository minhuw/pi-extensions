import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { expect, it, vi } from "vitest";
import magpie from "../../magpie-provider/index.ts";
import { sessionModes } from "../../session-modes.ts";
import subagents from "../../subagents/src/index.js";
import type { SubagentSessionOverridesHook } from "../../subagents/src/session-override-hook.js";
import type { Sides, WorkerRecord } from "../arena-history.ts";
import { captureRequest, createDelegationSandbox, createDelegationSession, textOf, type CapturedRequest } from "./support/session-harness.ts";

const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
	fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

it("defaults Foreman to a blind match in real worktrees and reveals worker identities only after voting", { timeout: 30_000 }, async ({ onTestFinished }) => {
	const sandbox = await createDelegationSandbox("pi-foreman-arena-");
	onTestFinished(async () => {
		try { await sandbox.cleanup(); }
		finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); }
	});
	// Subagents discovers project settings and prunes worktrees at process.cwd(). Keep teardown here too.
	const previous = process.cwd();
	process.chdir(sandbox.cwd);
	sandbox.track({ async dispose() { process.chdir(previous); } });
	vi.stubEnv("HOME", sandbox.root);
	vi.stubEnv("TMPDIR", sandbox.root);
	for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"]) vi.stubEnv(key, undefined);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: sandbox.cwd, encoding: "utf8", timeout: 10_000 }).trim();
	git("init", "-q", "-b", "main");
	git("config", "user.name", "Arena Fixture");
	git("config", "user.email", "arena@example.invalid");
	await writeFile(join(sandbox.cwd, "answer.js"), "export const answer = 0;\n");
	git("add", "answer.js");
	git("commit", "-qm", "Initial answer");
	const baseSha = git("rev-parse", "HEAD");
	await writeFile(join(sandbox.agentDir, "subagents.json"), JSON.stringify({ schedulingEnabled: false, outputTranscript: false }));

	// Only slots 2 and 3 can run. Reverse catalog and quota order relative to the approved pool.
	const patches = new Map([
		["azurite/linden", "export const answer = 42;"],
		["cinnabar/rowan", "export const answer = 6 * 7;"],
	]);
	const pool = ["dormant/dahlia", ...patches.keys()];
	const workers = fauxProvider({ provider: "magpie", models: pool.toReversed().map(id => ({ id })) });
	const auth = { apiKey: "fixture-key", baseUrl: "https://magpie.invalid" };
	vi.stubEnv("MAGPIE_BASE_URL", auth.baseUrl);
	vi.stubEnv("MAGPIE_API_KEY", auth.apiKey);
	vi.stubEnv("PI_OFFLINE", "1"); // Skip gateway discovery during registration.
	const quota = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
		object: "list",
		data: pool.toReversed().map(id => ({
			provider: id.split("/")[0], kind: "subscription", windows: [{ remaining: patches.has(id) ? 80 : 0 }],
		})),
	}));
	const { session, sessionId, faux, errors } = await createDelegationSession({
		sandbox, mode: "tui",
		// Keep Magpie's event listener and replace its model transport with the local faux provider.
		extensionFactories: [magpie, pi => pi.registerProvider({
			...workers.provider, auth: { apiKey: { name: "Faux", resolve: async () => ({ auth }) } },
		}), subagents],
	});
	vi.stubEnv("PI_OFFLINE", undefined);
	const hook = (globalThis as Record<symbol, unknown>)[Symbol.for("pi-extensions.subagent-model-overrides")] as SubagentSessionOverridesHook;
	const progress = vi.fn();
	const launch = hook.runArenaWorker.bind(hook);
	const run = vi.spyOn(hook, "runArenaWorker").mockImplementation((id, req) => launch(id, {
		...req, onProgress(update) {
			progress(req.slot, update);
			req.onProgress!(update);
		},
	}));
	expect(session.getActiveToolNames()).not.toContain("foreman_arena");
	expect(session.getActiveToolNames()).not.toContain("foreman_verdict");
	await session.prompt(`/foreman ${pool.map(id => `magpie/${id}`).join(" ")}`);
	expect(sessionModes().foreman?.get(sessionId)).toEqual({
		workers: pool.map(modelId => ({ provider: "magpie", modelId })), arena: true,
	});
	expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(["foreman_arena", "foreman_verdict"]));

	// Each child calls Pi's write tool in its own checkout, then deliberately names its model in the report.
	const seen: string[] = [];
	const reply: FauxResponseFactory = ({ messages }, _options, _state, model) => {
		if (messages.some(message => message.role === "toolResult")) return fauxAssistantMessage(`Fixed the answer using ${model.provider}/${model.id}.`);
		seen.push(model.id);
		const patch = patches.get(model.id);
		if (!patch) throw new Error(`Unexpected worker ${model.id}`);
		return call("write", { path: "answer.js", content: `${patch}\n` });
	};
	workers.setResponses([reply, reply, reply, reply]);
	const task = { description: "Fix the answer", prompt: "Change only answer.js so it exports the value 42.", category: "bugfix" };
	const reason = "I prefer the first candidate.";
	let matchId = "";
	const launchRequests: CapturedRequest[] = [];
	const reviews: CapturedRequest[] = [];
	faux.setResponses([
		({ messages }) => {
			launchRequests.push(captureRequest(messages));
			return call("foreman_arena", task);
		},
		({ messages }) => {
			launchRequests.push(captureRequest(messages));
			const receipt = messages.findLast(message => message.role === "toolResult");
			if (receipt) matchId = /match_id (\S+)/.exec(textOf(receipt))?.[1] ?? "";
			return fauxAssistantMessage("Dispatched.");
		},
		({ messages }) => {
			reviews.push(captureRequest(messages));
			return call("foreman_verdict", { match_id: matchId, verdict: "A", reason });
		},
		() => call("foreman_verdict", { match_id: matchId, adopted: "neither", repaired: false }),
		fauxAssistantMessage("Recorded."),
	]);
	await session.prompt("Compare two fixes for the answer.");
	expect(launchRequests[0].conversation.map(textOf)).toContainEqual(expect.stringContaining("foreman_arena"));
	expect(matchId).toBeTruthy();
	expect(quota).toHaveBeenCalledExactlyOnceWith(`${auth.baseUrl}/v1/magpie/quotas`, expect.objectContaining({ method: "GET" }));
	expect(run).toHaveBeenCalledTimes(2);
	for (const slot of [2, 3]) expect(run).toHaveBeenCalledWith(sessionId, expect.objectContaining({ slot, prompt: task.prompt, baseSha, matchId }));
	// No additional user prompt. The combined follow-up must wake the judge.
	await vi.waitFor(() => expect(reviews).toHaveLength(1), { timeout: 15_000 });
	await session.waitForIdle();
	expect(errors).toEqual([]);
	expect(faux.state.callCount).toBe(5);
	expect(seen.sort()).toEqual([...patches.keys()].sort());
	for (const slot of [2, 3]) {
		expect(progress).toHaveBeenCalledWith(slot, { activity: "editing", tokens: expect.any(Number) });
	}
	expect(JSON.stringify(progress.mock.calls)).not.toMatch(/azurite|linden|cinnabar|rowan|answer.js/);

	const entries = session.sessionManager.getBranch();
	expect(entries.some(entry => entry.type === "custom" && entry.customType === "subagents:record")).toBe(false);
	const ready = entries.flatMap(entry => entry.type === "custom_message" && entry.customType === "foreman-arena-ready" ? [entry] : []);
	expect(ready).toMatchObject([{ display: false, content: expect.stringContaining(matchId) }]);
	expect(reviews[0].conversation.map(textOf)).toContain(ready[0].content);
	expect(String(ready[0].content).match(/Fixed the answer using/g)).toHaveLength(2);
	const blind = JSON.stringify([...launchRequests, reviews[0], ready]);
	expect(blind).not.toMatch(/Approved worker slots|azurite|linden|cinnabar|rowan|dormant|dahlia|pi-agent-/i);
	const results = entries.flatMap(entry => entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : []);
	expect(results).toMatchObject(["foreman_arena", "foreman_verdict", "foreman_verdict"].map(toolName => ({
		toolName, isError: false, details: { match_id: matchId },
	})));
	const reveal = textOf(results[1]);

	// A/B is randomized. Check each public tree and its later reveal against the private journal.
	const history = entries.flatMap(entry => entry.type === "custom" && entry.customType === "foreman-arena" ? [entry.data] : []);
	expect(history).toMatchObject([
		{ phase: "dispatch", matchId, baseSha, category: task.category }, { phase: "ready", matchId },
		{ phase: "verdict", matchId, verdict: "A", reason }, { phase: "adoption", matchId, adopted: "neither", repaired: false },
	]);
	const { mapping } = history[0] as { mapping: Sides<{ modelId: string }> };
	const { workers: records } = history[1] as { workers: Sides<WorkerRecord> };
	expect([mapping.A.modelId, mapping.B.modelId].sort()).toEqual(seen);
	expect(records.A.sessionId).not.toBe(records.B.sessionId);
	for (const side of ["A", "B"] as const) {
		const { modelId } = mapping[side];
		const { sessionId: childId, tree, branch, commit } = records[side];
		expect(records[side]).toMatchObject({
			sessionId: expect.any(String), branch: expect.any(String), commit: expect.any(String), tree: expect.any(String),
		});
		for (const value of [childId, branch, commit]) expect(blind).not.toContain(value);
		expect(ready[0].content).toContain(`Candidate ${side} (tree ${tree})`);
		expect(ready[0].content).toContain(`+${patches.get(modelId)}`);
		expect(reveal).toContain(`${side} = magpie/${modelId} (branch ${branch}, commit ${commit})`);
		expect(git("rev-parse", `refs/heads/${branch}`, `${commit}^`, `${commit}^{tree}`)).toBe(`${commit}\n${baseSha}\n${tree}`);
		expect(git("show", `${tree}:answer.js`)).toBe(patches.get(modelId));
	}
	expect(git("rev-parse", "HEAD")).toBe(baseSha);
	expect(git("status", "--porcelain")).toBe("");
	expect(git("worktree", "list").split("\n")).toHaveLength(1);
});
