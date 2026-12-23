/**
 * Session overrides through the booted extension: which activation clears and
 * publishes, what the Agent tool, `/agents model`, the scheduler and the
 * wizard hand the runner, and what a continuation's options make the REAL
 * runner do.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn() };
});

import { rootManager } from "../test/helpers/manager-probe.js";
import { runAgent } from "../src/agent-runner.js";
import { getAgentConfig, registerAgents } from "../src/agent-types.js";
import subagentsExtension from "../src/index.js";
import { getSessionModelOverrides, writeSessionOverride } from "../src/model-overrides.js";
import { resolveStorePath, ScheduleStore } from "../src/schedule-store.js";
import type { SubagentSessionOverridesHook } from "../src/session-override-hook.js";
import { createAgentsMenu } from "../src/ui/agents-menu.js";
import { createWorkflowHost } from "../src/workflow/host.js";
import { ctx, type Hermetic, hermeticDir, makePi, textOf } from "../test/helpers/boot-extension.js";
import { fauxModelBackend } from "../test/helpers/faux-model-backend.js";
import { registerFauxProvider } from "../test/helpers/pi-ai.js";
import { writeSavedSession } from "./support/saved-session.js";

// The continuation tests run the real runAgent, which builds a real pi session.
vi.setConfig({ testTimeout: 30_000 });

const MODES_KEY = Symbol.for("pi-extensions.session-modes");
const HOOK_KEY = Symbol.for("pi-extensions.subagent-model-overrides");
const HOOK_STATE_KEY = Symbol.for("pi-extensions.subagent-model-overrides.hook-state");
const SESSIONS_KEY = Symbol.for("pi-extensions.subagent-model-overrides.sessions");
const ROOT = "root-session";
const CHILD = "child-session";
/** A pair no registry here can run. */
const UNAVAILABLE = { provider: "other", modelId: "gone" };

const MODELS = [
  { provider: "magpie", id: "codex/gpt-6-luna", name: "GPT-6 Luna" },
  { provider: "magpie", id: "deepseek-v3.2", name: "DeepSeek V3.2" },
];

let branch: any[] = [];

function sessionCtx(sessionId = ROOT) {
  return ctx({
    model: MODELS[0],
    modelRegistry: {
      find: vi.fn((provider: string, id: string) => MODELS.find(m => m.provider === provider && m.id === id)),
      getAvailable: vi.fn(() => MODELS),
      getAll: vi.fn(() => MODELS),
    },
    sessionManager: { getSessionId: vi.fn(() => sessionId), getBranch: vi.fn(() => branch) },
  });
}

const hook = () => (globalThis as Record<PropertyKey, unknown>)[HOOK_KEY] as SubagentSessionOverridesHook | undefined;

let hermetic: Hermetic | undefined;
const booted: Array<ReturnType<typeof makePi>> = [];

/** Boot one activation of the real extension, with `appendEntry` landing on `branch` as pi's session does. */
function boot() {
  const b = makePi();
  b.pi.appendEntry = vi.fn((customType: string, data: unknown) => branch.push({ type: "custom", customType, data }));
  subagentsExtension(b.pi);
  booted.push(b);
  return b;
}

async function start(sessionId = ROOT) {
  const b = boot();
  await b.lifecycle.get("session_start")?.({}, sessionCtx(sessionId));
  return b;
}

/** Runs settle at once on the model and thinking level the runner was handed, saved to `sessionFile`. */
function scriptRun(sessionFile?: string) {
  vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, options: any) => {
    const session = {
      model: options.model ?? MODELS[0],
      thinkingLevel: options.thinkingLevel,
      dispose: vi.fn(),
      subscribe: vi.fn(() => () => {}),
      messages: [],
      getActiveToolNames: vi.fn(() => []),
      sessionManager: { getSessionFile: () => sessionFile },
    };
    options.onSessionCreated?.(session);
    return { responseText: "done", session, aborted: false, steered: false } as never;
  });
}

const lastRunOptions = () => vi.mocked(runAgent).mock.lastCall![3] as any;

beforeEach(() => {
  branch = [];
  registerAgents(new Map());
  vi.mocked(runAgent).mockReset();
  hermetic = hermeticDir({ settings: { schedulingEnabled: false, outputTranscript: false } });
});

afterEach(async () => {
  for (const b of booted.splice(0)) await b.lifecycle.get("session_shutdown")?.({}, sessionCtx());
  for (const key of [MODES_KEY, HOOK_KEY, HOOK_STATE_KEY, SESSIONS_KEY, Symbol.for("pi-subagents:host")]) {
    delete (globalThis as Record<PropertyKey, unknown>)[key];
  }
  registerAgents(new Map());
  hermetic?.restore();
  hermetic = undefined;
  vi.useRealTimers();
});

