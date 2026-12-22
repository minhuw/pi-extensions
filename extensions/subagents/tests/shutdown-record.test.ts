/**
 * shutdown-record.test.ts — what a session shutdown leaves for the agents it cuts short.
 *
 * Their runs settle after the shutdown, if at all, into a runtime that is gone,
 * so the shutdown handler itself has to append each `subagents:record` entry.
 * Without one, `get_subagent_result` and `Agent({ resume })` know nothing of
 * the agent once the session is reopened, and a worktree its cleanup could not
 * finish is named nowhere. A second activation over the same branch stands for
 * the reopened session. Every run is a deferred promise, held past the shutdown.
 */
import { execFile, execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextManager } from "../test/helpers/manager-probe.js";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

vi.mock("../src/worktree.js", async () => {
  const actual = await vi.importActual<typeof import("../src/worktree.js")>("../src/worktree.js");
  return { ...actual, createWorktree: vi.fn(actual.createWorktree), cleanupWorktree: vi.fn(actual.cleanupWorktree) };
});

import { AGENT_RECORD_ENTRY_TYPE, type AgentRecordEntryData } from "../src/agent-record-entry.js";
import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { cleanupWorktree, createWorktree, type WorktreeCleanupResult } from "../src/worktree.js";
import { ctx, flush, type Hermetic, hermeticDir, makePi, textOf } from "../test/helpers/boot-extension.js";

const WORKTREE = { path: "/wt/a", workPath: "/wt/a", branch: "pi-agent-a", baseSha: "abc" };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

let hermetic: Hermetic;
let sessionFile: string;
/** The session's branch, which outlives each activation. */
let branch: any[];
let live: Array<() => Promise<void>>;

beforeEach(() => {
  hermetic = hermeticDir({ settings: { schedulingEnabled: false, outputTranscript: false, maxConcurrent: 1 } });
  sessionFile = join(hermetic.dir, "child.jsonl");
  writeFileSync(sessionFile, "");
  branch = [];
  live = [];
  vi.mocked(runAgent).mockReset();
  vi.mocked(createWorktree).mockClear();
  vi.mocked(cleanupWorktree).mockClear();
});

afterEach(async () => {
  for (const stop of live) await stop();
  hermetic.restore();
});

/** Boot the extension with `appendEntry` landing on `branch`, as pi's session does. */
async function boot(overrides: Record<string, unknown> = {}) {
  const getManager = nextManager();
  const booted = makePi({}, {
    appendEntry: vi.fn((customType: string, data: unknown) => branch.push({ type: "custom", customType, data })),
    ...overrides,
  });
  const context = ctx({ sessionManager: { getSessionId: () => "s1", getBranch: () => branch } });
  subagentsExtension(booted.pi);
  await booted.lifecycle.get("session_start")({}, context);
  let open = true;
  const shutdown = async () => {
    if (open) await booted.lifecycle.get("session_shutdown")({ type: "session_shutdown", reason: "reload" }, context);
    open = false;
  };
  live.push(shutdown);
  const call = async (tool: string, params: Record<string, unknown>) =>
    textOf(await booted.tools.get(tool).execute(`tc-${tool}`, params, undefined, undefined, context));
  return {
    ...booted,
    context,
    shutdown,
    manager: getManager()!,
    call,
    spawn: async (params: Record<string, unknown> = {}) => {
      const text = await call("Agent", { prompt: "go", description: "edit files", subagent_type: "worker", run_in_background: true, ...params });
      return /Agent ID: (\S+)/.exec(text)![1];
    },
  };
}

/** Runs with a saved session that end only on `finish`, whatever aborts them. */
function heldRuns(responseText = "partial") {
  const end = deferred<void>();
  vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
    const session = { dispose: vi.fn(), messages: [], subscribe: () => () => {}, sessionManager: { getSessionFile: () => sessionFile } } as any;
    options.onSessionCreated?.(session);
    await end.promise;
    return { responseText, session, aborted: false, steered: false };
  });
  return { finish: async () => { end.resolve(); await flush(); } };
}

/** The saved records of `id`, oldest first. */
const saved = (id: string): AgentRecordEntryData[] =>
  branch.flatMap(entry => entry.customType === AGENT_RECORD_ENTRY_TYPE && entry.data.id === id ? [entry.data] : []);

