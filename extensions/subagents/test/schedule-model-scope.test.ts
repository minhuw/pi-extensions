/**
 * A scheduled job's scope/model situation can change between creation and fire:
 * the allowlist settings or the registry can move while the job sits armed.
 * Fire-time resolution therefore has to apply the same scope check as every
 * other spawn, not rely on whatever was true when the job was created.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerAgents } from "../src/agent-types.js";
import { isScopeModelsEnabled, setScopeModelsEnabled } from "../src/model-scope.js";
import { SubagentScheduler } from "../src/schedule.js";
import { ScheduleStore } from "../src/schedule-store.js";

const CONFIGURED = { provider: "anthropic", id: "configured", name: "Configured" };
const PARENT = { provider: "anthropic", id: "parent", name: "Parent" };

function registryFor(models: any[]) {
  return {
    find: vi.fn((provider: string, id: string) =>
      models.find(m => m.provider === provider && m.id === id)),
    getAvailable: vi.fn(() => models),
    getAll: vi.fn(() => models),
  };
}

describe("SubagentScheduler — model scope at fire time", () => {
  let tmp: string;
  let projectDir: string;
  let agentDir: string;
  let prevAgentDir: string | undefined;
  let prevEnabled: boolean;
  let store: ScheduleStore;
  let scheduler: SubagentScheduler;
  let manager: any;
  let pi: any;
  let ctx: any;
  let notify: ReturnType<typeof vi.fn>;

  function setEnabledModels(models: string[]) {
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify({ enabledModels: models }));
  }

  beforeEach(() => {
    vi.useFakeTimers();
    registerAgents(new Map());
    tmp = mkdtempSync(join(tmpdir(), "scheduler-scope-"));
    projectDir = mkdtempSync(join(tmpdir(), "scheduler-scope-project-"));
    agentDir = mkdtempSync(join(tmpdir(), "scheduler-scope-global-"));
    prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    prevEnabled = isScopeModelsEnabled();
    registerAgents(new Map([["pinned", {
      name: "pinned",
      displayName: "Pinned",
      description: "an agent whose file pins a model",
      extensions: false,
      skills: false,
      model: "anthropic/configured",
      systemPrompt: "pinned",
      promptMode: "replace",
    } as any]]));
    notify = vi.fn();
    store = new ScheduleStore(join(tmp, "s.json"));
    scheduler = new SubagentScheduler();
    manager = {
      spawn: vi.fn(() => "agent-1"),
      awaitStartup: vi.fn(async () => {}),
      getRecord: vi.fn(() => ({ promise: Promise.resolve("done") })),
    } as any;
    pi = { events: { emit: vi.fn() } } as any;
    ctx = {
      cwd: projectDir,
      model: PARENT,
      modelRegistry: registryFor([CONFIGURED, PARENT]),
      sessionManager: { getSessionId: () => "sess-scope" },
      ui: { notify },
    } as any;
    scheduler.start(pi, ctx, manager, store);
  });

  afterEach(() => {
    scheduler.stop();
    vi.useRealTimers();
    setScopeModelsEnabled(prevEnabled);
    if (prevAgentDir == null) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    registerAgents(new Map());
    rmSync(tmp, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });

  it("applies the scope check at fire time when the allowlist changes after creation", () => {
    // In scope when the job is created.
    setEnabledModels(["anthropic/configured"]);
    setScopeModelsEnabled(true);
    scheduler.addJob({
      name: "scope-change",
      description: "nightly",
      schedule: "+1s",
      subagent_type: "pinned",
      prompt: "go",
    });

    // Between creation and fire, the user narrows enabledModels to the parent
    // model so the configured model is out of scope. The fire must warn
    // (configured models keep the warn-and-proceed policy) and still spawn it.
    setEnabledModels(["anthropic/parent"]);
    vi.advanceTimersByTime(2_000);

    expect(manager.spawn).toHaveBeenCalledTimes(1);
    expect(manager.spawn.mock.calls[0][4].model).toEqual(CONFIGURED);
    expect(notify).toHaveBeenCalledWith(
      'Agent "Pinned" using out-of-scope model "anthropic/configured"',
      "warning",
    );
  });

  it("does not warn when an enabled model becomes available between runs", async () => {
    setEnabledModels(["anthropic/parent", "anthropic/configured"]);
    setScopeModelsEnabled(true);
    ctx.modelRegistry.getAvailable.mockReturnValue([PARENT]);
    scheduler.addJob({
      name: "provider-recovery",
      description: "retry when available",
      schedule: "1s",
      subagent_type: "pinned",
      prompt: "go",
    });

    // The first run resolves the allowlist while only the parent is available.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(manager.spawn).toHaveBeenCalledTimes(1);
    expect(manager.spawn.mock.calls[0][4].model).toEqual(PARENT);

    // The same registry now offers the configured model. Settings are unchanged.
    ctx.modelRegistry.getAvailable.mockReturnValue([PARENT, CONFIGURED]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(manager.spawn).toHaveBeenCalledTimes(2);
    expect(manager.spawn.mock.calls[1][4].model).toEqual(CONFIGURED);
    expect(notify).not.toHaveBeenCalled();
  });

  it("re-resolves a changed parent model and applies scope at fire time", () => {
    // No configured model: the job inherits the parent at fire time.
    setEnabledModels(["anthropic/configured"]);
    setScopeModelsEnabled(true);
    scheduler.addJob({
      name: "parent-change",
      description: "nightly",
      schedule: "+1s",
      subagent_type: "worker",
      prompt: "go",
    });

    const changedParent = { provider: "anthropic", id: "changed-parent", name: "Changed Parent" };
    ctx.model = changedParent;
    ctx.modelRegistry = registryFor([CONFIGURED, changedParent]);
    vi.advanceTimersByTime(2_000);

    expect(manager.spawn).toHaveBeenCalledTimes(1);
    expect(manager.spawn.mock.calls[0][4].model).toEqual(changedParent);
    expect(notify).toHaveBeenCalledWith(
      'Agent "Worker" using out-of-scope model "anthropic/changed-parent"',
      "warning",
    );
  });
});