describe("which activation clears and publishes", () => {
  it("publishes the hook only from session_start, after clearing the session's stale bindings", async () => {
    const b = boot();
    expect(hook()).toBeUndefined();
    writeSessionOverride(ROOT, "recon", { model: { provider: "magpie", modelId: "deepseek-v3.2" } });

    await b.lifecycle.get("session_start")?.({}, sessionCtx());

    expect(getSessionModelOverrides(ROOT)).toEqual({});
    expect(typeof hook()?.set).toBe("function");
  });

  it("cannot verify a stale root through an activation rebound to another session", async () => {
    const b = await start();
    const h = hook()!;
    await b.lifecycle.get("session_start")({}, sessionCtx(CHILD));
    expect(() => h.verifyWorker(ROOT, ["magpie/deepseek-v3.2"])).toThrow(/no live session/);
    expect(h.verifyWorker(CHILD, ["magpie/deepseek-v3.2"])).toEqual({
      workers: [{ provider: "magpie", modelId: "deepseek-v3.2" }],
    });
  });

  it("leaves a live instance's bindings to a superseded instance's start, switch and shutdown, and spawns on them", async () => {
    const older = await start();
    hook()!.set(ROOT, { model: "magpie/deepseek-v3.2", thinking: "low" }, "recon");
    // A second instance of the same saved session takes the id over.
    const newer = await start();
    expect(getAgentConfig("recon", ROOT)).toMatchObject({ model: "magpie/deepseek-v3.2", thinking: "low" });

    await older.lifecycle.get("session_before_switch")?.({ reason: "new" }, sessionCtx());
    await older.lifecycle.get("session_shutdown")?.({}, sessionCtx());
    expect(getAgentConfig("recon", ROOT)).toMatchObject({ model: "magpie/deepseek-v3.2", thinking: "low" });

    scriptRun();
    await newer.tools.get("Agent").execute(
      "tc-newer",
      { prompt: "go", description: "d", subagent_type: "recon", thinking: "high", run_in_background: false },
      undefined,
      vi.fn(),
      sessionCtx(),
    );
    expect(lastRunOptions()).toMatchObject({ model: MODELS[1], thinkingLevel: "low", rootSessionId: ROOT });

    await newer.lifecycle.get("session_shutdown")?.({}, sessionCtx());
    expect(getSessionModelOverrides(ROOT)).toEqual({});
    expect(hook()).toBeUndefined();
  });

  it("leaves the root session's bindings to a child session's start, switch and shutdown", async () => {
    await start(ROOT);
    hook()!.set(ROOT, { model: "magpie/deepseek-v3.2", thinking: "low" }, "recon");

    const child = await start(CHILD);
    hook()!.set(CHILD, { model: "magpie/codex/gpt-6-luna" }, "recon");
    await child.lifecycle.get("session_before_switch")?.({ reason: "new" }, sessionCtx(CHILD));
    expect(getSessionModelOverrides(CHILD)).toEqual({});
    await child.lifecycle.get("session_shutdown")?.({}, sessionCtx(CHILD));

    expect(() => hook()!.set(CHILD, { thinking: "low" }, "recon")).toThrow(/no live session owns/);
    expect(getAgentConfig("recon", ROOT)).toMatchObject({ model: "magpie/deepseek-v3.2", thinking: "low" });
    expect(hook()!.set(ROOT, { thinking: "high" }, "recon")).toEqual(["recon"]);
  });
});

