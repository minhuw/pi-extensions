/**
 * Session-scoped subagent overrides: the cross-extension hook, how a binding is
 * verified, and what a real child session (the real `runAgent`) runs on.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/custom-agents.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/custom-agents.js")>();
  return { ...actual, loadCustomAgents: vi.fn(actual.loadCustomAgents) };
});

import { runAgent, type RunOptions } from "../src/agent-runner.js";
import { getAgentConfig, getAgentRegistrySnapshot, registerAgents } from "../src/agent-types.js";
import { loadCustomAgents } from "../src/custom-agents.js";
import { DEFAULT_AGENTS } from "../src/default-agents.js";
import {
  clearAgentModelOverride,
  getSessionModelOverrides,
  setAgentModelOverride,
  writeSessionOverride,
} from "../src/model-overrides.js";
import { verifySessionModel } from "../src/model-resolver.js";
import { createNestedSubagentTools } from "../src/nested-tools.js";
import {
  claimSession,
  releaseSession,
  type SessionOwner,
  sessionOwner,
  type SubagentSessionOverridesHook,
} from "../src/session-override-hook.js";
import type { AgentConfig } from "../src/types.js";
import { fauxModelBackend } from "../test/helpers/faux-model-backend.js";
import { registerFauxProvider } from "../test/helpers/pi-ai.js";
import { writeSavedSession } from "./support/saved-session.js";

// The real runAgent builds a real pi session, which a loaded suite can take a while to do.
vi.setConfig({ testTimeout: 30_000 });

const MODES_KEY = Symbol.for("pi-extensions.session-modes");
const HOOK_KEY = Symbol.for("pi-extensions.subagent-model-overrides");
const HOOK_STATE_KEY = Symbol.for("pi-extensions.subagent-model-overrides.hook-state");
const SESSIONS_KEY = Symbol.for("pi-extensions.subagent-model-overrides.sessions");
const SESSION = "session-a";
const OTHER = "session-b";

const HIDDEN: AgentConfig = {
  name: "hidden-helper",
  description: "Not for models",
  extensions: false,
  skills: false,
  systemPrompt: "Hidden.",
  promptMode: "replace",
  modelVisible: false,
};
const DISABLED: AgentConfig = { ...HIDDEN, name: "retired", description: "Disabled", modelVisible: undefined, enabled: false };

type Pair = [provider: string, id: string];

/** `pairs` are registered; `available` (default: all of them) can run. */
function registry(pairs: Pair[], available: Pair[] = pairs) {
  const has = (list: Pair[], provider: string, id: string) => list.some(([p, i]) => p === provider && i === id);
  return {
    find: (provider: string, id: string) => (has(pairs, provider, id) ? { provider, id, name: id } : undefined),
    getAvailable: () => available.map(([provider, id]) => ({ provider, id, name: id })),
    getAll: () => pairs.map(([provider, id]) => ({ provider, id, name: id })),
  };
}

/** An activation that knows this module's agent types and runs `modelRegistry`. */
function owner(modelRegistry: unknown): SessionOwner {
  return { types: () => getAgentRegistrySnapshot(), modelRegistry: () => modelRegistry as any };
}

const hook = () => (globalThis as Record<PropertyKey, unknown>)[HOOK_KEY] as SubagentSessionOverridesHook | undefined;

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "session-overrides-"));
  registerAgents(new Map([["hidden-helper", HIDDEN], ["retired", DISABLED]]));
});

afterEach(() => {
  for (const key of [MODES_KEY, HOOK_KEY, HOOK_STATE_KEY, SESSIONS_KEY]) delete (globalThis as Record<PropertyKey, unknown>)[key];
  clearAgentModelOverride("recon", "persistent");
  registerAgents(new Map());
  rmSync(cwd, { recursive: true, force: true });
});

