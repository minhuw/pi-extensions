/** The real session hook, activation, manager and Git worktrees. Use a faux
 * Pi session for the capture boundary and controlled turns for lifecycle races. */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { AgentSession, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { nextManager } from "../test/helpers/manager-probe.js";
import { ctx, flush, type Hermetic, hermeticDir, makePi, textOf } from "../test/helpers/boot-extension.js";
import { fauxModelBackend } from "../test/helpers/faux-model-backend.js";
import { registerFauxProvider } from "../test/helpers/pi-ai.js";
import { runAgent, type RunOptions } from "../src/agent-runner.js";
import { CHILD_SESSION_HOOKS_KEY, SESSION_LINK_CUSTOM_TYPE } from "../src/child-session-hooks.js";
import { getSubagentHost } from "../src/host-registry.js";
import subagentsExtension from "../src/index.js";
import { type ArenaWorkerRequest, claimSession, releaseSession, sessionOwner, type SubagentSessionOverridesHook } from "../src/session-override-hook.js";
import { setWorktreeIsolationEnabled } from "../src/worktree.js";

vi.mock("../src/agent-runner.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/agent-runner.js")>();
  return { ...actual, runAgent: vi.fn(actual.runAgent) };
});
vi.setConfig({ testTimeout: 30_000 });

const shared = globalThis as Record<symbol, unknown>;
const MODES = Symbol.for("pi-extensions.session-modes");
const HOOK = Symbol.for("pi-extensions.subagent-model-overrides");
const ROOT = "arena-root";
const workerFile = (extra = "") => `---\ndescription: Worker\nthinking: medium\n${extra}\n---\nWork.`;
const shutdowns: Array<() => Promise<void>> = [];
const copies = new Set<string>();
let env: Hermetic;
let faux: ReturnType<typeof registerFauxProvider>;
let baseSha: string;
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();

function initRepo() {
  git(env.dir, "init");
  git(env.dir, "config", "user.name", "Test");
  git(env.dir, "config", "user.email", "test@example.invalid");
  writeFileSync(join(env.dir, "item.txt"), "original");
  git(env.dir, "add", "item.txt");
  git(env.dir, "commit", "-m", "initial");
  baseSha = git(env.dir, "rev-parse", "HEAD");
}

beforeEach(() => {
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"]) vi.stubEnv(key, undefined);
  env = hermeticDir({
    settings: { schedulingEnabled: false, reportUsage: true, scopeModels: true, worktreeIsolation: true },
    agentFiles: { worker: workerFile() },
  });
  baseSha = "0".repeat(40);
  faux = registerFauxProvider({ provider: "faux", models: ["first", "second"].map(id => ({ id, reasoning: true })) });
  vi.mocked(runAgent).mockReset();
});

afterEach(async () => {
  for (const shutdown of shutdowns.splice(0).reverse()) await shutdown();
  for (const copy of copies) if (existsSync(copy)) rmSync(copy, { recursive: true, force: true });
  copies.clear();
  delete shared[CHILD_SESSION_HOOKS_KEY];
  delete shared[MODES];
  faux.unregister();
  setWorktreeIsolationEnabled(true);
  env.restore();
  vi.unstubAllEnvs();
});

function request(overrides: Partial<ArenaWorkerRequest> = {}): ArenaWorkerRequest {
  return { slot: 2, prompt: "Do the work", baseSha, matchId: "private-match", parentToolCallId: "tc", signal: new AbortController().signal, ...overrides };
}