describe("/agents model --session", () => {
  it("keeps both roots' thinking pins and the other root's model through picker and detail resets", async () => {
    const otherRoot = "other-root";
    const b = await start(ROOT);
    await start(otherRoot);
    const command = b.commands.get("agents");
    const c = sessionCtx(ROOT);
    const original = getAgentConfig("recon")?.model;
    const overrides = hook()!;
    const otherBinding = { model: "magpie/codex/gpt-6-luna", thinking: "high" };
    overrides.set(otherRoot, otherBinding, "recon");
    overrides.set(ROOT, { model: "magpie/deepseek-v3.2", thinking: "low" }, "recon");

    await command.handler("model recon inherit", c);
    expect(overrides.get(ROOT)).toEqual({ recon: { thinking: "low" } });
    expect(overrides.get(otherRoot)).toEqual({ recon: otherBinding });

    c.hasUI = true;
    c.ui.select = vi.fn().mockResolvedValueOnce("magpie/deepseek-v3.2").mockResolvedValueOnce("Reset to agent default");
    await command.handler("model recon -s", c);
    expect(overrides.get(ROOT)).toEqual({ recon: { model: "magpie/deepseek-v3.2", thinking: "low" } });
    await command.handler("model recon -s", c);
    expect(c.ui.notify).toHaveBeenLastCalledWith("recon session model override cleared (now using inherit parent model)", "info");
    expect(overrides.get(ROOT)).toEqual({ recon: { thinking: "low" } });
    expect(getAgentConfig("recon", ROOT)?.model).toBeUndefined();
    expect(overrides.get(otherRoot)).toEqual({ recon: otherBinding });

    await command.handler("model recon magpie/deepseek-v3.2 -s", c);
    c.ui.select = vi.fn()
      .mockImplementationOnce((_title: string, options: string[]) => options.find(option => option.startsWith("Agent types (")))
      .mockResolvedValueOnce("Reset model override");
    c.ui.custom = vi.fn().mockResolvedValueOnce("recon");
    await command.handler("", c);
    expect(c.ui.notify).toHaveBeenLastCalledWith(`recon model reset to default (${original})`, "info");
    expect(getAgentConfig("recon", ROOT)).toMatchObject({ model: original, thinking: "low" });
    expect(overrides.get(ROOT)).toEqual({ recon: { thinking: "low" } });
    expect(overrides.get(otherRoot)).toEqual({ recon: otherBinding });

    // The Swarm hook replaces both halves, so omitting thinking still clears it.
    overrides.set(ROOT, { model: "magpie/deepseek-v3.2" }, "recon");
    expect(overrides.get(ROOT)).toEqual({ recon: { model: "magpie/deepseek-v3.2" } });
  });

  it("binds only the model half, so the session's thinking pin survives writes, resets and a persistent write", async () => {
    const b = await start();
    const command = b.commands.get("agents");
    const c = sessionCtx();
    const lastNote = () => c.ui.notify.mock.lastCall?.[0] as string;
    hook()!.set(ROOT, { thinking: "low" }, "recon");

    await command.handler("model recon", c);
    expect(lastNote()).not.toContain("override]");

    await command.handler("model recon magpie/deepseek-v3.2 --session", c);
    expect(getSessionModelOverrides(ROOT).recon).toEqual({
      model: { provider: "magpie", modelId: "deepseek-v3.2" },
      thinking: "low",
    });
    await command.handler("model recon", c);
    expect(lastNote()).toContain("[session override]");

    await command.handler("model recon default --session", c);
    expect(getSessionModelOverrides(ROOT).recon).toEqual({ thinking: "low" });

    await command.handler("model recon magpie/deepseek-v3.2 --session", c);
    await command.handler("model recon magpie/codex/gpt-6-luna", c);
    expect(getSessionModelOverrides(ROOT).recon).toEqual({ thinking: "low" });
    expect(getAgentConfig("recon", ROOT)).toMatchObject({ model: "magpie/codex/gpt-6-luna", thinking: "low" });
  });
});