describe("the session-override hook", () => {
  it("binds, reads back and clears; an omitted field clears its half; no agent means every bindable type", () => {
    claimSession(SESSION, owner(registry([["faux", "faux-a"], ["faux", "faux-b"]])));
    const h = hook()!;

    expect(h.set(SESSION, { model: "faux/faux-a", thinking: "low" }, "Recon")).toEqual(["recon"]);
    expect(h.get(SESSION)).toEqual({ recon: { model: "faux/faux-a", thinking: "low" } });
    expect(getAgentConfig("recon", SESSION)).toMatchObject({ model: "faux/faux-a", thinking: "low" });
    expect(h.set(SESSION, { model: "faux/faux-a", thinking: "low" }, "recon")).toEqual([]);

    h.set(SESSION, { model: "faux/faux-b" }, "recon");
    expect(h.get(SESSION)).toEqual({ recon: { model: "faux/faux-b" } });
    expect(h.set(SESSION, {}, "recon")).toEqual(["recon"]);
    expect(h.get(SESSION)).toEqual({});

    expect(h.set(SESSION, { model: "faux/faux-a" }).sort()).toEqual(["analyst", "recon", "worker"]);
    expect(getAgentConfig("council-caspar", SESSION)?.model).toBe(DEFAULT_AGENTS.get("council-caspar")?.model);
    expect(h.get(OTHER)).toEqual({});
    expect(getAgentConfig("recon")?.model).toBe(DEFAULT_AGENTS.get("recon")?.model);
    expect(h.clear(SESSION).sort()).toEqual(["analyst", "recon", "worker"]);
    expect(h.get(SESSION)).toEqual({});
  });

  it("upgrades the pre-Foreman hook in place on claim and keeps the other live owner", () => {
    const previous = owner(registry([["old", "one"]]));
    const other = owner(registry([["gw", "private/one"]]));
    claimSession(OTHER, other);
    // Recreate the process-global state left by the old extension with its three real methods.
    const { set, clear, get } = hook()!;
    const legacy = { set, clear, get };
    const owners = new Map([[SESSION, previous], [OTHER, other]]);
    const slot = globalThis as Record<PropertyKey, unknown>;
    slot[HOOK_STATE_KEY] = { hook: legacy, owners };
    slot[HOOK_KEY] = legacy;
    legacy.set(OTHER, { thinking: "low" }, "worker");

    const current = owner(registry([["gw/private", "one"]]));
    expect(claimSession(SESSION, current)).toBe(previous);
    expect(releaseSession(SESSION, previous)).toBe(false);
    expect(owners.get(SESSION)).toBe(current);
    const h = hook()!;
    expect(h).toBe(legacy);
    expect(h.verifyWorker(SESSION, ["gw/private/one"])).toEqual({ workers: [{ provider: "gw/private", modelId: "one" }] });
    expect(h.verifyWorker(OTHER, ["gw/private/one"])).toEqual({ workers: [{ provider: "gw", modelId: "private/one" }] });
    expect(() => h.verifyWorker(SESSION, ["old/one"])).toThrow(/not registered/);
    expect(h.get(OTHER)).toEqual({ worker: { thinking: "low" } });
    expect(h.clear(OTHER, "worker")).toEqual(["worker"]);

    expect(releaseSession(SESSION, current)).toBe(true);
    expect(hook()).toBe(h);
    expect(releaseSession(OTHER, other)).toBe(true);
    expect(hook()).toBeUndefined();
  });

  it("verifies ordered Foreman pairs once against the live owner without writing overrides", () => {
    const models = registry([["gw/private", "one"], ["faux", "two"]]);
    const lookup = vi.spyOn(models, "getAvailable");
    const live = owner(models);
    claimSession(SESSION, live);
    const h = hook()!;
    h.set(SESSION, { thinking: "low" }, "worker");
    expect(h.verifyWorker(SESSION, ["gw/private/one", "faux/two"], " HIGH ")).toEqual({
      workers: [{ provider: "gw/private", modelId: "one" }, { provider: "faux", modelId: "two" }],
      thinking: "high",
    });
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(h.get(SESSION)).toEqual({ worker: { thinking: "low" } });
    releaseSession(SESSION, live);
    expect(() => h.verifyWorker(SESSION, ["faux/two"])).toThrow(/no live session/);
  });

  it("checks exact Foreman pairs without splitting them and refuses missing, unavailable or repeated ones", () => {
    const pair = (provider: string, modelId: string) => ({ provider, modelId });
    const lookalikes = [pair("gw/private", "one"), pair("gw", "private/one")];
    claimSession(SESSION, owner(registry([["gw/private", "one"], ["gw", "private/one"], ["faux", "two"]])));
    const h = hook()!;
    expect(h.verifyWorker(SESSION, lookalikes)).toEqual({ workers: lookalikes });
    expect(() => h.verifyWorker(SESSION, [lookalikes[0], { ...lookalikes[0] }])).toThrow(/duplicate.*"gw\/private\/one"/i);
    expect(() => h.verifyWorker(SESSION, [pair("faux", "two"), "faux/two"])).toThrow(/duplicate/i);
    for (const malformed of [null, {}, pair("faux", ""), pair(" faux", "two")]) {
      expect(() => h.verifyWorker(SESSION, [malformed as any])).toThrow(/explicit|not registered/);
    }
    // The other reading of the joined name must never stand in for the chosen pair.
    claimSession(SESSION, owner(registry([["gw/private", "one"], ["faux", "two"]], [["gw/private", "one"]])));
    expect(() => h.verifyWorker(SESSION, [lookalikes[1]])).toThrow(/not registered/);
    expect(() => h.verifyWorker(SESSION, [pair("faux", "two")])).toThrow(/not available/);
  });

  it("refuses invalid Foreman pools and disabled or hidden workers", () => {
    claimSession(SESSION, owner(registry([["gw/private", "one"], ["gw", "private/one"], ["faux", "two"]])));
    const h = hook()!;
    expect(() => h.verifyWorker(SESSION, [])).toThrow(/at least one/);
    expect(() => h.verifyWorker(SESSION, ["inherit"])).toThrow(/provider\/model/);
    expect(() => h.verifyWorker(SESSION, ["gw/private/one"])).toThrow(/ambiguous/);
    expect(() => h.verifyWorker(SESSION, ["faux/two", " faux/two "])).toThrow(/duplicate/i);
    expect(() => h.verifyWorker(SESSION, ["other/two"])).toThrow(/not registered/);
    expect(() => h.verifyWorker(SESSION, ["faux/two"], "invalid")).toThrow(/thinking/);
    for (const config of [DISABLED, HIDDEN]) {
      registerAgents(new Map([["worker", { ...config, name: "worker" }]]));
      expect(() => h.verifyWorker(SESSION, ["faux/two"])).toThrow(/disabled|hidden/);
    }
    expect(h.get(SESSION)).toEqual({});
  });

  it("names the valid values for invalid input and refuses agents a binding could never reach", () => {
    claimSession(SESSION, owner(registry([["faux", "faux-a"]])));
    const h = hook()!;

    expect(() => h.set(SESSION, { model: "gpt-5" }, "recon")).toThrow(/provider\/model/);
    expect(() => h.set(SESSION, { thinking: "ultra" }, "recon")).toThrow(/off, minimal, low, medium, high, xhigh, max/);
    expect(() => h.set(SESSION, { model: "faux/faux-a" }, "nope")).toThrow(/unknown agent/i);
    expect(() => h.set(SESSION, { model: "faux/faux-a" }, "council-melchior")).toThrow(/pinned model/i);
    expect(() => h.set(SESSION, { model: "faux/faux-a" }, "hidden-helper")).toThrow(/model_visible/);
    expect(() => h.set(SESSION, { model: "faux/faux-a" }, "retired")).toThrow(/disabled/i);
    expect(() => h.set("", { model: "faux/faux-a" }, "recon")).toThrow(/sessionId/);
    expect(h.get(SESSION)).toEqual({});
  });

  it("refuses an unavailable pair, and a pair only another session's registry can run", () => {
    claimSession(SESSION, owner(registry([["faux", "faux-a"], ["faux", "faux-locked"]], [["faux", "faux-a"]])));
    claimSession(OTHER, owner(registry([["other", "only-here"]])));
    const h = hook()!;

    expect(() => h.set(SESSION, { model: "faux/faux-locked" }, "recon")).toThrow(/is not available/);
    expect(() => h.set(SESSION, { model: "other/only-here" }, "recon"))
      .toThrow(/is not registered[\s\S]*Available models:\n {2}faux\/faux-a/);
    expect(h.get(SESSION)).toEqual({});
    expect(h.set(OTHER, { model: "other/only-here" }, "recon")).toEqual(["recon"]);
    expect(() => h.set("unclaimed", { model: "faux/faux-a" }, "recon")).toThrow(/no live session owns/);
  });

  it("drops every session of an owner whose provider throws, and keeps serving the rest", () => {
    const live = owner(registry([["faux", "faux-a"]]));
    const disposed: SessionOwner = {
      types: () => { throw new Error("extension context is disposed"); },
      modelRegistry: () => { throw new Error("extension context is disposed"); },
    };
    claimSession(SESSION, live);
    claimSession("disposed-1", disposed);
    claimSession("disposed-2", disposed);

    expect(() => hook()!.set("disposed-1", { model: "faux/faux-a" }, "recon")).toThrow(/no live session owns/);
    expect(sessionOwner("disposed-2")).toBeUndefined();
    expect(hook()!.set(SESSION, { model: "faux/faux-a" }, "recon")).toEqual(["recon"]);

    expect(releaseSession(SESSION, disposed)).toBe(false);
    expect(releaseSession(SESSION, live)).toBe(true);
    expect(hook()).toBeUndefined();
  });

  it("is shared by two module instances, and survives the first instance's release", async () => {
    // Pi loads extension modules with `moduleCache: false`, so a second SDK
    // session in the process gets its own instance of every module.
    const ownerA = owner(registry([["faux", "faux-a"]]));
    claimSession(SESSION, ownerA);

    vi.resetModules();
    const hookB = await import("../src/session-override-hook.js");
    const overridesB = await import("../src/model-overrides.js");
    const typesB = await import("../src/agent-types.js");
    typesB.registerAgents(new Map());
    const ownerB: SessionOwner = { types: () => typesB.getAgentRegistrySnapshot(), modelRegistry: () => registry([["faux", "faux-b"]]) };
    hookB.claimSession(OTHER, ownerB);
    const published = hook();

    expect(published!.set(SESSION, { model: "faux/faux-a", thinking: "low" }, "recon")).toEqual(["recon"]);
    expect(typesB.getAgentConfig("recon", SESSION)).toMatchObject({ model: "faux/faux-a", thinking: "low" });
    expect(overridesB.getSessionModelPair("recon", SESSION)).toEqual({ provider: "faux", modelId: "faux-a" });

    expect(releaseSession(SESSION, ownerA)).toBe(true);
    expect(hook()).toBe(published);
    expect(hook()!.set(OTHER, { model: "faux/faux-b" }, "recon")).toEqual(["recon"]);
    expect(hookB.releaseSession(OTHER, ownerB)).toBe(true);
    expect(hook()).toBeUndefined();
  });
});

