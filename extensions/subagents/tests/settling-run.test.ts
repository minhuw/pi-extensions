/**
 * settling-run.test.ts — an agent run that is terminal but has not settled.
 *
 * The status turns terminal before the run is over: a stop marks the record
 * while its tool call may still be unwinding, and a finished run cleans up its
 * worktree — which appends the branch note to the result — after its status is
 * set. Until the settle, the real extension must neither hand the result out as
 * final nor resume the agent. Every hold here is a deferred promise.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rootManager } from "../test/helpers/manager-probe.js";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

vi.mock("../src/worktree.js", async () => {
  const actual = await vi.importActual<typeof import("../src/worktree.js")>("../src/worktree.js");
  return { ...actual, createWorktree: vi.fn(), cleanupWorktree: vi.fn() };
});

import { resumeAgent, runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { cleanupWorktree, createWorktree, type WorktreeCleanupResult } from "../src/worktree.js";
import { ctx, flush, type Hermetic, hermeticDir, makePi, textOf } from "../test/helpers/boot-extension.js";

const BRANCH_NOTE = "Changes saved to branch `pi-agent-a`";
const FINISHING = "still finishing its run";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

let hermetic: Hermetic;
let booted: ReturnType<typeof makePi>;

beforeEach(async () => {
  hermetic = hermeticDir({ settings: { schedulingEnabled: false, outputTranscript: false } });
  vi.mocked(runAgent).mockReset();
  vi.mocked(resumeAgent).mockReset();
  vi.mocked(resumeAgent).mockResolvedValue({ text: "resumed answer", aborted: false, steered: false });
  vi.mocked(createWorktree).mockReset();
  vi.mocked(cleanupWorktree).mockReset();
  booted = makePi();
  subagentsExtension(booted.pi);
  await booted.lifecycle.get("session_start")({}, ctx());
});

afterEach(async () => {
  await booted.lifecycle.get("session_shutdown")({}, ctx());
  hermetic.restore();
});

const call = (tool: string, params: Record<string, unknown>, signal?: AbortSignal) =>
  booted.tools.get(tool).execute(`tc-${tool}`, params, signal, undefined, ctx()) as Promise<any>;

const record = (id: string) => rootManager()!.getRecord(id)!;

async function spawnBackground(params: Record<string, unknown> = {}): Promise<string> {
  const result = await call("Agent", { prompt: "go", description: "edit files", subagent_type: "worker", run_in_background: true, ...params });
  return /Agent ID: (\S+)/.exec(textOf(result))![1];
}

describe("get_subagent_result during worktree cleanup", () => {
  /** A completed agent held inside its worktree cleanup; `finish` lets it settle. */
  async function spawnCleaningUp() {
    const cleanup = deferred<WorktreeCleanupResult>();
    vi.mocked(createWorktree).mockResolvedValue({ path: "/wt/a", workPath: "/wt/a", branch: "pi-agent-a", baseSha: "abc" });
    vi.mocked(cleanupWorktree).mockReturnValue(cleanup.promise);
    vi.mocked(runAgent).mockResolvedValue({ responseText: "EDITED", session: { dispose: vi.fn() } as any, aborted: false, steered: false });
    const id = await spawnBackground({ isolation: "worktree" });
    await flush();
    expect(cleanupWorktree).toHaveBeenCalled();
    expect(record(id).status).toBe("completed");
    return { id, finish: () => cleanup.resolve({ hasChanges: true, branch: "pi-agent-a" }) };
  }

  it("reports the agent as finishing without consuming, and a later call has the branch note", async () => {
    const { id, finish } = await spawnCleaningUp();

    const early = textOf(await call("get_subagent_result", { agent_id: id }));
    expect(early).toContain(FINISHING);
    expect(early).not.toContain("EDITED");
    expect(record(id).resultConsumed).toBeFalsy();

    finish();
    await record(id).promise;
    // The early read left the completion notification standing.
    booted.lifecycle.get("turn_end")({ message: { role: "assistant", stopReason: "stop" } });
    expect(booted.pi.sendMessage).toHaveBeenCalledTimes(1);
    expect(booted.pi.sendMessage.mock.calls[0][0].content).toContain(BRANCH_NOTE);

    const late = textOf(await call("get_subagent_result", { agent_id: id }));
    expect(late).toContain("EDITED");
    expect(late).toContain(BRANCH_NOTE);
    expect(record(id).resultConsumed).toBe(true);
  });

  it("with wait, returns only after cleanup, with the branch note", async () => {
    const { id, finish } = await spawnCleaningUp();

    const returned = vi.fn();
    const waiting = call("get_subagent_result", { agent_id: id, wait: true });
    void waiting.then(returned);
    await flush();
    expect(returned).not.toHaveBeenCalled();
    expect(record(id).resultConsumed).toBeFalsy();

    finish();
    expect(textOf(await waiting)).toContain(BRANCH_NOTE);
    expect(record(id).resultConsumed).toBe(true);
    // Read before the held notification went out, so nothing repeats it.
    booted.lifecycle.get("turn_end")({ message: { role: "assistant", stopReason: "stop" } });
    expect(booted.pi.sendMessage).not.toHaveBeenCalled();
  });

  it("with wait, an abort ends the wait and leaves the result unconsumed", async () => {
    const { id, finish } = await spawnCleaningUp();

    const controller = new AbortController();
    const waiting = call("get_subagent_result", { agent_id: id, wait: true }, controller.signal);
    controller.abort(new Error("esc"));
    await expect(waiting).rejects.toThrow("esc");
    expect(record(id).resultConsumed).toBeFalsy();

    finish();
    await record(id).promise;
  });
});