async function boot(id = ROOT, fail?: (args: string[]) => boolean) {
  const getManager = nextManager();
  const exec = vi.fn(async (command: string, args: string[], { cwd }: { cwd: string }) => {
    const commandArgs = args[0] === "--no-replace-objects" ? args.slice(1) : args;
    if (commandArgs[0] === "worktree" && commandArgs[1] === "add") copies.add(commandArgs[3]);
    if (fail?.(commandArgs)) return { code: 1, stdout: "", stderr: "simulated git failure", killed: false };
    const { stdout, stderr, status } = spawnSync(command, args, { cwd, encoding: "utf8" });
    return { stdout, stderr, code: status ?? 1, killed: false };
  });
  const b = makePi({}, { exec });
  const backend = fauxModelBackend(faux.getModel());
  const context = ctx({
    cwd: env.dir, model: faux.getModel(),
    sessionManager: { getSessionId: () => id, getSessionFile: () => join(env.dir, "parent.jsonl"), getBranch: () => [] },
    modelRegistry: {
      ...backend.modelRegistry, runtime: backend.modelRuntime,
      find: (provider: string, model: string) => faux.models.find(m => m.provider === provider && m.id === model),
      getAll: () => faux.models, getAvailable: () => faux.models,
    },
  });
  subagentsExtension(b.pi);
  await b.lifecycle.get("session_start")({}, context);
  let open = true;
  const shutdown = async () => {
    if (open) await b.lifecycle.get("session_shutdown")({}, context);
    open = false;
  };
  shutdowns.push(shutdown);
  const hook = shared[HOOK] as SubagentSessionOverridesHook;
  const pool = { ...hook.verifyWorker(id, ["faux/first", "faux/second"], "high"), arena: true };
  const modes = new Map([[id, new Set(["foreman"])]]);
  shared[MODES] = { modes, foreman: new Map([[id, pool]]) };
  b.emitted.length = 0;
  b.pi.appendEntry.mockClear();
  exec.mockClear();
  return { ...b, context, hook, pool, modes, exec, shutdown, manager: getManager()!, run: (req = request()) => hook.runArenaWorker(id, req) };
}

function scriptRun(work: (options: RunOptions) => void | Promise<void> = () => {}) {
  vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
    const session = { sessionId: `child-${options.model!.id}`, dispose: vi.fn() } as unknown as AgentSession;
    options.onSessionCreated?.(session);
    options.onAssistantUsage?.({ input: 9, output: 4, cacheWrite: 3, cacheRead: 100 });
    await work(options);
    return { session, responseText: "report", aborted: false, steered: false };
  });
}

it("uses the owning activation for the real worker and writes only the private Pika link", async () => {
  initRepo();
  const unrelated = await boot("first-host");
  const b = await boot();
  b.hook.set(ROOT, { model: "faux/first", thinking: "low" }, "worker");
  writeFileSync(join(env.dir, ".pi", "settings.json"), JSON.stringify({ enabledModels: ["faux/first"] }));
  const links: unknown[] = [];
  shared[CHILD_SESSION_HOOKS_KEY] = new Set([{
    name: "capture", extensionFactory(pi: ExtensionAPI) {
      pi.on("session_start", (_event, child) => {
        for (const entry of child.sessionManager.getEntries()) {
          if (entry.type === "custom" && entry.customType === SESSION_LINK_CUSTOM_TYPE) links.push(entry.data);
        }
      });
    },
  }]);
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("write", { path: "item.txt", content: "changed" }), { stopReason: "toolUse" }),
    (_context, _options, _state, model) => fauxAssistantMessage(`report from ${model.id}`),
  ]);
  const result = await b.run();
  expect(result).toMatchObject({ status: "completed", output: "report from second", sessionId: expect.any(String) });
  expect(vi.mocked(runAgent).mock.calls[0]).toEqual([b.context, "worker", "Do the work", expect.objectContaining({
    isolated: true, inheritContext: false, thinkingLevel: "high", foremanThinking: "high", rootSessionId: ROOT,
    linkData: { foremanArena: true }, parentToolCallId: "tc", worktreeBase: env.dir,
  })]);
  expect(links).toEqual([{
    kind: "subagent", parentSessionId: ROOT, parentSessionFile: join(env.dir, "parent.jsonl"), parentToolCallId: "tc",
    foremanArena: true, agentType: "foreman-arena",
  }]);
  expect(unrelated.exec).not.toHaveBeenCalled();
  expect(b.context.ui.notify).toHaveBeenCalledWith(expect.stringContaining("out-of-scope"), "warning");
  expect(b.exec.mock.calls.find(([, args]) => args.includes("--detach"))?.[1].at(-1)).toBe(baseSha);
  expect(git(env.dir, "rev-parse", `refs/heads/${result.branch}`)).toBe(result.commit);
  expect(git(env.dir, "rev-parse", `${result.commit}^`)).toBe(baseSha);
  expect(git(env.dir, "show", `${result.commit}:item.txt`)).toBe("changed");
  expect(readFileSync(join(env.dir, "item.txt"), "utf8")).toBe("original");
  expect(b.manager.listAgents()).toEqual([]);
  expect(b.emitted).toEqual([]);
  expect(b.pi.appendEntry).not.toHaveBeenCalled();
  expect(b.pi.sendMessage).not.toHaveBeenCalled();
});