const resumeParams = (id: string) => ({ prompt: "go on", description: "continue", subagent_type: "worker", resume: id, run_in_background: false });

describe("an agent still running at session_shutdown", () => {
  it("leaves one stopped record, which answers and resumes in the reopened session", async () => {
    const runs = heldRuns();
    const first = await boot();
    const id = await first.spawn();
    // Resolves although the run has not: the shutdown waits for no agent.
    await first.shutdown();

    expect(saved(id)).toEqual([expect.objectContaining({
      status: "stopped",
      error: "The session closed while the agent was running.",
      completedAt: expect.any(Number),
      sessionFile,
    })]);

    // The late settle adds no second record and, as docs/rpc.md says, stays silent.
    await runs.finish();
    expect(saved(id)).toHaveLength(1);
    const events = first.emitted.map(e => e.event);
    expect(events).not.toContain("subagents:failed");
    expect(events).not.toContain("subagents:completed");
    expect(first.pi.sendMessage).not.toHaveBeenCalled();

    const second = await boot();
    const answer = await second.call("get_subagent_result", { agent_id: id });
    expect(answer).toContain("Status: stopped | ");
    expect(answer).toContain("The session closed while the agent was running.");
    expect(answer).not.toContain("STOPPED BY THE USER");
    expect(answer).not.toContain("worktree");

    // The deferred is spent, so the resumed run ends at once.
    expect(await second.call("Agent", resumeParams(id))).toContain("partial");
    expect(vi.mocked(runAgent).mock.lastCall![3]).toMatchObject({ agentId: id, resumeSessionFile: sessionFile });
    expect(saved(id).map(entry => entry.status)).toEqual(["stopped", "completed"]);
  });

  it("records a queued agent, which has no conversation to resume", async () => {
    heldRuns();
    const first = await boot();
    const running = await first.spawn();
    const queued = await first.spawn();
    expect(first.manager.getRecord(queued)!.status).toBe("queued");
    await first.shutdown();

    expect(saved(running)).toHaveLength(1);
    expect(saved(queued)).toEqual([expect.objectContaining({ status: "stopped", error: "The session closed while the agent was queued." })]);

    const second = await boot();
    expect(await second.call("get_subagent_result", { agent_id: queued })).toContain("The session closed while the agent was queued.");
    expect(await second.call("Agent", resumeParams(queued))).toContain(`Agent "${queued}" cannot be resumed — its conversation was not saved`);
  });

  it("records a resumed run again, after the entry of its first run", async () => {
    vi.mocked(runAgent).mockResolvedValue({
      responseText: "FIRST", session: { dispose: vi.fn(), sessionManager: { getSessionFile: () => sessionFile } } as any, aborted: false, steered: false,
    });
    const first = await boot();
    const id = await first.spawn();
    await flush();
    expect(saved(id).map(entry => entry.status)).toEqual(["completed"]);

    heldRuns();
    await first.call("Agent", { ...resumeParams(id), run_in_background: true });
    await first.shutdown();

    const entries = saved(id);
    expect(entries.map(entry => entry.status)).toEqual(["completed", "stopped"]);
    expect(entries[1].executionId).not.toBe(entries[0].executionId);
    expect(entries[1].result).toBeUndefined();
  });

  it("stops the agents even when no record can be written", async () => {
    const runs = heldRuns();
    const failure = new Error("ENOSPC: no space left on device");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const first = await boot({ appendEntry: vi.fn(() => { throw failure; }) });
    const id = await first.spawn();
    const record = first.manager.getRecord(id)!;

    await first.shutdown();

    expect(record.abortController!.signal.aborted).toBe(true);
    expect(first.emitted.at(-1)!.event).toBe("subagents:disposed");
    expect(logged).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(id), failure);
    logged.mockRestore();
    await runs.finish();
  });
});