describe("what the runner is handed", () => {
  it("stores a scheduled job's own thinking argument, not the session's pin", async () => {
    hermetic!.restore();
    hermetic = hermeticDir({ settings: { schedulingEnabled: true, outputTranscript: false } });
    const b = await start();
    hook()!.set(ROOT, { thinking: "max" }, "worker");

    const reply = await b.tools.get("Agent").execute(
      "tc-sched",
      { prompt: "sweep", description: "nightly sweep", schedule: "1h", subagent_type: "worker", thinking: "off" },
      undefined,
      undefined,
      sessionCtx(),
    );
    expect(textOf(reply)).toContain("Scheduled");

    const job = new ScheduleStore(resolveStorePath(process.cwd(), ROOT)).list().find(j => j.name === "nightly sweep");
    expect(job?.thinking).toBe("off");
  });

  it("resolves the first Foreman worker at schedule fire time, then returns to the session binding", async () => {
    hermetic!.restore();
    hermetic = hermeticDir({ settings: { schedulingEnabled: true, outputTranscript: false } });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    scriptRun();
    const b = await start();
    const h = hook()!;
    h.set(ROOT, { model: "magpie/codex/gpt-6-luna", thinking: "low" }, "worker");
    const reply = await b.tools.get("Agent").execute(
      "tc-job", { prompt: "go", description: "job", schedule: "1s", subagent_type: "worker", worker_slot: "" },
      undefined, undefined, sessionCtx(),
    );
    expect(textOf(reply)).toContain("Scheduled");
    const modes = new Map([[ROOT, new Set(["foreman"])]]);
    const pool = h.verifyWorker(ROOT, ["magpie/deepseek-v3.2", "magpie/codex/gpt-6-luna"], "high");
    (globalThis as Record<symbol, unknown>)[MODES_KEY] = { modes, foreman: new Map([[ROOT, pool]]) };
    await vi.advanceTimersByTimeAsync(1_000);
    expect(lastRunOptions()).toMatchObject({ rootSessionId: ROOT, model: MODELS[1], thinkingLevel: "high" });
    modes.clear();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(lastRunOptions()).toMatchObject({ rootSessionId: ROOT, model: MODELS[0], thinkingLevel: "low" });
  });

  it("spawns the /agents generate wizard's worker with the root session id", async () => {
    const spawnAndWait = vi.fn(async () => ({ record: { status: "completed", result: "ok" } }));
    const menu = createAgentsMenu({
      pi: {} as any,
      manager: { spawnAndWait, getRecord: vi.fn(), listAgents: vi.fn(() => []) } as any,
      scheduler: { isActive: () => false, list: () => [] } as any,
      workflowMenuDeps: { tasks: new Map() } as any,
      isWorkflowsEnabled: () => false,
      reloadCustomAgents: () => {},
      getModelLabel: () => "inherit",
      viewAgentConversation: async () => {},
      showSettings: async () => {},
      listExternalAgents: () => [],
      viewExternalConversation: async () => {},
      formatOverrideBadge: () => "",
      promptAgentModelPicker: async () => {},
      resetAgentModel: () => {},
    });
    mkdirSync(join(process.cwd(), ".pi", "agents"), { recursive: true });

    await menu.showAgentsMenu({
      ...sessionCtx(),
      ui: {
        select: vi.fn(async (label: string) => {
          if (label === "Agents") return "Create new agent";
          if (label === "Choose location") return "Project (.pi/agents/)";
          return "Generate with Claude (recommended)";
        }),
        input: vi.fn(async (label: string) => (label.startsWith("Describe") ? "a reviewer" : "reviewer")),
        confirm: vi.fn(async () => true),
        notify: vi.fn(),
      },
    } as any);

    expect(spawnAndWait).toHaveBeenCalledTimes(1);
    expect(spawnAndWait.mock.calls[0]).toEqual(expect.arrayContaining(["worker", expect.objectContaining({ rootSessionId: ROOT })]));
  });
});