it("forwards only coarse activity and accumulated display tokens to the trusted TUI callback", async () => {
  initRepo();
  const b = await boot();
  Object.assign(b.context, { mode: "tui", hasUI: true });
  const onProgress = vi.fn();
  scriptRun(async options => {
    await flush();
    for (const toolName of ["read", "edit", "private-command"]) {
      options.onToolActivity?.({ type: "start", toolName });
      options.onToolActivity?.({ type: "end", toolName });
    }
    options.onAssistantUsage?.({ input: 10, output: 4, cacheWrite: 5, cacheRead: 900 });
  });
  const result = await b.run(request({ onProgress }));
  const events = onProgress.mock.calls.map(([event]) => event);
  expect(events[0]).toEqual({ activity: "queued", tokens: 0 });
  for (const activity of ["reading", "editing", "running"]) expect(events).toContainEqual({ activity, tokens: 16 });
  expect(events.at(-1)).toEqual({ activity: "working", tokens: 35 });
  expect(result.tokens).toBe(35);
  expect(JSON.stringify(events)).not.toMatch(/private|child|faux|first|second/);
  expect(b.emitted).toEqual([]);
  expect(b.pi.appendEntry).not.toHaveBeenCalled();
  expect(b.pi.sendMessage).not.toHaveBeenCalled();
});

it("runs two slots concurrently, keeps owned records private and reports no branch for equal trees", async () => {
  initRepo();
  const b = await boot();
  scriptRun(o => { if (o.model!.id === "second") git(o.cwd!, "commit", "--allow-empty", "-m", "empty"); });
  const runs = [b.run(request({ slot: 1 })), b.run()];
  const records = b.manager.listAgents();
  expect(records).toHaveLength(2);
  for (const record of records) {
    expect(record).toMatchObject({ owner: "foreman-arena", rootActionId: "private-match", notifyParent: false });
    expect(b.manager.resolveMention(record.id)).toBeUndefined();
    const reply = await b.tools.get("get_subagent_result").execute("get", { agent_id: record.id }, undefined, undefined, b.context);
    expect(textOf(reply)).toContain("Agent not found");
  }
  expect(await Promise.all(runs)).toEqual(["first", "second"].map(id => ({
    status: "completed", output: "report", sessionId: `child-${id}`, tokens: 16, durationMs: expect.any(Number),
  })));
  expect(copies.size).toBe(2);
  for (const path of copies) expect(existsSync(path)).toBe(false);
  expect(b.emitted).toEqual([]);
  expect(b.pi.appendEntry).not.toHaveBeenCalled();
});

it("refuses missing or stale owners, inactive pools, invalid slots, arbitrary models and unavailable pairs", async () => {
  const b = await boot();
  await expect(b.hook.runArenaWorker("unknown", request())).rejects.toThrow(/no live session/);
  const legacy = { types: () => new Map(), modelRegistry: () => b.context.modelRegistry };
  claimSession("legacy", legacy);
  try { await expect(b.hook.runArenaWorker("legacy", request())).rejects.toThrow(/unavailable/); }
  finally { releaseSession("legacy", legacy); }
  b.pool.arena = false;
  await expect(b.run()).rejects.toThrow(/not active/);
  b.pool.arena = true;
  b.modes.clear();
  await expect(b.run()).rejects.toThrow(/not active/);
  b.modes.set(ROOT, new Set(["foreman"]));
  for (const slot of [undefined, 0, -1, 1.5, 3]) await expect(b.run(request({ slot }))).rejects.toThrow(/worker_slot/);
  await expect(b.run({ ...request(), model: "faux/first" } as ArenaWorkerRequest)).rejects.toThrow(/approved slot/);
  await expect(b.run(request({ onProgress: false as never }))).rejects.toThrow(/approved slot/);
  b.context.modelRegistry.getAvailable = () => [faux.getModel()];
  await expect(b.run()).rejects.toThrow(/not available/);
  b.context.sessionManager.getSessionId = () => "different";
  await expect(b.run()).rejects.toThrow(/live session owner/);
  expect(b.exec).not.toHaveBeenCalled();
  expect(runAgent).not.toHaveBeenCalled();
});