describe("an agent with a worktree at session_shutdown", () => {
  it("names the worktree of a running agent and refuses to resume it", async () => {
    vi.mocked(createWorktree).mockResolvedValueOnce(WORKTREE);
    heldRuns();
    const first = await boot();
    const id = await first.spawn({ isolation: "worktree" });
    await first.shutdown();

    const second = await boot();
    const answer = await second.call("get_subagent_result", { agent_id: id });
    expect(answer).toContain("The session closed while the agent was running. Its edits may still be in its worktree `/wt/a`, or on branch `pi-agent-a`");
    expect(await second.call("Agent", resumeParams(id))).toBe(`Agent "${id}" cannot be resumed — its worktree no longer exists.`);
  });

  it("keeps the result of a finished agent whose worktree was still being cleaned up", async () => {
    vi.mocked(createWorktree).mockResolvedValueOnce(WORKTREE);
    const cleanup = deferred<WorktreeCleanupResult>();
    vi.mocked(cleanupWorktree).mockReturnValueOnce(cleanup.promise);
    const runs = heldRuns("EDITED");
    const first = await boot();
    const id = await first.spawn({ isolation: "worktree" });
    await runs.finish();
    expect(first.manager.getRecord(id)!.status).toBe("completed");
    expect(saved(id)).toEqual([]);

    await first.shutdown();
    cleanup.resolve({ hasChanges: true, branch: "pi-agent-a" });
    await flush();

    expect(saved(id)).toEqual([expect.objectContaining({ status: "completed", result: "EDITED" })]);
    const answer = await (await boot()).call("get_subagent_result", { agent_id: id });
    expect(answer).toContain("Status: completed");
    expect(answer).toContain("EDITED");
    expect(answer).toContain("/wt/a");
  });

  it("names the directory that really holds the edits once pi.exec has gone stale", async () => {
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: hermetic.dir, stdio: "pipe" });
    git("init");
    git("commit", "--allow-empty", "-m", "initial");
    let stale = false;
    const exec = (command: string, args: string[], options: { cwd: string }) => {
      if (stale) throw new Error("This extension ctx is stale");
      return new Promise(resolve => {
        execFile(command, args, { cwd: options.cwd }, (error, stdout, stderr) => resolve({ stdout, stderr, code: error ? 1 : 0, killed: false }));
      });
    };
    const runs = heldRuns();
    const first = await boot({ exec });
    const id = await first.spawn({ isolation: "worktree" });
    const { path } = first.manager.getRecord(id)!.worktree!;
    try {
      writeFileSync(join(path, "work.txt"), "unsaved work");
      await first.shutdown();
      stale = true;
      await runs.finish();

      const answer = await (await boot()).call("get_subagent_result", { agent_id: id });
      const named = /worktree `([^`]+)`/.exec(answer)![1];
      expect(readFileSync(join(named, "work.txt"), "utf-8")).toBe("unsaved work");
    } finally {
      rmSync(path, { recursive: true, force: true });
    }
  });
});

describe("agents session_shutdown leaves alone or keeps as they are", () => {
  it("adds nothing for an agent that already settled", async () => {
    const runs = heldRuns("DONE");
    const first = await boot();
    const id = await first.spawn();
    await runs.finish();
    await first.shutdown();

    expect(saved(id)).toEqual([expect.objectContaining({ status: "completed", result: "DONE" })]);
    expect(saved(id)[0].error).toBeUndefined();
  });

  it("keeps a user's stop as one while the run is still unwinding", async () => {
    const runs = heldRuns();
    const first = await boot();
    const id = await first.spawn();
    first.manager.abort(id);
    await first.shutdown();
    await runs.finish();

    expect(saved(id)).toHaveLength(1);
    const answer = await (await boot()).call("get_subagent_result", { agent_id: id });
    expect(answer).toContain("STOPPED BY THE USER");
    expect(answer).toContain("The session closed while the agent was still finishing its run.");
  });

  it("records no owned, nested or workflow child", async () => {
    heldRuns();
    const first = await boot();
    const child = (options: Record<string, unknown>) =>
      first.manager.spawn(first.pi, first.context, "worker", "go", { description: "child", ...options });
    child({ parentAgentId: "parent" });
    child({ workflowId: "wf-1" });
    child({ metadata: { owner: "herder" } });
    expect(first.manager.listAgents().map(record => record.status)).toEqual(["running", "running", "running"]);
    await first.shutdown();

    expect(branch).toEqual([]);
  });
});
