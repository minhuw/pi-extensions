/**
 * rpc-result-consumption.test.ts — pi-tasks#62.
 *
 * An RPC-spawned background agent (pi-tasks' `TaskExecute`) is not part of any
 * join group, so it nudges the parent individually when it finishes. The caller
 * joins it on the `subagents:completed` event instead — and used to have no way
 * to say the result had been read, because `get_subagent_result`, the only
 * consuming path, is a tool the *parent model* calls, not something reachable
 * over the bus. The held notification therefore landed on top of an answer the
 * parent had already given, costing a turn to dismiss.
 *
 * `subagents:rpc:consume` closes that: it is the bus-side half of what
 * `get_subagent_result` does when it hands a result back. These tests drive the
 * real extension, so what they pin is the actual delivery path — the notification
 * fires for an unjoined agent, and does not for a consumed one.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn() };
});

vi.mock("../src/worktree.js", async () => {
  const actual = await vi.importActual<typeof import("../src/worktree.js")>("../src/worktree.js");
  return { ...actual, createWorktree: vi.fn(), cleanupWorktree: vi.fn() };
});

import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { cleanupWorktree, createWorktree } from "../src/worktree.js";
import { ctx as baseCtx, makePi, trustProject } from "./helpers/boot-extension.js";

/** pi-subagents holds a completion notification for NUDGE_HOLD_MS (200ms). */
const PAST_THE_HOLD_MS = 400;

/** A dispatching bus for tests about what a second extension sees and sends. */
function makeBus() {
  const handlers = new Map<string, ((data: unknown) => void)[]>();
  return {
    emit: vi.fn((event: string, data: unknown) => {
      for (const h of [...(handlers.get(event) ?? [])]) h(data);
    }),
    on: vi.fn((event: string, handler: (data: unknown) => void) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => handlers.set(event, (handlers.get(event) ?? []).filter(h => h !== handler));
    }),
  };
}

const ctx = () => baseCtx({ mode: undefined });

const notifications = (pi: any): unknown[] =>
  pi.sendMessage.mock.calls.filter((c: any[]) => c[0]?.customType === "subagent-notification");