it("refuses disabled, hidden and isolation-vetoing workers before Git or child writes", async () => {
  const b = await boot();
  setWorktreeIsolationEnabled(false);
  await expect(b.run()).rejects.toThrow(/worktree isolation/);
  setWorktreeIsolationEnabled(true);
  for (const line of ["isolated: false", "isolation: off", "enabled: false", "model_visible: false"]) {
    writeFileSync(join(env.dir, ".pi", "agents", "worker.md"), workerFile(line));
    await expect(b.run()).rejects.toThrow(/requires/);
  }
  await expect(getSubagentHost()!.spawnAndWait(b.pi, b.context, {
    type: "worker", isolated: true, cwd: env.dir, description: "x", prompt: "x", metadata: { owner: "foreman-arena" },
  })).rejects.toThrow(/session-owned/);
  expect(b.exec).not.toHaveBeenCalled();
  expect(runAgent).not.toHaveBeenCalled();
});

it("rejects short, symbolic and stale bases and failed copies without running in the caller's checkout", async () => {
  initRepo();
  const b = await boot(undefined, args => args[0] === "worktree" && args[1] === "add");
  for (const sha of ["HEAD", baseSha.slice(0, 12), "1".repeat(40)]) {
    await expect(b.run(request({ baseSha: sha }))).rejects.toThrow(/baseSha/);
  }
  expect(copies.size).toBe(0);
  await expect(b.run()).rejects.toThrow(/simulated git failure/);
  expect(runAgent).not.toHaveBeenCalled();
  expect(b.manager.listAgents()).toEqual([]);
});

it("returns a recovery path, no commit and no cleanup suffix when preservation fails", async () => {
  initRepo();
  const b = await boot(undefined, args => args[0] === "commit");
  scriptRun(o => writeFileSync(join(o.cwd!, "item.txt"), "recover me"));
  const result = await b.run();
  expect(result).toMatchObject({ status: "error", failure: "error", output: "report", recoveryPath: expect.any(String) });
  expect([result.branch, result.commit]).toEqual([undefined, undefined]);
  expect(readFileSync(join(result.recoveryPath!, "item.txt"), "utf8")).toBe("recover me");
  expect(b.pi.sendMessage).not.toHaveBeenCalled();
});

it.each(["caller", "shutdown", "replacement"])("cancels running and queued workers on %s without a parent entry", async cause => {
  initRepo();
  const b = await boot();
  const old = sessionOwner(ROOT)!;
  b.manager.setMaxConcurrentForeground(1);
  const controller = new AbortController();
  scriptRun(o => new Promise<void>(resolve => { o.signal!.addEventListener("abort", () => resolve(), { once: true }); }));
  const runs = [1, 2].map(slot => b.run(request({ slot, signal: controller.signal })));
  await flush();
  expect(runAgent).toHaveBeenCalledTimes(1);
  if (cause === "caller") controller.abort();
  if (cause === "shutdown") await b.shutdown();
  if (cause === "replacement") {
    await boot();
    await expect(old.runArenaWorker!(ROOT, request())).rejects.toThrow(/live session owner/);
  }
  for (const result of await Promise.all(runs)) expect(result).toMatchObject({ status: "stopped", failure: "cancelled" });
  expect(runAgent).toHaveBeenCalledTimes(1);
  expect(b.pi.appendEntry).not.toHaveBeenCalled();
  expect(b.pi.sendMessage).not.toHaveBeenCalled();
  if (cause === "shutdown") await expect(b.run()).rejects.toThrow(/no live session/);
});