describe("what a real child session runs on", () => {
  let faux: ReturnType<typeof registerFauxProvider>;

  beforeEach(() => {
    faux = registerFauxProvider({
      provider: "faux",
      models: ["faux-parent", "faux-a", "faux-saved"].map(id => ({ id, contextWindow: 200_000, reasoning: true })),
    });
  });

  afterEach(() => faux.unregister());

  /** The faux models as a registry that can run all of them. */
  function fauxRegistry() {
    const models = ["faux-parent", "faux-a", "faux-saved"].map(id => faux.getModel(id)!);
    return {
      find: (provider: string, id: string) => models.find(m => m.provider === provider && m.id === id),
      getAll: () => models,
      getAvailable: () => models,
    };
  }

  /** Run `type` for real and report the child session pi built, or why none was. */
  async function runChild(type: string, options: Partial<RunOptions>, modelRegistry: object = fauxRegistry()) {
    const parent = faux.getModel("faux-parent")!;
    const backend = fauxModelBackend(parent);
    const ctx: any = {
      cwd,
      model: parent,
      modelRegistry: { ...backend.modelRegistry, runtime: backend.modelRuntime, ...modelRegistry },
      thinkingLevel: "medium",
      getSystemPrompt: () => "PARENT",
      isProjectTrusted: () => true,
      sessionManager: { getSessionId: () => SESSION, getSessionFile: () => join(cwd, "parent.jsonl") },
    };
    let captured: any;
    let error: Error | undefined;
    try {
      await runAgent(ctx, type, "go", {
        pi: { exec: async () => ({ code: 1, stdout: "", stderr: "" }) } as any,
        ...options,
        onSessionCreated: session => { captured = session; },
      });
    } catch (err) {
      // The turn itself may fail; the session pi constructed is what is under test.
      error = err as Error;
    }
    return { captured, error };
  }

  it("keeps the persistent model when the session pins only a thinking level", async () => {
    setAgentModelOverride("recon", { mode: "model", model: "faux/faux-a" });
    claimSession(SESSION, owner(fauxRegistry()));
    expect(hook()!.set(SESSION, { thinking: "low" }, "recon")).toEqual(["recon"]);

    const { captured } = await runChild("recon", { rootSessionId: SESSION });

    expect(captured.model).toBe(faux.getModel("faux-a"));
    expect(captured.thinkingLevel).toBe("low");
  });

  it("verifies every split of a slashed provider, then runs the stored split or refuses once it moves", async () => {
    expect(verifySessionModel("gw/private/review", registry([["gw/private", "review"]])))
      .toEqual({ provider: "gw/private", modelId: "review" });
    expect(verifySessionModel("gw/private/review", registry([["gw", "private/review"]])))
      .toEqual({ provider: "gw", modelId: "private/review" });
    // A registered split that cannot run does not compete.
    expect(verifySessionModel("gw/private/review", registry([["gw", "private/review"], ["gw/private", "review"]], [["gw/private", "review"]])))
      .toEqual({ provider: "gw/private", modelId: "review" });
    expect(() => verifySessionModel("gw/private/review", registry([["gw", "private/review"], ["gw/private", "review"]]), "recon"))
      .toThrow(/ambiguous[\s\S]*provider "gw" with model "private\/review", and provider "gw\/private" with model "review"/);

    claimSession(SESSION, owner(registry([["gw/private", "review"]])));
    hook()!.set(SESSION, { model: "gw/private/review" }, "recon");
    expect(getSessionModelOverrides(SESSION).recon.model).toEqual({ provider: "gw/private", modelId: "review" });

    // Both readings runnable: re-reading the string would be ambiguous; the stored split is not.
    const both = await runChild("recon", { rootSessionId: SESSION }, registry([["gw/private", "review"], ["gw", "private/review"]]));
    expect(both.captured.model).toMatchObject({ provider: "gw/private", id: "review" });

    const moved = await runChild("recon", { rootSessionId: SESSION }, registry([["gw", "private/review"]]));
    expect(moved.captured).toBeUndefined();
    expect(moved.error?.message).toContain(`"gw/private/review" for agent "recon" is not registered`);
  });

  it("continues a conversation on its saved model and thinking level, which an unavailable binding neither moves nor blocks", async () => {
    writeSessionOverride(SESSION, "recon", { model: { provider: "other", modelId: "gone" }, thinking: "low" });
    const file = writeSavedSession(join(cwd, "child.jsonl"), cwd, join(cwd, "parent.jsonl"));

    const continued = await runChild("recon", { rootSessionId: SESSION, resumeSessionFile: file });
    expect(continued.captured.model).toBe(faux.getModel("faux-saved"));
    expect(continued.captured.thinkingLevel).toBe("high");

    const fresh = await runChild("recon", { rootSessionId: SESSION });
    expect(fresh.captured).toBeUndefined();
    expect(fresh.error?.message).toContain("other/gone");
  });

  it("uses the root pool for a fresh nested worker but keeps a nested continuation on its saved pair and thinking", async () => {
    claimSession(SESSION, owner(fauxRegistry()));
    const pool = hook()!.verifyWorker(SESSION, ["faux/faux-a", "faux/faux-parent"], "low");
    (globalThis as Record<symbol, unknown>)[MODES_KEY] = {
      modes: new Map([[SESSION, new Set(["foreman"])]]), foreman: new Map([[SESSION, pool]]),
    };
    const spawnAndWait = vi.fn(async (..._args: any[]) => ({ record: { status: "completed", result: "ok" } }));
    const [agent] = createNestedSubagentTools({
      manager: { spawnAndWait, getRecord: () => ({ rootSessionId: SESSION }) } as any,
      pi: {} as any, parentAgentId: "parent", depth: 1, maxSubagentDepth: 2, allowedSubagents: ["worker"], configCwd: cwd,
    });
    const child = { cwd, modelRegistry: fauxRegistry(), sessionManager: { getSessionId: () => OTHER } } as any;
    const params = { prompt: "go", description: "nested", subagent_type: "worker" };
    await agent.execute("default", params, undefined, undefined, child);
    await agent.execute("second", { ...params, worker_slot: 2 }, undefined, undefined, child);
    expect(spawnAndWait.mock.calls[0][4]).toMatchObject({ model: faux.getModel("faux-a"), thinkingLevel: "low", rootSessionId: SESSION });
    expect(spawnAndWait.mock.calls[1][4]).toMatchObject({ model: faux.getModel("faux-parent"), thinkingLevel: "low", rootSessionId: SESSION });
    const resume = await agent.execute("resume", { ...params, resume: "old", worker_slot: 1 }, undefined, undefined, child);
    expect(resume.content[0]).toMatchObject({ text: expect.stringContaining("worker_slot") });
    const file = writeSavedSession(join(cwd, "worker.jsonl"), cwd, join(cwd, "parent.jsonl"));
    const { captured } = await runChild("worker", { rootSessionId: SESSION, nested: true, resumeSessionFile: file, isolated: true });
    expect(captured.model).toBe(faux.getModel("faux-saved"));
    expect(captured.thinkingLevel).toBe("high");
  });

  it("loads a nested spawn's agents once, with the root session read off the parent record", async () => {
    claimSession(SESSION, owner(fauxRegistry()));
    hook()!.set(SESSION, { model: "faux/faux-a", thinking: "low" }, "recon");
    const spawned: any[] = [];
    const record = { id: "child-1", status: "completed", result: "ok" };
    const manager: any = {
      spawn: (_pi: unknown, _ctx: unknown, _type: string, _prompt: string, options: unknown) => {
        spawned.push(options);
        return "child-1";
      },
      spawnAndWait: async (_pi: unknown, _ctx: unknown, _type: string, _prompt: string, options: unknown, onSpawned?: (id: string) => void) => {
        spawned.push(options);
        onSpawned?.("child-1");
        return { id: "child-1", record };
      },
      awaitStartup: async () => {},
      getRecord: (id: string) => (id === "parent-1" ? { id, status: "running", rootSessionId: SESSION } : undefined),
      resume: async () => undefined,
    };
    const [agentTool] = createNestedSubagentTools({
      manager,
      pi: {} as any,
      parentAgentId: "parent-1",
      depth: 1,
      maxSubagentDepth: 3,
      allowedSubagents: ["recon"],
      configCwd: cwd,
    });
    vi.mocked(loadCustomAgents).mockClear();

    const raw = { prompt: "go", description: "nested", subagent_type: "recon", thinking: "high", worker_slot: "   " };
    expect(agentTool.prepareArguments!(raw)).not.toHaveProperty("worker_slot");
    await agentTool.execute(
      "tc-nested",
      raw,
      undefined,
      undefined,
      { cwd, model: faux.getModel("faux-parent"), modelRegistry: fauxRegistry() } as any,
    );

    expect(loadCustomAgents).toHaveBeenCalledTimes(1);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatchObject({ model: faux.getModel("faux-a"), thinkingLevel: "low", rootSessionId: SESSION });
  });
});