describe("resuming a stopped agent that is still unwinding", () => {
  /** A stopped agent whose run ignores the abort until `finish`. */
  async function spawnUnwinding() {
    const run = deferred<void>();
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
      const session = { dispose: vi.fn(), messages: [], subscribe: vi.fn(() => () => {}) } as any;
      options.onSessionCreated?.(session);
      await run.promise;
      return { responseText: "partial", session, aborted: true, steered: false };
    });
    const id = await spawnBackground();
    expect(rootManager()!.abort(id)).toBe(true);
    return { id, finish: async () => { run.resolve(); await record(id).promise; } };
  }

  it.each([
    ["foreground", false],
    ["background", true],
  ])("the Agent tool refuses a %s resume, then resumes once it settles", async (_mode, run_in_background) => {
    const { id, finish } = await spawnUnwinding();
    const toolCallId = record(id).toolCallId;
    const resume = { prompt: "go on", description: "continue", subagent_type: "worker", resume: id, run_in_background };

    expect(textOf(await call("Agent", resume))).toContain(`Agent "${id}" is still finishing its last run (status: stopped)`);
    expect(resumeAgent).not.toHaveBeenCalled();
    // The settling run still reports under the call that started it.
    expect(record(id).toolCallId).toBe(toolCallId);

    await finish();
    expect(record(id).status).toBe("stopped");
    await call("Agent", resume);
    await record(id).promise;
    expect(record(id)).toMatchObject({ status: "completed", result: "resumed answer" });
  });

  it("a mention says the agent is still finishing", async () => {
    const { finish } = await spawnUnwinding();
    const inputCtx = ctx();

    const handled = await booted.lifecycle.get("input")({ type: "input", text: "@worker go on", source: "interactive" }, inputCtx);

    expect(handled).toEqual({ action: "handled" });
    expect(inputCtx.ui.notify).toHaveBeenCalledWith("Could not resume @worker — it is still finishing its last run.", "warning");
    expect(resumeAgent).not.toHaveBeenCalled();
    expect(runAgent).toHaveBeenCalledTimes(1);
    await finish();
  });

  it("subagents:rpc:send says the agent is still finishing", async () => {
    const { id, finish } = await spawnUnwinding();

    await booted.eventHandlers.get("subagents:rpc:send")({ requestId: "r1", agentId: id, text: "go on" });

    expect(booted.emitted.find(e => e.event === "subagents:rpc:send:reply:r1")?.payload)
      .toEqual({ success: false, error: "Agent is still finishing its last run" });
    expect(resumeAgent).not.toHaveBeenCalled();
    await finish();
  });
});