describe("subagents:rpc:consume", () => {
  let tmpDir: string;
  let agentDir: string;
  let prevCwd: string;
  let prevAgentDir: string | undefined;
  let prevHome: string | undefined;
  let shutdown: (() => Promise<void>) | undefined;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "pi-consume-"));
    agentDir = mkdtempSync(join(tmpdir(), "pi-consume-agentdir-"));
    prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    prevHome = process.env.HOME;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HOME = agentDir;
    prevCwd = process.cwd();
    mkdirSync(join(tmpDir, ".pi"), { recursive: true });
    writeFileSync(
      join(tmpDir, ".pi", "subagents.json"),
      JSON.stringify({ schedulingEnabled: false, outputTranscript: false }),
    );
    trustProject(tmpDir);
    process.chdir(tmpDir);
  });

  afterEach(async () => {
    await shutdown?.();
    shutdown = undefined;
  delete (globalThis as any)[Symbol.for("pi-subagents:host")];
    process.chdir(prevCwd);
    if (prevAgentDir == null) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevHome == null) delete process.env.HOME;
    else process.env.HOME = prevHome;
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  /** Boot the real extension with its RPC handlers bound, as session_start does. */
  async function boot() {
    const bus = makeBus();
    const booted = makePi({}, { events: bus });
    subagentsExtension(booted.pi);
    await booted.lifecycle.get("session_start")({}, ctx());
    shutdown = () => booted.lifecycle.get("session_shutdown")();
    return { ...booted, bus };
  }

  /** Spawn a background agent over the bus, the way pi-tasks' TaskExecute does. */
  async function spawnOverRpc(bus: ReturnType<typeof makeBus>, requestId: string, options: Record<string, unknown> = {}): Promise<string> {
    let id = "";
    bus.on(`subagents:rpc:spawn:reply:${requestId}`, (reply: any) => { id = reply.data.id; });
    bus.emit("subagents:rpc:spawn", {
      requestId,
      type: "worker",
      prompt: "go",
      options: { description: "task #1", isBackground: true, ...options },
    });
    await vi.waitFor(() => expect(id).toBeTruthy());
    return id;
  }

  it("notifies for an RPC-spawned agent nobody consumed", async () => {
    // The behaviour that makes the notification worth keeping: an unread result
    // is the caller's only signal that the agent finished.
    vi.mocked(runAgent).mockResolvedValue({ responseText: "TASK_EXECUTE_AGENT_OK", session: { dispose: vi.fn() }, aborted: false, steered: false } as any);
    const { pi, bus } = await boot();

    await spawnOverRpc(bus, "req-spawn-1");
    await new Promise(r => setTimeout(r, PAST_THE_HOLD_MS));

    expect(notifications(pi)).toHaveLength(1);
  });

  it("suppresses the notification once the caller consumes the result", async () => {
    vi.mocked(runAgent).mockResolvedValue({ responseText: "TASK_EXECUTE_AGENT_OK", session: { dispose: vi.fn() }, aborted: false, steered: false } as any);
    const { pi, bus } = await boot();

    // Join the agent the way pi-tasks does — off the lifecycle event, not the tool.
    bus.on("subagents:completed", (data: unknown) => {
      bus.emit("subagents:rpc:consume", { requestId: "req-consume", agentId: (data as { id: string }).id });
    });

    await spawnOverRpc(bus, "req-spawn-2");
    await new Promise(r => setTimeout(r, PAST_THE_HOLD_MS));

    expect(notifications(pi)).toEqual([]);
  });

  it("refuses to consume an agent that is still running", async () => {
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}) as any);
    const { bus } = await boot();

    const id = await spawnOverRpc(bus, "req-spawn-3");
    const reply = vi.fn();
    bus.on("subagents:rpc:consume:reply:req-consume-running", reply);
    bus.emit("subagents:rpc:consume", { requestId: "req-consume-running", agentId: id });

    await vi.waitFor(() => expect(reply).toHaveBeenCalled());
    expect(reply).toHaveBeenCalledWith({ success: false, error: "Agent not found or still running" });
  });

  it("refuses to consume a finished agent whose worktree is still being cleaned up", async () => {
    // The notification is what carries the branch note, which cleanup appends.
    vi.mocked(runAgent).mockResolvedValue({ responseText: "edited", session: { dispose: vi.fn() }, aborted: false, steered: false } as any);
    vi.mocked(createWorktree).mockResolvedValue({ path: "/wt/a", workPath: "/wt/a", branch: "pi-agent-a", baseSha: "abc" });
    let finishCleanup!: () => void;
    vi.mocked(cleanupWorktree).mockImplementation(() => new Promise(resolve => {
      finishCleanup = () => resolve({ hasChanges: true, branch: "pi-agent-a" });
    }));
    const { pi, bus, lifecycle } = await boot();
    const consume = async (requestId: string, agentId: string) => {
      const reply = vi.fn();
      bus.on(`subagents:rpc:consume:reply:${requestId}`, reply);
      bus.emit("subagents:rpc:consume", { requestId, agentId });
      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      return reply.mock.calls[0][0];
    };
    const settled = new Promise<void>(resolve => bus.on("subagents:completed", () => resolve()));

    const id = await spawnOverRpc(bus, "req-spawn-wt", { isolation: "worktree" });
    await vi.waitFor(() => expect(cleanupWorktree).toHaveBeenCalled());
    expect(await consume("req-consume-early", id)).toEqual({ success: false, error: "Agent not found or still running" });

    finishCleanup();
    await settled;
    await lifecycle.get("turn_end")({ message: { role: "assistant", stopReason: "stop" } });
    expect(notifications(pi)).toEqual([[expect.objectContaining({
      content: expect.stringContaining("Changes saved to branch `pi-agent-a`"),
    }), expect.anything()]]);
    expect(await consume("req-consume-late", id)).toEqual({ success: true });
  });

  it("reports an unknown agent rather than silently succeeding", async () => {
    const { bus } = await boot();
    const reply = vi.fn();
    bus.on("subagents:rpc:consume:reply:req-consume-unknown", reply);
    bus.emit("subagents:rpc:consume", { requestId: "req-consume-unknown", agentId: "no-such-agent" });

    await vi.waitFor(() => expect(reply).toHaveBeenCalled());
    expect(reply).toHaveBeenCalledWith({ success: false, error: "Agent not found or still running" });
  });
});
