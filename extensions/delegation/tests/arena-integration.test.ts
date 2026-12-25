import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { expect, it, onTestFinished, vi } from "vitest";
import magpie from "../../magpie-provider/index.ts";
import { sessionModes } from "../../session-modes.ts";
import subagents from "../../subagents/src/index.js";
import type { SubagentSessionOverridesHook } from "../../subagents/src/session-override-hook.js";
import type { Sides, WorkerRecord } from "../arena-history.ts";
import { captureRequest, createDelegationSandbox, createDelegationSession, textOf, type CapturedRequest } from "./support/session-harness.ts";

const WIDGET = "foreman-arena";
const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
	fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

async function arenaSession() {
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
	const tui = { terminal: { columns: 120 }, requestRender: vi.fn() } as unknown as TUI;
	const theme = { fg: (_tone: string, text: string) => text } as Theme;
	let widget: (Component & { dispose?(): void }) | undefined;
	type WidgetArgs = Parameters<ExtensionUIContext["setWidget"]>;
	const setWidget = vi.fn((key: string, content: WidgetArgs[1] | string[], _options?: WidgetArgs[2]) => {
		if (key !== WIDGET) return;
		widget?.dispose?.();
		widget = typeof content === "function" ? content(tui, theme) : undefined;
	});
	const { session, sessionId, faux, errors, ui } = await createDelegationSession({
		sandbox, mode: "tui",
		// Keep Magpie's event listener and replace its model transport with the local faux provider.
		extensionFactories: [magpie, pi => pi.registerProvider({
			...workers.provider, auth: { apiKey: { name: "Faux", resolve: async () => ({ auth }) } },
		}), subagents, pi => pi.on("session_start", (_event, ctx) => { ctx.ui.setWidget = setWidget; })],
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
	return {
		session, sessionId, faux, errors, workers, quota, auth, patches, git, baseSha, run, progress, ui, setWidget,
		widgetLines: () => widget?.render(tui.terminal.columns) ?? [],
	};
}

it("dispatches two tasks in one Pi turn and wakes the judge for each without overlapping ballots", { timeout: 30_000 }, async () => {
	const { session, faux, errors, workers, run, git, baseSha, ui, setWidget, widgetLines } = await arenaSession();
	let release!: () => void;
	const gate = new Promise<void>(resolve => { release = resolve; });
	// Keep all four worktrees open together, then let each worker inspect its own copy.
	workers.setResponses([
		...Array.from({ length: 4 }, () => async () => {
			await gate;
			return call("read", { path: "answer.js" });
		}),
		...Array.from({ length: 4 }, () => fauxAssistantMessage("Checked the fixture.")),
	]);
	const votes: string[] = [];
	const reports: string[] = [];
	const review: FauxResponseFactory = ({ messages }) => {
		const report = captureRequest(messages).conversation.map(textOf).findLast(text => text.includes("Arena match_id ")) ?? "";
		reports.push(report);
		const id = /Arena match_id (\S+)/.exec(report)?.[1] ?? "";
		votes.push(id);
		return call("foreman_verdict", { match_id: id, verdict: "tie", reason: "Both left the fixture unchanged." });
	};
	faux.setResponses([
		fauxAssistantMessage(["first", "second"].map(id => fauxToolCall("foreman_arena", {
			description: `Check ${id}`, prompt: `Inspect ${id} without modifying files.`, category: "review",
		}, { id })), { stopReason: "toolUse" }),
		fauxAssistantMessage("Dispatched."),
		review, fauxAssistantMessage("Recorded."), review, fauxAssistantMessage("Finished."),
	]);
	try {
		await session.prompt("Check both tasks in parallel.");
		await vi.waitFor(() => expect(workers.state.callCount).toBe(4), { timeout: 10_000 });
		expect(git("worktree", "list").split("\n")).toHaveLength(5);
		expect(setWidget.mock.calls.filter(([key]) => key.startsWith(WIDGET))).toEqual([
			[WIDGET, expect.any(Function), { placement: "aboveEditor" }],
		]);
		const [header, ...rows] = widgetLines();
		expect(header).toBe("Foreman · 2 in progress");
		expect(rows.map(row => row.split(" │ ")[0].trim()).sort()).toEqual(["Check first", "Check second"]);
		for (const row of rows) expect(row).toMatch(/│ A .*│ B /);
		await session.prompt("/foreman concurrency 1");
		await session.prompt("/foreman arena status");
		expect(ui.notes.at(-1)?.message).toContain("limit: 1. 2 in progress, 0 queued for review, 0 awaiting verdict");
		expect(votes).toEqual([]);
	} finally {
		release();
	}
	await vi.waitFor(() => expect(votes).toHaveLength(2), { timeout: 15_000 });
	await session.waitForIdle();
	await session.prompt("/foreman status");
	expect(ui.notes.at(-1)?.message).toContain("0 in progress, 0 queued for review, 0 awaiting verdict");
	expect(errors).toEqual([]);
	const results = await Promise.all(run.mock.results.map(result => result.value));
	expect(results).toMatchObject(Array.from({ length: 4 }, () => ({ status: "completed", output: "Checked the fixture." })));
	const ids = new Set(run.mock.calls.map(([, req]) => req.matchId));
	expect(ids.size).toBe(2);
	for (const report of reports) expect(report).toContain("Candidate A (tree ");
	expect(new Set(votes)).toEqual(ids);
	const history = session.sessionManager.getBranch().flatMap(entry => entry.type === "custom" && entry.customType === "foreman-arena" ? [entry.data] : []);
	expect(history).toMatchObject([
		{ phase: "dispatch", baseSha }, { phase: "dispatch", baseSha },
		...votes.flatMap(matchId => [{ phase: "ready", matchId }, { phase: "verdict", matchId }]),
	]);
	expect(git("worktree", "list").split("\n")).toHaveLength(1);
});

it("delivers the next ballot after Esc clears the queue and aborts the run", { timeout: 30_000 }, async () => {
	const { session, faux, run, errors, widgetLines } = await arenaSession();
	let releaseSecond!: () => void;
	const gate = new Promise<void>(resolve => { releaseSecond = resolve; });
	let firstId = "";
	run.mockImplementation(async (_id, req) => {
		firstId ||= req.matchId;
		req.onProgress?.({ activity: "working", tokens: 0 });
		if (req.matchId !== firstId) await gate;
		return { status: "completed", output: "Checked the fixture.", durationMs: 1, tokens: 1 };
	});
	let reviewing = false;
	const received: string[] = [];
	faux.setResponses([
		fauxAssistantMessage(["first", "second"].map(id => fauxToolCall("foreman_arena", {
			description: `Check ${id}`, prompt: `Inspect ${id}.`, category: "review",
		}, { id })), { stopReason: "toolUse" }),
		fauxAssistantMessage("Dispatched."),
		({ messages }) => {
			const report = captureRequest(messages).conversation.map(textOf).findLast(text => text.includes("Arena match_id "))!;
			const id = /Arena match_id (\S+)/.exec(report)![1];
			return call("foreman_verdict", { match_id: id, verdict: "tie", reason: "Both checked." });
		},
		async (_context, options) => {
			reviewing = true;
			await new Promise<void>(resolve => options!.signal!.addEventListener("abort", () => resolve(), { once: true }));
			return fauxAssistantMessage("Interrupted.");
		},
		({ messages }) => {
			received.push(...captureRequest(messages).conversation.map(textOf).filter(text => text.includes("Arena match_id ")));
			return fauxAssistantMessage("Received the second ballot.");
		},
	]);
	try {
		await session.prompt("Check both tasks.");
		await vi.waitFor(() => expect(reviewing).toBe(true), { timeout: 15_000 });
		releaseSecond();
		const secondId = run.mock.calls.find(([, req]) => req.matchId !== firstId)![1].matchId;
		await vi.waitFor(() => {
			const ready = session.sessionManager.getBranch().some(entry => entry.type === "custom" && entry.customType === "foreman-arena" && (entry.data as { phase: string; matchId: string }).phase === "ready" && (entry.data as { matchId: string }).matchId === secondId);
			expect(ready || widgetLines().some(line => line.includes("queued for review"))).toBe(true);
		}, { timeout: 15_000 });
		session.clearQueue();
		await session.abort();
		await vi.waitFor(() => expect(received.length).toBeGreaterThan(0), { timeout: 15_000 });
		await session.waitForIdle();
		const ballots = session.sessionManager.getBranch().filter(entry => entry.type === "custom_message" && entry.customType === "foreman-arena-ready");
		expect(ballots).toHaveLength(2);
		expect(received.some(text => !text.includes(firstId))).toBe(true);
		expect(errors).toEqual([]);
	} finally {
		releaseSecond();
	}
});

it("defaults Foreman to a blind match in real worktrees and reveals worker identities only after voting", { timeout: 30_000 }, async () => {
	const { session, sessionId, faux, errors, workers, quota, auth, patches, git, baseSha, run, progress } = await arenaSession();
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