describe("a continuation's options, run by the real runner", () => {
  let faux: ReturnType<typeof registerFauxProvider>;
  let dir: string;
  /** Where the mocked runs say they saved their conversation. */
  let placeholderFile: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "continuation-"));
    placeholderFile = join(dir, "placeholder.jsonl");
    writeFileSync(placeholderFile, "");
    faux = registerFauxProvider({
      provider: "faux",
      models: ["faux-parent", "faux-saved"].map(id => ({ id, contextWindow: 200_000, reasoning: true })),
    });
  });

  afterEach(() => faux.unregister());

  /**
   * Feed `options` to the real `runAgent` on a conversation another parent
   * spawned (as `/fork` and `/clone` leave behind), under an unavailable
   * `worker` binding, and expect a fork on the saved model.
   */
  async function expectForkOnSavedModel(options: any) {
    expect(options.resumeSessionFile).toBe(placeholderFile);
    writeSessionOverride(ROOT, "worker", { model: UNAVAILABLE, thinking: "low" });
    const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
    const parent = faux.getModel("faux-parent")!;
    const backend = fauxModelBackend(parent);
    const models = [parent, faux.getModel("faux-saved")!];
    const file = writeSavedSession(join(dir, "saved.jsonl"), process.cwd(), join(dir, "original-parent.jsonl"));
    const original = readFileSync(file, "utf-8");
    let captured: any;
    try {
      await actual.runAgent({
        cwd: process.cwd(),
        model: parent,
        modelRegistry: {
          ...backend.modelRegistry,
          runtime: backend.modelRuntime,
          find: (provider: string, id: string) => models.find(m => m.provider === provider && m.id === id),
          getAll: () => models,
          getAvailable: () => models,
        },
        thinkingLevel: "medium",
        getSystemPrompt: () => "PARENT",
        isProjectTrusted: () => true,
        sessionManager: { getSessionId: () => ROOT, getSessionFile: () => join(dir, "this-parent.jsonl") },
      } as any, "worker", "continue please", {
        ...options,
        pi: { exec: async () => ({ code: 1, stdout: "", stderr: "" }) } as any,
        signal: undefined,
        resumeSessionFile: file,
        onSessionCreated: (session: any) => { captured = session; },
      });
    } catch {
      // The turn may fail; the session pi constructed is what is under test.
    }
    expect(captured.model).toBe(faux.getModel("faux-saved"));
    expect(captured.thinkingLevel).toBe("high");
    expect(captured.sessionManager.getSessionFile()).not.toBe(file);
    expect(readFileSync(file, "utf-8")).toBe(original);
  }

  it("Agent({ resume }): a live resume ignores the binding, and a reopen from another parent forks", async () => {
    scriptRun(placeholderFile);
    const first = await start();
    const spawned = await first.tools.get("Agent").execute(
      "tc-spawn",
      { prompt: "go", description: "d", subagent_type: "worker", run_in_background: false },
      undefined,
      vi.fn(),
      sessionCtx(),
    );
    const agentId = (spawned as any).details.agentId as string;

    // A missing pool would refuse any fresh worker, including on a later activation.
    (globalThis as Record<symbol, unknown>)[MODES_KEY] = { modes: new Map([[ROOT, new Set(["foreman"])]]) };
    writeSessionOverride(ROOT, "worker", { model: UNAVAILABLE });
    const resumed = await first.tools.get("Agent").execute(
      "tc-resume",
      { prompt: "more", description: "d", subagent_type: "worker", resume: agentId, run_in_background: false, worker_slot: 0 },
      undefined,
      vi.fn(),
      sessionCtx(),
    );
    expect(textOf(resumed)).toContain("Agent resumed.");
    // The manager's own resume reopens its conversation in place.
    expect(lastRunOptions()).toMatchObject({ resumeSessionFile: placeholderFile, keepSessionModel: true });
    expect(lastRunOptions().model).toBeUndefined();
    await first.lifecycle.get("session_shutdown")?.({}, sessionCtx());

    // A second activation finds only the saved record: the reopen-from-disk branch.
    const second = await start();
    writeSessionOverride(ROOT, "worker", { model: UNAVAILABLE });
    await second.tools.get("Agent").execute(
      "tc-reopen",
      { prompt: "keep going", description: "d", subagent_type: "worker", resume: agentId, run_in_background: false, worker_slot: "   " },
      undefined,
      vi.fn(),
      sessionCtx(),
    );
    const options = lastRunOptions();
    expect([options.model, options.thinkingLevel, options.keepSessionModel]).toEqual([undefined, undefined, undefined]);
    await expectForkOnSavedModel(options);
  });

  it("@handle: reopening an evicted agent from another parent forks", async () => {
    // The manager's cleanup interval starts in its constructor, so the clock is faked before boot.
    vi.useFakeTimers({ toFake: ["setInterval", "Date"] });
    scriptRun(placeholderFile);
    const b = boot();
    const spawned = await b.tools.get("Agent").execute(
      "tc-spawn",
      { prompt: "go", description: "d", subagent_type: "worker", run_in_background: true },
      undefined,
      vi.fn(),
      sessionCtx(),
    );
    const agentId = /Agent ID: (\S+)/.exec(textOf(spawned))![1];
    await new Promise(r => setImmediate(r));
    const record = rootManager()!.getRecord(agentId)!;
    record.sessionFile = placeholderFile;
    record.completedAt = Date.now() - 11 * 60_000;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(rootManager()!.getRecord(agentId)).toBeUndefined();

    vi.mocked(runAgent).mockClear();
    const uiCtx = sessionCtx();
    const handled = await b.lifecycle.get("input")({ type: "input", text: "@worker anything else?", source: "interactive" }, uiCtx);
    expect(handled).toEqual({ action: "handled" });
    vi.useRealTimers();
    await expectForkOnSavedModel(lastRunOptions());
  });

  it("workflow: reopening an evicted child from another parent forks", async () => {
    const spawnAndWait = vi.fn(async (_pi: any, _ctx: any, _type: string, _prompt: string, _options: any, onSpawned?: (id: string) => void) => {
      const record = {
        id: "child-7",
        type: "worker",
        description: "worker",
        status: "completed",
        result: "done",
        toolUses: 0,
        startedAt: 0,
        lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
        compactionCount: 0,
        sessionFile: placeholderFile,
      } as any;
      onSpawned?.(record.id);
      return { id: record.id, record };
    });
    const manager = { spawnAndWait, resume: vi.fn(async () => undefined), getRecord: () => undefined, abort: vi.fn() } as any;
    const host = createWorkflowHost({ pi: {} as any, ctx: ctx(), manager, workflowId: "wf-1" });

    await host.spawnAgent({ agentId: "wf-agent-0", index: 0, prompt: "build it", label: "worker", agentType: "worker" });
    await host.resumeAgent?.("wf-agent-0", "fix the review findings");

    await expectForkOnSavedModel(spawnAndWait.mock.calls[1][4]);
  });
});
