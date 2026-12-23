/** Exercise the real launchers, manager and runner. The faux provider reports which model received the prompt. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, validateToolArguments } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rootManager } from "../test/helpers/manager-probe.js";
import { ctx, type Hermetic, hermeticDir, makePi, textOf } from "../test/helpers/boot-extension.js";
import { fauxModelBackend } from "../test/helpers/faux-model-backend.js";
import { registerFauxProvider } from "../test/helpers/pi-ai.js";
import { getSubagentHost } from "../src/host-registry.js";
import subagentsExtension from "../src/index.js";
import { getActiveModelOverride, setAgentModelOverride } from "../src/model-overrides.js";
import type { SubagentSessionOverridesHook } from "../src/session-override-hook.js";

vi.setConfig({ testTimeout: 30_000 });

const parent = "openai/gpt-5";
const configured = "anthropic/claude-haiku-4-5";
const alternate = `openrouter/${configured}`;
let env: Hermetic;
let faux: ReturnType<typeof registerFauxProvider>;
const shutdown: Array<() => Promise<void>> = [];

function allow(model: string) {
  writeFileSync(join(env.dir, ".pi", "settings.json"), JSON.stringify({ enabledModels: [model] }));
}

beforeEach(() => {
  env = hermeticDir({
    settings: { agentMentions: "direct", scopeModels: true, schedulingEnabled: false, outputTranscript: false },
    agentFiles: { review: `---\ndescription: Review\nmodel: ${configured}\nisolated: true\n---\nReview.` },
  });
  allow(parent);
  faux = registerFauxProvider();
  faux.setResponses([(_context, _options, _state, model) => fauxAssistantMessage(`${model.provider}/${model.id}`)]);
});

afterEach(async () => {
  for (const stop of shutdown.splice(0).reverse()) await stop();
  faux.unregister();
  env.restore();
});

async function boot(available: string[], sessionId = "owner", cwd = env.dir) {
  const models = available.map(key => {
    const slash = key.indexOf("/");
    return { ...faux.getModel(), provider: key.slice(0, slash), id: key.slice(slash + 1), name: key };
  });
  const backend = fauxModelBackend(models[0]);
  const context = ctx({
    cwd, model: models[0], isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => sessionId, getBranch: () => [] },
    modelRegistry: {
      ...backend.modelRegistry, runtime: backend.modelRuntime,
      getAvailable: () => models, getAll: () => models,
      find: (provider: string, id: string) => models.find(m => m.provider === provider && m.id === id),
    },
  });
  const b = makePi();
  subagentsExtension(b.pi);
  shutdown.push(() => b.lifecycle.get("session_shutdown")({}, context));
  await b.lifecycle.get("session_start")({}, context);
  const warnings = () => context.ui.notify.mock.calls.filter(([, level]: string[]) => level === "warning");
  return { ...b, context, warnings };
}

async function launch(path: "direct" | "rpc" | "tool", available: string[], type = "review") {
  const b = await boot(available);
  if (path === "direct") {
    expect(await b.lifecycle.get("input")({ text: `@${type} go`, source: "interactive" }, b.context))
      .toEqual({ action: "handled" });
  } else if (path === "rpc") {
    await b.eventHandlers.get("subagents:rpc:spawn")({ requestId: "test", type, prompt: "go" });
    expect(b.emitted).toContainEqual({
      event: "subagents:rpc:spawn:reply:test",
      payload: { success: true, data: { id: expect.any(String) } },
    });
  } else {
    await b.tools.get("Agent").execute(
      "tc", { subagent_type: type, description: "review", prompt: "go" }, undefined, undefined, b.context,
    );
  }
  await rootManager()!.waitForAll();
  const [record] = rootManager()!.listAgents();
  expect(record.status, record.error).toBe("completed");
  return { model: record.result, warnings: b.warnings() };
}

function warnedOnce(model: string) {
  return [[expect.stringContaining(`out-of-scope model "${model}"`), "warning"]];
}

describe.each(["direct", "rpc"] as const)("fresh %s spawn without a model override", path => {
  it("inherits the in-scope parent when only a different provider offers the configured model", async () => {
    expect(await launch(path, [parent, alternate])).toEqual({ model: parent, warnings: [] });
  });

  it("runs the exact configured model and warns once if out of scope", async () => {
    expect(await launch(path, [parent, configured, alternate])).toEqual({
      model: configured, warnings: warnedOnce(configured),
    });
  });
});

it("names the effective parent when the missing configured model falls back out of scope", async () => {
  allow(alternate);
  expect(await launch("rpc", [parent, alternate])).toEqual({ model: parent, warnings: warnedOnce(parent) });
});

it("keeps the Agent tool's lenient match and warns only once for the effective provider", async () => {
  expect(await launch("tool", [parent, alternate])).toEqual({ model: alternate, warnings: warnedOnce(alternate) });
});

it("warns once for a council pin selected by a model-less RPC", async () => {
  const pinned = "magpie/gpt-6.3-astra";
  expect(await launch("rpc", [parent, pinned], "council-melchior")).toEqual({
    model: pinned, warnings: warnedOnce(pinned),
  });
});

it.each(["config", "session"])("the shared host resolves %s from the caller and applies the owner's scope", async source => {
  const owner = await boot([parent]);
  const host = getSubagentHost()!;
  const callerDir = join(env.dir, "caller");
  mkdirSync(callerDir);
  const caller = await boot(["caller/default", alternate, configured], "caller", callerDir);
  expect(getSubagentHost()).toBe(host);
  const selected = source === "session" ? alternate : configured;
  if (source === "session") {
    const key = Symbol.for("pi-extensions.subagent-model-overrides");
    const hook = (globalThis as Record<symbol, unknown>)[key] as SubagentSessionOverridesHook;
    hook.set("caller", { model: selected }, "review");
  }
  const result = await host.spawnAndWait(caller.pi, caller.context, {
    type: "review", description: "review", prompt: "go", isolated: true, cwd: callerDir,
  });
  expect(result).toMatchObject({ status: "completed", output: selected });
  expect(owner.warnings()).toEqual(warnedOnce(selected));
  expect(caller.warnings()).toEqual([]);
});

describe("Foreman worker selection", () => {
  const shared = globalThis as Record<symbol, unknown>;
  const key = Symbol.for("pi-extensions.session-modes");
  const first = "faux/first";
  const second = "faux/second";

  beforeEach(() => {
    writeFileSync(join(env.dir, ".pi", "agents", "worker.md"),
      `---\ndescription: Worker\nmodel: ${configured}\nthinking: medium\nisolated: true\n---\nWork.`);
    faux.getModel().reasoning = true;
    // One response per spawn, independent of which concurrent call reaches the provider first.
    const echo: Parameters<typeof faux.setResponses>[0][number] = (_ctx, _opts, _state, model) =>
      fauxAssistantMessage(`${model.provider}/${model.id}`);
    faux.setResponses([echo, echo, echo, echo, echo]);
  });

  afterEach(() => { delete shared[key]; });

  async function setup() {
    const b = await boot([parent, configured, alternate, first, second]);
    const hook = shared[Symbol.for("pi-extensions.subagent-model-overrides")] as SubagentSessionOverridesHook;
    const agent = b.tools.get("Agent");
    const help = JSON.stringify([agent.description, agent.parameters]);
    const modes = new Map([["owner", new Set(["foreman"])]]);
    const foreman = new Map([["owner", hook.verifyWorker("owner", [first, second], "high")]]);
    shared[key] = { modes, foreman };
    let callId = 0;
    const call = (params: Record<string, unknown> = {}, context = b.context) => agent.execute(
      `tc-${++callId}`, { prompt: "go", description: "work", subagent_type: "worker", ...params },
      undefined, undefined, context,
    );
    return { ...b, agent, help, hook, modes, foreman, call };
  }

  it("keeps each parallel call's model and thinking while the mode changes, leaving ordinary overrides intact", async () => {
    const { agent, help, hook, modes, foreman, call } = await setup();
    setAgentModelOverride("worker", { mode: "model", model: alternate });
    hook.set("owner", { model: parent, thinking: "low" }, "worker");
    expect(agent.parameters.properties.worker_slot).toMatchObject({ type: "integer", minimum: 1 });
    expect(agent.parameters.properties).not.toHaveProperty("model");
    expect(JSON.stringify([agent.description, agent.parameters])).toBe(help);
    const calls = [call(), call({ worker_slot: 2, thinking: "off", run_in_background: false })];
    modes.clear(); // Leave the stale pool behind while the workers are starting.
    const [one, two] = await Promise.all(calls);
    expect(one.details.status).toBe("background");
    expect(two.details.status).toBe("completed");
    await rootManager()!.waitForAll();
    expect(rootManager()!.getRecord(one.details.agentId)).toMatchObject({ result: first, thinking: "high" });
    expect(rootManager()!.getRecord(two.details.agentId)).toMatchObject({ result: second, thinking: "high" });
    expect(hook.get("owner")).toEqual({ worker: { model: parent, thinking: "low" } });
    expect(getActiveModelOverride("worker")?.value).toEqual({ mode: "model", model: alternate });
    const ordinary = await call({ worker_slot: 0 });
    expect(ordinary.details).toMatchObject({ status: "completed", thinking: "low" });
    expect(textOf(ordinary)).toContain(parent);
    hook.clear("owner", "worker");
    expect(textOf(await call())).toContain(alternate);
    foreman.set("owner", hook.verifyWorker("owner", [second]));
    modes.set("owner", new Set(["foreman"]));
    const unpinned = await call({ run_in_background: false });
    expect(textOf(unpinned)).toContain(second);
    expect(unpinned.details.thinking).toBe("medium");
  });

  it("accepts first-slot fillers and uses the first approved worker for a direct mention", async () => {
    const { agent, lifecycle, context, call } = await setup();
    expect(await lifecycle.get("input")({ text: "@worker go", source: "interactive" }, context))
      .toEqual({ action: "handled" });
    for (const worker_slot of [0, "", "  "]) {
      const raw = { subagent_type: "worker", prompt: "go", description: "work", worker_slot };
      const prepared = agent.prepareArguments(raw);
      expect(prepared).not.toHaveProperty("worker_slot");
      expect(raw.worker_slot).toBe(worker_slot);
      await call(validateToolArguments(agent, { type: "toolCall", id: "tc", name: "Agent", arguments: prepared }));
    }
    await rootManager()!.waitForAll();
    const records = rootManager()!.listAgents();
    expect(records).toHaveLength(4);
    for (const record of records) expect(record).toMatchObject({ status: "completed", result: first, thinking: "high" });
  });

  it("drops only worker_slot fillers on ordinary calls and preserves model guards", async () => {
    const { agent, modes, call } = await setup();
    modes.clear();
    for (const worker_slot of [0, "", " \t"]) {
      const raw = { prompt: "go", description: "work", subagent_type: "recon", worker_slot };
      const prepared = agent.prepareArguments(raw);
      expect(validateToolArguments(agent, { type: "toolCall", id: "tc", name: "Agent", arguments: prepared }))
        .toEqual({ prompt: "go", description: "work", subagent_type: "recon" });
      expect(textOf(await call({ subagent_type: "review", worker_slot }))).toContain(configured);
    }
    expect((await call(agent.prepareArguments({ model: first, worker_slot: 0 }))).isError).toBe(true);
  });

  it("rejects invalid choices, resumes, schedules, other roles, and other roots before dispatch", async () => {
    const { context, call } = await setup();
    for (const params of [
      ...[-1, 1.5, 3, false, true, "0", "2nd", second].map(worker_slot => ({ worker_slot })),
      { worker_slot: 1, resume: "missing" }, { worker_slot: 1, schedule: "1h" },
      { worker_slot: 2, subagent_type: "review" }, { worker_slot: 1, subagent_type: "typo" },
    ]) {
      const reply = await call(params);
      expect(reply.isError).toBe(true);
      expect(textOf(reply)).toContain("worker_slot");
    }
    expect((await call({ model: first, worker_slot: 1 })).isError).toBe(true);
    const other = { ...context, sessionManager: { getSessionId: () => "other" } };
    expect((await call({ worker_slot: 1 }, other)).isError).toBe(true);
    expect(rootManager()!.listAgents()).toHaveLength(0);
    expect(faux.state.callCount).toBe(0);
  });

  it("never reinterprets a verified split, inherits, or uses another slot when a worker is unavailable", async () => {
    const { foreman, context, call, lifecycle } = await setup();
    // The same joined name is runnable as openrouter + anthropic/..., a different pair.
    foreman.get("owner")!.workers[1] = { provider: "openrouter/anthropic", modelId: "claude-haiku-4-5" };
    const moved = await call({ worker_slot: 2 });
    expect(moved.isError).toBe(true);
    expect(textOf(moved)).toContain('bound as provider "openrouter/anthropic"');
    context.modelRegistry.getAvailable = () => [context.model];
    const unavailable = await call();
    expect(unavailable.isError).toBe(true);
    expect(textOf(unavailable)).toContain("not available");
    foreman.clear();
    const missing = await call();
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toContain("/foreman");
    await lifecycle.get("input")({ text: "@worker go", source: "interactive" }, context);
    expect(context.ui.notify).toHaveBeenCalledWith(expect.stringContaining("/foreman"), "error");
    expect(rootManager()!.listAgents()).toHaveLength(0);
    expect(faux.state.callCount).toBe(0);
  });

  it("leaves trusted explicit host models and other roles alone, even with a missing pool", async () => {
    const { pi, context, foreman, call } = await setup();
    foreman.clear();
    const trusted = await getSubagentHost()!.spawnAndWait(pi, context, {
      type: "worker", prompt: "go", description: "work", resolvedModel: context.model, isolated: true, cwd: env.dir,
    });
    expect(trusted).toMatchObject({ status: "completed", output: parent });
    const review = await call({ subagent_type: "review" });
    expect(review.details.status).toBe("background");
    await rootManager()!.waitForAll();
    expect(rootManager()!.getRecord(review.details.agentId)?.result).toBe(configured);
  });
});
