/** Exercise the real launchers, manager and runner. The faux provider reports which model received the prompt. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rootManager } from "../test/helpers/manager-probe.js";
import { ctx, type Hermetic, hermeticDir, makePi } from "../test/helpers/boot-extension.js";
import { fauxModelBackend } from "../test/helpers/faux-model-backend.js";
import { registerFauxProvider } from "../test/helpers/pi-ai.js";
import { getSubagentHost } from "../src/host-registry.js";
import subagentsExtension from "../src/index.js";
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
  const pinned = "magpie/gpt-6.2-astra";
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
