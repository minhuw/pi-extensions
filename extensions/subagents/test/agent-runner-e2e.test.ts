/**
 * agent-runner-e2e.test.ts — End-to-end test against the REAL pi-mono runtime.
 *
 * Every other agent-runner test mocks `@earendil-works/pi-coding-agent`: it
 * asserts that `runAgent` hands the right `tools:` allowlist to a *simulated*
 * `createAgentSession`. That proves our allowlist math, but not the assumption
 * the math rests on — that real pi-mono actually gates a session to that
 * allowlist, admitting extension-registered tools (the #47 fix) and dropping
 * the rest.
 *
 * This test closes that loop with NO pi-mono mock:
 *   - a real extension fixture (`fixtures/e2e-probe-ext.mjs`) registers a tool,
 *   - the real `DefaultResourceLoader` loads it via `additionalExtensionPaths`,
 *   - the real `createAgentSession` builds the session,
 *   - we read the real `session.getActiveToolNames()` at `onSessionCreated`
 *     (fires after construction, before any prompt) and assert what the LLM
 *     would actually be allowed to call.
 *
 * No network/LLM: a faux Model object satisfies `createAgentSession`'s `model`
 * param, and we never depend on a turn completing — the assertion is on the
 * gated tool set, which is fixed at construction. (Driving a live faux model
 * through `session.prompt()` is intentionally avoided: under Vite the faux
 * provider registers in a different `pi-ai` module instance than the one
 * pi-coding-agent streams through, which is brittle and orthogonal to gating.)
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, getAgentDir, ProjectTrustStore, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { extensionCanonicalName, resolveChildSessionRoot, resumeAgent as resumeSubagent, runAgent } from "../src/agent-runner.js";
import { registerAgents } from "../src/agent-types.js";
import { loadCustomAgents } from "../src/custom-agents.js";
import { resetPackageState, setPackageAgentsGate } from "../src/package-resources.js";
import type { AgentConfig } from "../src/types.js";
import { makePi } from "./helpers/boot-extension.js";
import { fauxModelBackend } from "./helpers/faux-model-backend.js";
import { registerFauxProvider } from "./helpers/pi-ai.js";

// These tests spin up the REAL pi-mono runtime (loader + dynamic extension
// import + session construction), so a cold first run under full-suite CPU
// contention can exceed vitest's 5s default. Give the file generous headroom —
// a genuine hang still fails, just later.
vi.setConfig({ testTimeout: 30_000 });

const FIXTURE = resolve(fileURLToPath(new URL("./fixtures/e2e-probe-ext.mjs", import.meta.url)));
const EXPOSURE_FIXTURE = resolve(fileURLToPath(new URL("./fixtures/e2e-exposure-ext.mjs", import.meta.url)));
const LAZY_MCP_FIXTURE = resolve(fileURLToPath(new URL("./fixtures/e2e-lazy-mcp-ext.mjs", import.meta.url)));
/** The fixture registers exactly this tool. */
const EXT_TOOL = "e2e_probe";
const BUILTINS = ["read", "bash", "edit", "write", "grep", "find", "ls"];

describe("agent-runner end-to-end (real pi-mono session + real extension)", () => {
  let cwd: string;
  let faux: ReturnType<typeof registerFauxProvider>;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "subagents-e2e-"));
    // Only used as a valid Model object for createAgentSession; we never rely
    // on it actually streaming (we assert on the pre-prompt gated tool set).
    faux = registerFauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 200_000 }] });
  });
  afterEach(() => {
    faux.unregister();
    rmSync(cwd, { recursive: true, force: true });
  });

  /**
   * Register `cfg` as agent type "e2e", run it through the REAL runAgent, and
   * return the real session's active tool names captured at construction time.
   */
  /** Every tool the last session registered, active or not — set by `activeToolsFor`. */
  let registered: string[] = [];
  /** The last session `activeToolsFor` built — set alongside `registered`. */
  let lastSession: any;
  /** What the last `activeToolsFor` run answered; undefined when its turn failed. */
  let lastText: string | undefined;

  async function activeToolsFor(
    cfg: Partial<AgentConfig>,
    projectTrusted = true,
    runOpts: { cwd?: string; configCwd?: string } = {},
    ctxOverrides: Record<string, unknown> = {},
  ): Promise<string[]> {
    registerAgents(
      new Map([
        [
          "e2e",
          {
            name: "e2e",
            description: "e2e",
            source: "global",
            builtinToolNames: BUILTINS,
            skills: false,
            systemPrompt: "You are e2e.",
            promptMode: "replace",
            inheritContext: false,
            runInBackground: false,
            isolated: false,
            ...cfg,
          } as AgentConfig,
        ],
      ]),
    );
    const model = faux.getModel();
    const modelRegistry: any = {
      find: () => model,
      getAll: () => [model],
      getAvailable: () => [model],
      hasConfiguredAuth: () => true,
      isUsingOAuth: () => false,
      getApiKeyAndHeaders: async () => ({ apiKey: "faux", headers: {} }),
      registerProvider: () => {},
      unregisterProvider: () => {},
    };
    const ctx: any = { cwd, getSystemPrompt: () => "PARENT", isProjectTrusted: () => projectTrusted, model, modelRegistry, ...ctxOverrides };

    let active: string[] = [];
    lastText = undefined;
    try {
      const result = await runAgent(ctx, "e2e", "go", {
        ...runOpts,
        pi: makePi({}, { exec: async () => ({ code: 1, stdout: "", stderr: "" }) }).pi,
        model,
        onSessionCreated: (s) => {
          active = s.getActiveToolNames();
          registered = s.getAllTools().map((t) => t.name);
          lastSession = s;
        },
      });
      lastText = result.responseText;
    } catch {
      // A no-op/erroring prompt turn is fine — the gated tool set is fixed at
      // construction, which `onSessionCreated` already captured.
    }
    return active;
  }

  it("reports a resume error after real compaction moves the new messages below the old boundary", async () => {
    const model = faux.getModel();
    const backend = fauxModelBackend(model);
    const fatal = "invalid request: provider rejected the resumed prompt";
    const respond = (context: { messages: Array<{ role: string; content: unknown }> }) => {
      const last = context.messages[context.messages.length - 1];
      const text = typeof last?.content === "string"
        ? last.content
        : JSON.stringify(last?.content ?? "");
      if (text.includes("conversation to summarize") || text.includes("PREFIX of a turn")) {
        return fauxAssistantMessage([fauxText("summary of the earlier conversation")]);
      }
      if (text.includes("final resumed question")) {
        return fauxAssistantMessage([fauxText("resumed partial")], { stopReason: "error", errorMessage: fatal });
      }
      const question = text.match(/earlier question (\d+)/);
      if (last?.role === "user" && question) {
        return fauxAssistantMessage([fauxText(`answer-${question[1]} ${"filler ".repeat(200)}`)]);
      }
      throw new Error(`unexpected faux request: ${text.slice(0, 120)}`);
    };
    faux.setResponses(Array.from({ length: 24 }, () => respond));

    const agentDir = getAgentDir();
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir,
      systemPromptOverride: () => "You are a test agent.",
      appendSystemPromptOverride: () => [],
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    });
    await loader.reload();
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      model,
      modelRegistry: backend.modelRegistry as never,
      modelRuntime: backend.modelRuntime as never,
      resourceLoader: loader,
      sessionManager: SessionManager.inMemory(cwd),
      settingsManager: SettingsManager.inMemory({
        compaction: { enabled: false, keepRecentTokens: 100 },
        retry: { enabled: false },
      }),
    } as Parameters<typeof createAgentSession>[0]);

    try {
      for (let i = 0; i < 6; i++) await session.prompt(`earlier question ${i}`);

      const originalPrompt = session.prompt.bind(session);
      let compacted = false;
      session.prompt = (async (...args: Parameters<typeof session.prompt>) => {
        if (!compacted) {
          compacted = true;
          const before = session.messages.length;
          expect(await session.compact()).toBeDefined();
          expect(session.messages.length).toBeLessThan(before);
        }
        return originalPrompt(...args);
      }) as typeof session.prompt;

      const result = await resumeSubagent(session, "final resumed question", { type: "recon" });

      expect(compacted).toBe(true);
      expect(result.failure).toBe(fatal);
      expect(result.text).toBe("resumed partial");
    } finally {
      session.dispose();
    }
  });

  it("default extension discovery exposes FFF tools and honors explicit opt-outs", async () => {
    mkdirSync(join(cwd, ".pi", "extensions"), { recursive: true });
    writeFileSync(
      join(cwd, ".pi", "extensions", "pi-fff.js"),
      `export default (pi) => { for (const name of ["fffind", "ffgrep"]) pi.registerTool({ name, label: name, description: name, parameters: { type: "object", properties: {} }, async execute() { return { content: [] }; } }); };`,
    );

    const inherited = await activeToolsFor({ extensions: true }, true);
    expect(inherited).toContain("fffind");
    expect(inherited).toContain("ffgrep");

    const excluded = await activeToolsFor({ extensions: true, excludeExtensions: ["pi-fff"] }, true);
    expect(excluded).not.toContain("fffind");
    expect(excluded).not.toContain("ffgrep");

    const isolated = await activeToolsFor({ extensions: true, isolated: true }, true);
    expect(isolated).not.toContain("fffind");
    expect(isolated).not.toContain("ffgrep");
  });

  it("real pi-mono admits an extension-registered tool when it's in the allowlist (#47)", async () => {
    const active = await activeToolsFor({ extensions: [FIXTURE] });
    // The extension actually loaded and its tool reached the live session.
    expect(active).toContain(EXT_TOOL);
    for (const b of BUILTINS) expect(active).toContain(b);
  });

  it("an extension tool is absent when extensions are disabled (not loaded)", async () => {
    const active = await activeToolsFor({ extensions: false });
    expect(active).not.toContain(EXT_TOOL);
    for (const b of BUILTINS) expect(active).toContain(b);
  });

  it("disallowedTools removes a real extension tool from the live session", async () => {
    const active = await activeToolsFor({ extensions: [FIXTURE], disallowedTools: [EXT_TOOL] });
    expect(active).not.toContain(EXT_TOOL); // loaded, then denied at construction
    expect(active).toContain("read");
  });

  it("the ext: allowlist flip mutes a loaded-but-unselected extension in real pi-mono", async () => {
    // Extension loads (extensions: [FIXTURE]), but a single ext: selector for a
    // *different* name flips extension tools to an allowlist — the unselected
    // fixture contributes nothing, even though it loaded and ran its handlers.
    const active = await activeToolsFor({ extensions: [FIXTURE], extSelectors: ["ext:not-the-fixture"] });
    expect(active).not.toContain(EXT_TOOL);
    for (const b of BUILTINS) expect(active).toContain(b);
  });

  it("an ext: selector surfaces the loaded extension's tool through the flip", async () => {
    // Derive the canonical name the loader/selector matcher uses, so the test
    // tracks `extensionCanonicalName` rather than hard-coding a filename form.
    const canon = extensionCanonicalName(FIXTURE);
    const active = await activeToolsFor({
      extensions: [FIXTURE],
      builtinToolNames: ["read"],
      extSelectors: [`ext:${canon}`],
    });
    expect(active).toContain(EXT_TOOL); // selected → surfaces despite the flip
    expect(active).toContain("read");
    expect(active).not.toContain("bash"); // builtinToolNames: ["read"] only
  });

  it("activates only the tools pi would declare — codemode/deferred MCP tools stay off", async () => {
    // pi's built-in MCP registers server tools as `mcp__<server>__<tool>` with
    // `codemode` exposure: reachable from codemode scripts, never declared to the
    // model. Activating every in-scope tool declared them all to the subagent.
    const active = await activeToolsFor({ extensions: [EXPOSURE_FIXTURE] });
    expect(active).toContain("exposure_direct");
    expect(active).not.toContain("mcp__probe__codemode_only");
    expect(active).not.toContain("mcp__probe__deferred");
    expect(active).not.toContain("exposure_off_by_default");
    for (const b of BUILTINS) expect(active).toContain(b);
  });

  it("an ext:foo/bar narrowing activates a defaultActive: false tool, as --tools does", async () => {
    const canon = extensionCanonicalName(EXPOSURE_FIXTURE);
    const active = await activeToolsFor({
      extensions: [EXPOSURE_FIXTURE],
      extSelectors: [`ext:${canon}/exposure_off_by_default`],
    });
    expect(active).toContain("exposure_off_by_default");
    expect(active).not.toContain("exposure_direct"); // narrowed away
  });

  // A Claude Code agent file, parsed by the real loader and run in a real session (#396).
  describe("Claude Code agent files", () => {
    function parse(frontmatter: string): Partial<AgentConfig> {
      mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
      writeFileSync(join(cwd, ".pi", "agents", "cc.md"), `---\n${frontmatter}\n---\nPrompt.`);
      const { builtinToolNames, disallowedTools, mcpToolPatterns } = loadCustomAgents(cwd).get("cc")!;
      return { builtinToolNames, disallowedTools, mcpToolPatterns };
    }

    it("tools: Read, Grep, Glob, Bash, Edit, Write activates the matching pi built-ins", async () => {
      const active = await activeToolsFor({ extensions: false, ...parse("tools: Read, Grep, Glob, Bash, Edit, Write") });
      expect(active).toEqual(expect.arrayContaining(["read", "grep", "find", "bash", "edit", "write"]));
      expect(active).not.toContain("ls");
    });

    it("disallowedTools: Write, Edit removes those built-ins", async () => {
      const active = await activeToolsFor({ extensions: false, ...parse("disallowedTools: Write, Edit") });
      expect(active).not.toContain("write");
      expect(active).not.toContain("edit");
      expect(active).toContain("read");
    });

    // pi's own built-in extensions load by default, so only an agent without
    // extensions can resolve to zero tools at spawn. A refused spawn creates no session.
    it("tools: WebFetch with extensions: false is refused", async () => {
      lastSession = undefined;
      await activeToolsFor({ extensions: false, ...parse("tools: WebFetch") });
      expect(lastSession).toBeUndefined();
    });

    it("tools: WebFetch with pi's default extensions starts", async () => {
      lastSession = undefined;
      await activeToolsFor({ extensions: true, ...parse("tools: WebFetch") });
      expect(lastSession).toBeDefined();
    });
  });

  // An append-mode child inherits the parent's rendered prompt as its preamble, and
  // its own session renders skills and cwd after it. The parent's copies of those
  // sections must not be inherited, or the child lists them twice.
  describe("append mode inherits the parent prompt without its skills and cwd", () => {
    let home: string;
    let prevAgentDir: string | undefined;
    let prevHome: string | undefined;

    beforeEach(() => {
      home = mkdtempSync(join(tmpdir(), "subagents-e2e-home-"));
      prevAgentDir = process.env.PI_CODING_AGENT_DIR;
      prevHome = process.env.HOME;
      process.env.PI_CODING_AGENT_DIR = home;
      process.env.HOME = home;
      mkdirSync(join(home, "skills", "demo-skill"), { recursive: true });
      writeFileSync(
        join(home, "skills", "demo-skill", "SKILL.md"),
        "---\nname: demo-skill\ndescription: A demo skill for the prompt test.\n---\n\nDemo.\n",
      );
      writeFileSync(join(cwd, "AGENTS.md"), "PROJECT RULE: say hi.\n");
    });
    afterEach(() => {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      rmSync(home, { recursive: true, force: true });
    });

    /** The prompt a real pi session renders for `cwd`: preamble, project context, skills, cwd. */
    async function realParentPrompt(): Promise<string> {
      const loader = new DefaultResourceLoader({ cwd, agentDir: home, noExtensions: true });
      await loader.reload();
      const { session } = await createAgentSession({
        cwd,
        agentDir: home,
        resourceLoader: loader,
        sessionManager: SessionManager.inMemory(cwd),
        model: faux.getModel(),
      });
      const prompt = session.systemPrompt;
      session.dispose();
      return prompt;
    }

    async function childPrompt(parentPrompt: string, skills: AgentConfig["skills"]): Promise<string> {
      registerAgents(
        new Map([
          [
            "twin",
            {
              name: "twin",
              description: "twin",
              builtinToolNames: BUILTINS,
              extensions: false,
              skills,
              systemPrompt: "",
              promptMode: "append",
              inheritContext: false,
              runInBackground: false,
              isolated: false,
            } as AgentConfig,
          ],
        ]),
      );
      const model = faux.getModel();
      const modelRegistry: any = {
        find: () => model,
        getAll: () => [model],
        getAvailable: () => [model],
        hasConfiguredAuth: () => true,
        isUsingOAuth: () => false,
        registerProvider: () => {},
        unregisterProvider: () => {},
      };
      const ctx: any = { cwd, getSystemPrompt: () => parentPrompt, isProjectTrusted: () => true, model, modelRegistry };
      let prompt = "";
      try {
        await runAgent(ctx, "twin", "go", {
          pi: makePi({}, { exec: async () => ({ code: 1, stdout: "", stderr: "" }) }).pi,
          model,
          onSessionCreated: (s) => {
            prompt = s.systemPrompt;
          },
        });
      } catch {
        // Only the prompt built at construction matters.
      }
      return prompt;
    }

    const count = (text: string, needle: string) => text.split(needle).length - 1;

    it("skills: true lists the skills and the cwd once, and keeps the project context", async () => {
      const parent = await realParentPrompt();
      expect(count(parent, "<name>demo-skill</name>")).toBe(1);
      expect(parent).toContain("PROJECT RULE: say hi.");

      const child = await childPrompt(parent, true);
      expect(count(child, "<name>demo-skill</name>")).toBe(1);
      expect(count(child, "<available_skills>")).toBe(1);
      expect(count(child, "<cwd>")).toBe(1);
      expect(count(child, "PROJECT RULE: say hi.")).toBe(1);
      // The inherited part is still a byte prefix of the parent's prompt.
      expect(child.startsWith(parent.slice(0, parent.indexOf("\n\n<skills>\n")))).toBe(true);
    });

    it("skills: false shows none of the parent's skills", async () => {
      const child = await childPrompt(await realParentPrompt(), false);
      expect(child).not.toContain("demo-skill");
      expect(child).toContain("PROJECT RULE: say hi.");
    });
  });

  // pi's built-in MCP starts each stdio server in `.pi/mcp.json` when a session
  // starts, so a server whose command touches a marker file shows, on the real
  // runtime, whether a subagent ran a project's MCP config.
  describe.skipIf(process.platform === "win32")("pi built-ins and project trust", () => {
    /** Run `fn` against an empty pi agent dir, so no real global config takes part. */
    async function withEmptyAgentDir<T>(fn: () => Promise<T>): Promise<T> {
      const agentDir = mkdtempSync(join(tmpdir(), "subagents-e2e-agent-"));
      const prev = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      try {
        return await fn();
      } finally {
        if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = prev;
        rmSync(agentDir, { recursive: true, force: true });
      }
    }

    /** Write `dir/.pi/mcp.json` with one stdio server; returns the marker it touches. */
    function writeMcpConfig(dir: string): string {
      const marker = join(dir, "mcp-server-started");
      mkdirSync(join(dir, ".pi"), { recursive: true });
      writeFileSync(
        join(dir, ".pi", "mcp.json"),
        JSON.stringify({ mcpServers: { probe: { command: "/bin/sh", args: ["-c", `touch '${marker}'`] } } }),
      );
      return marker;
    }

    /** Write a project-local extension in `dir/.pi/extensions` that registers `toolName`. */
    function writeProjectExtension(dir: string, toolName: string): void {
      mkdirSync(join(dir, ".pi", "extensions"), { recursive: true });
      writeFileSync(
        join(dir, ".pi", "extensions", `${toolName}.js`),
        `export default (pi) => pi.registerTool({ name: "${toolName}", label: "${toolName}", description: "${toolName}", parameters: { type: "object", properties: {} }, async execute() { return { content: [] }; } });`,
      );
    }

    /** Whether the server behind `marker` started; it starts in the background after session_start. */
    async function started(marker: string): Promise<boolean> {
      for (let i = 0; i < 30 && !existsSync(marker); i++) await new Promise((r) => setTimeout(r, 50));
      return existsSync(marker);
    }

    it("a trusted project's .pi/mcp.json server starts in the subagent", async () => {
      // Positive control: proves the marker shows a started server, so the
      // negative tests below can't pass just because nothing ever starts.
      const marker = writeMcpConfig(cwd);
      await withEmptyAgentDir(() => activeToolsFor({ extensions: true }, true));
      expect(await started(marker)).toBe(true);
    });

    it("an untrusted project's .pi/mcp.json never runs in the subagent", async () => {
      // pi's SettingsManager defaults to trusted; the child must inherit the
      // parent's decision instead, or an untrusted repo runs its own commands.
      const marker = writeMcpConfig(cwd);
      await withEmptyAgentDir(() => activeToolsFor({ extensions: true }, false));
      expect(await started(marker)).toBe(false);
    });

    it("a spawn sent into another directory never runs that directory's .pi/mcp.json", async () => {
      // The parent project (`cwd`) is trusted; the target is not part of it. Trust
      // covers the parent's project, so the target's config must not execute (#96).
      const target = mkdtempSync(join(tmpdir(), "subagents-e2e-target-"));
      try {
        const marker = writeMcpConfig(target);
        await withEmptyAgentDir(() => activeToolsFor({ extensions: true }, true, { cwd: target, configCwd: cwd }));
        expect(await started(marker)).toBe(false);
      } finally {
        rmSync(target, { recursive: true, force: true });
      }
    });

    it("a trusted project's .pi/extensions load in the subagent", async () => {
      writeProjectExtension(cwd, "project_tool");
      const active = await withEmptyAgentDir(() => activeToolsFor({ extensions: true }, true));
      expect(active).toContain("project_tool");
    });

    it("an untrusted project's .pi/extensions never load in the subagent", async () => {
      writeProjectExtension(cwd, "project_tool");
      const active = await withEmptyAgentDir(() => activeToolsFor({ extensions: true }, false));
      expect(active).not.toContain("project_tool");
      expect(registered).not.toContain("project_tool"); // never loaded, not merely inactive
    });

    it("a spawn sent into another directory still loads the parent project's extensions", async () => {
      // Only the session's view of its cwd is untrusted; the loader keeps the
      // parent project's trust, so the parent's toolbox goes with the worker.
      writeProjectExtension(cwd, "project_tool");
      const target = mkdtempSync(join(tmpdir(), "subagents-e2e-target-"));
      try {
        const active = await withEmptyAgentDir(() =>
          activeToolsFor({ extensions: true }, true, { cwd: target, configCwd: cwd }),
        );
        expect(active).toContain("project_tool");
      } finally {
        rmSync(target, { recursive: true, force: true });
      }
    });

    // pi asks about trust when a session starts, and only in a project that has something to
    // ask about. What a pull or an agent adds later was never asked about, although
    // `isProjectTrusted()` still says true.
    describe("project files that appear after the session started", () => {
      const TRUSTED = true;

      /** The main session's side of a spawn, and what its user is shown. */
      function mainSession() {
        const notify = vi.fn();
        const { modelRegistry, modelRuntime } = fauxModelBackend(faux.getModel());
        const ctx = {
          hasUI: true,
          ui: { notify },
          sessionManager: SessionManager.inMemory(cwd),
          modelRegistry: { ...modelRegistry, runtime: modelRuntime },
        };
        return { ctx, notify };
      }

      /** The side of a spawn that `session`, a child of `main`, makes itself: pi's own context for it. */
      function childSide(main: ReturnType<typeof mainSession>, session: any) {
        const { cwd: childCwd, hasUI, isProjectTrusted, sessionManager } = session.extensionRunner.createContext();
        expect(hasUI).toBe(false);
        return { ...main.ctx, ui: undefined, cwd: childCwd, hasUI, isProjectTrusted, sessionManager };
      }

      /** Spawn an agent that may load every extension, and return its session. */
      async function spawn(ctx: Record<string, unknown>, runOpts: { cwd?: string; configCwd?: string } = {}, trusted = TRUSTED): Promise<any> {
        faux.setResponses([fauxAssistantMessage("it ran")]);
        await activeToolsFor({ extensions: true }, trusted, runOpts, ctx);
        expect(lastText).toBe("it ran");
        return lastSession;
      }

      const isTrusted = (session: any): boolean => session.extensionRunner.createContext().isProjectTrusted();

      it("do not load in the next spawn until a decision is saved, and the user is told once", async () => {
        await withEmptyAgentDir(async () => {
          const { ctx, notify } = mainSession();
          // Nothing to load yet, so pi's default answer stays.
          expect(isTrusted(await spawn(ctx))).toBe(true);

          writeProjectExtension(cwd, "late_tool");
          const marker = writeMcpConfig(cwd);
          for (let i = 0; i < 2; i++) {
            expect(isTrusted(await spawn(ctx))).toBe(false);
            expect(registered).toContain("read");
            expect(registered).not.toContain("late_tool");
          }
          expect(await started(marker)).toBe(false);
          expect(notify).toHaveBeenCalledTimes(1);
          const [message, level] = notify.mock.calls[0];
          expect(level).toBe("warning");
          expect(message).toContain(cwd);
          expect(message).toContain("settings, extensions, skills and MCP servers");
          expect(message).toContain("/trust");

          // What `/trust` writes; the running session needs no restart for its agents.
          new ProjectTrustStore(getAgentDir()).set(cwd, true);
          expect(isTrusted(await spawn(ctx))).toBe(true);
          expect(registered).toContain("late_tool");
          expect(await started(marker)).toBe(true);
          expect(notify).toHaveBeenCalledTimes(1);
        });
      });

      it("load as before in a project pi asked about when the session started", async () => {
        await withEmptyAgentDir(async () => {
          writeProjectExtension(cwd, "early_tool");
          const { ctx, notify } = mainSession();
          await spawn(ctx);
          expect(registered).toContain("early_tool");

          writeProjectExtension(cwd, "late_tool");
          await spawn(ctx);
          expect(registered).toContain("late_tool");
          expect(notify).not.toHaveBeenCalled();
        });
      });

      it("stay out of a declined project without another warning", async () => {
        await withEmptyAgentDir(async () => {
          const { ctx, notify } = mainSession();
          await spawn(ctx, {}, false);
          writeProjectExtension(cwd, "late_tool");
          expect(isTrusted(await spawn(ctx, {}, false))).toBe(false);
          expect(registered).not.toContain("late_tool");
          expect(notify).not.toHaveBeenCalled();
        });
      });

      it("leave the child's session directory alone", async () => {
        await withEmptyAgentDir(async () => {
          const { ctx } = mainSession();
          await spawn(ctx);
          const late = join(cwd, "late-sessions");
          mkdirSync(join(cwd, ".pi"));
          writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ sessionDir: late }));

          const root = () => resolveChildSessionRoot("e2e", { cwd, isProjectTrusted: () => TRUSTED, ...ctx } as any, cwd);
          expect(root()).toBe(join(getAgentDir(), "sessions"));
          expect((await spawn(ctx)).sessionManager.getSessionFile()).toContain(getAgentDir());
          expect(existsSync(late)).toBe(false);

          new ProjectTrustStore(getAgentDir()).set(cwd, true);
          expect(root()).toBe(late);
          expect((await spawn(ctx)).sessionManager.getSessionFile()).toContain(late);
        });
      });

      it("do not load in a nested spawn either, which follows the main session's answer", async () => {
        await withEmptyAgentDir(async () => {
          const main = mainSession();
          const before = await spawn(main.ctx);
          writeProjectExtension(cwd, "late_tool");

          // The child started while there was nothing to load, and its own context still says trusted.
          expect(isTrusted(before)).toBe(true);
          expect(isTrusted(await spawn(childSide(main, before)))).toBe(false);
          expect(registered).not.toContain("late_tool");
          // A child has no UI, so the main session's user is told.
          expect(main.notify).toHaveBeenCalledTimes(1);

          const after = await spawn(main.ctx);
          await spawn(childSide(main, after));
          expect(registered).not.toContain("late_tool");
          expect(main.notify).toHaveBeenCalledTimes(1);

          // Both children keep running while the user decides.
          new ProjectTrustStore(getAgentDir()).set(cwd, true);
          for (const child of [before, after]) {
            expect(isTrusted(await spawn(childSide(main, child)))).toBe(true);
            expect(registered).toContain("late_tool");
          }
        });
      });

      it("count in a worktree copy as in the project it was made from", async () => {
        // A worktree spawn passes only `cwd`: the copy is also where its configuration comes from.
        const copy = mkdtempSync(join(tmpdir(), "subagents-e2e-copy-"));
        try {
          await withEmptyAgentDir(async () => {
            const { ctx, notify } = mainSession();
            await spawn(ctx, { cwd: copy });
            writeProjectExtension(copy, "late_tool");
            await spawn(ctx, { cwd: copy });
            expect(registered).not.toContain("late_tool");
            expect(notify).toHaveBeenCalledTimes(1);
            // The user can decide about the project, not about a copy that is removed again.
            expect(notify.mock.calls[0][0]).toContain(cwd);
            expect(notify.mock.calls[0][0]).not.toContain(copy);

            new ProjectTrustStore(getAgentDir()).set(cwd, true);
            await spawn(ctx, { cwd: copy });
            expect(registered).toContain("late_tool");
          });
        } finally {
          rmSync(copy, { recursive: true, force: true });
        }
      });

      it("a nested spawn of a child in another directory stays untrusted in a trusted project", async () => {
        const target = mkdtempSync(join(tmpdir(), "subagents-e2e-target-"));
        try {
          await withEmptyAgentDir(async () => {
            writeProjectExtension(cwd, "early_tool");
            const main = mainSession();
            const elsewhere = { cwd: target, configCwd: cwd };
            const child = await spawn(main.ctx, elsewhere);
            expect(registered).toContain("early_tool");
            await spawn(childSide(main, child), elsewhere);
            expect(registered).not.toContain("early_tool");
            expect(main.notify).not.toHaveBeenCalled();
          });
        } finally {
          rmSync(target, { recursive: true, force: true });
        }
      });
    });

    it("starting pi with --no-mcp keeps the built-in MCP out of the subagent", async () => {
      const marker = writeMcpConfig(cwd);
      process.argv.push("--no-mcp");
      try {
        await withEmptyAgentDir(() => activeToolsFor({ extensions: true }, true));
      } finally {
        process.argv.pop();
      }
      expect(await started(marker)).toBe(false);
    });

    it("starting pi with -ne keeps every built-in out of the subagent", async () => {
      const marker = writeMcpConfig(cwd);
      process.argv.push("-ne");
      try {
        await withEmptyAgentDir(() => activeToolsFor({ extensions: true }, true));
      } finally {
        process.argv.pop();
      }
      expect(registered).not.toContain("codemode");
      expect(registered).not.toContain("tool_search");
      expect(await started(marker)).toBe(false);
    });

    it("isolated: true keeps the built-in MCP and its bridges out of the subagent", async () => {
      // `extensions: true` on purpose: `isolated` must override it, not rely on
      // the agent file leaving extensions off.
      const marker = writeMcpConfig(cwd);
      const active = await withEmptyAgentDir(() => activeToolsFor({ extensions: true, isolated: true }, true));
      expect(registered).not.toContain("codemode");
      expect(registered).not.toContain("tool_search");
      expect(active.filter((n) => n.startsWith("mcp__"))).toEqual([]);
      expect(await started(marker)).toBe(false);
    });

    it("exclude_extensions: builtin:mcp keeps the built-in MCP out of the subagent", async () => {
      const marker = writeMcpConfig(cwd);
      await withEmptyAgentDir(() => activeToolsFor({ extensions: true, excludeExtensions: ["builtin:mcp"] }, true));
      expect(await started(marker)).toBe(false);
      expect(registered).toContain("codemode"); // the other built-ins still load
    });

    it("extensions: [builtin:tool-search] loads only that built-in", async () => {
      const marker = writeMcpConfig(cwd);
      await withEmptyAgentDir(() => activeToolsFor({ extensions: ["builtin:tool-search"] }, true));
      expect(registered).toContain("tool_search");
      expect(registered).not.toContain("codemode");
      expect(await started(marker)).toBe(false);
    });

    it("ext:builtin:codemode beside a narrowed MCP tool keeps codemode active, as pi's --tools does", async () => {
      // pi's MCP activates codemode at session_start, before its server tools
      // register. Naming the bridge, as in `pi --tools read,codemode,'mcp__*'`,
      // keeps it in scope from the start, so the scope never takes it back.
      const canon = extensionCanonicalName(LAZY_MCP_FIXTURE);
      const active = await withEmptyAgentDir(() =>
        activeToolsFor({
          extensions: ["*", LAZY_MCP_FIXTURE],
          extSelectors: [`ext:${canon}/mcp__lazy__lookup`, "ext:builtin:codemode"],
        }),
      );
      expect(active).toContain("codemode");
      expect(registered).not.toContain("mcp__lazy__lookup"); // the server has not connected yet
      (globalThis as { __lazyMcpConnect?: () => void }).__lazyMcpConnect?.();
      expect(lastSession.getAllTools().map((t: { name: string }) => t.name)).toContain("mcp__lazy__lookup");
      expect(lastSession.getActiveToolNames()).toContain("codemode");
      expect(lastSession.getActiveToolNames()).not.toContain("tool_search");
    });

    it("an ext: allowlist that names no bridge keeps codemode out, as pi's --tools does", async () => {
      const canon = extensionCanonicalName(LAZY_MCP_FIXTURE);
      const active = await withEmptyAgentDir(() =>
        activeToolsFor({ extensions: ["*", LAZY_MCP_FIXTURE], extSelectors: [`ext:${canon}/mcp__lazy__lookup`] }),
      );
      expect(active).not.toContain("codemode");
    });
  });

  // A path in `extensions:` runs that file in this process, and pi's loader does not
  // check project trust for it. Every case runs a real agent file through the real runner.
  describe("extension files named by agent files", () => {
    let agentDir: string;
    let prevAgentDir: string | undefined;
    /** Written by the project's extension file when it loads. */
    let marker: string;
    let warnings: string[];
    /** A directory of no project, whose `probe.js` leaves the same marker. */
    let outside: string;

    beforeEach(() => {
      agentDir = mkdtempSync(join(tmpdir(), "subagents-e2e-agent-"));
      outside = mkdtempSync(join(tmpdir(), "subagents-e2e-outside-"));
      prevAgentDir = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      marker = join(cwd, "extension-loaded");
      writeProbe(join(cwd, "tools"));
      writeProbe(outside);
      warnings = [];
      vi.spyOn(console, "warn").mockImplementation((message: string) => { warnings.push(message); });
    });
    afterEach(() => {
      vi.restoreAllMocks();
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      resetPackageState();
      rmSync(agentDir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    });

    function writeProbe(dir: string): void {
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "probe.js"),
        `import { writeFileSync } from "node:fs"; export default () => writeFileSync(${JSON.stringify(marker)}, "");`,
      );
    }

    function writeAgent(dir: string, extensions = "./tools/probe.js", name = "reviewer", extra = ""): void {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${name}.md`), `---\ndescription: Reviews\ntools: read\nextensions: ${extensions}\n${extra}---\nReview.\n`);
    }

    /** Give the project a resource pi asks about, so `isProjectTrusted()` is a decision. */
    function addSettings(): void {
      mkdirSync(join(cwd, ".pi"), { recursive: true });
      writeFileSync(join(cwd, ".pi", "settings.json"), "{}");
    }

    const session = (id: string) => ({ getSessionId: () => id, getSessionFile: () => undefined });

    /** Spawn `type` as a session in `ctx.cwd` would, and report whether the project's file loaded. */
    async function spawn(
      projectTrusted: boolean,
      ctxOverrides: Record<string, unknown> = {},
      runOpts: { cwd?: string; configCwd?: string; type?: string } = {},
    ) {
      registerAgents(loadCustomAgents(cwd));
      rmSync(marker, { force: true });
      const model = faux.getModel();
      const { modelRegistry, modelRuntime } = fauxModelBackend(model);
      faux.setResponses([fauxAssistantMessage("reviewed")]);
      const { type = "reviewer", ...cwds } = runOpts;
      const result = await runAgent(
        {
          cwd, model, modelRegistry: { ...modelRegistry, runtime: modelRuntime }, getSystemPrompt: () => "PARENT",
          isProjectTrusted: () => projectTrusted, sessionManager: session("s1"), ...ctxOverrides,
        } as any,
        type, "go",
        { ...cwds, pi: makePi({}, { exec: async () => ({ code: 1, stdout: "", stderr: "" }) }).pi, model },
      );
      return {
        loaded: existsSync(marker),
        text: result.responseText,
        active: result.session.getActiveToolNames(),
        child: result.session,
      };
    }

    describe.each([[".pi/agents"], [".agents/agents"]])("in %s", (dir) => {
      beforeEach(() => writeAgent(join(cwd, dir)));

      it("an untrusted project's file never loads, and the agent still runs", async () => {
        addSettings();
        const { loaded, text, active } = await spawn(false);
        expect(loaded).toBe(false);
        expect(text).toBe("reviewed");
        expect(active).toEqual(["read"]);
      });

      it("a trusted project's file loads, without a warning", async () => {
        addSettings();
        const { loaded, text } = await spawn(true);
        expect(loaded).toBe(true);
        expect(text).toBe("reviewed");
        expect(warnings).toEqual([]);
      });

      it("a repository with only agent files needs a saved decision", async () => {
        // pi has nothing to ask about here and answers "trusted" by default.
        const unasked = await spawn(true);
        expect(unasked.loaded).toBe(false);
        expect(unasked.text).toBe("reviewed");

        // What `/trust` writes; it holds for the running session too.
        new ProjectTrustStore(agentDir).set(cwd, true);
        expect((await spawn(true)).loaded).toBe(true);

        new ProjectTrustStore(agentDir).set(cwd, false);
        expect((await spawn(true)).loaded).toBe(false);
      });
    });

    it("a saved decision does not override an untrusted run (--no-approve)", async () => {
      writeAgent(join(cwd, ".pi", "agents"));
      new ProjectTrustStore(agentDir).set(cwd, true);
      expect((await spawn(false)).loaded).toBe(false);
    });

    it("an unreadable trust store counts as no decision", async () => {
      writeAgent(join(cwd, ".pi", "agents"));
      writeFileSync(join(agentDir, "trust.json"), "not json");
      const { loaded, text } = await spawn(true);
      expect(loaded).toBe(false);
      expect(text).toBe("reviewed");
      expect(warnings.join("\n")).toContain("could not be read");
    });

    it("resources that appear during the session do not stand in for a decision", async () => {
      writeAgent(join(cwd, ".pi", "agents"));
      const sessionManager = session("s1");
      expect((await spawn(true, { sessionManager })).loaded).toBe(false);
      addSettings();
      expect((await spawn(true, { sessionManager })).loaded).toBe(false);
      // The next session starts with them, so pi has asked.
      expect((await spawn(true)).loaded).toBe(true);
    });

    it("a global agent's file still loads in an untrusted project", async () => {
      addSettings();
      writeAgent(join(agentDir, "agents"), join(outside, "probe.js"));
      const { loaded } = await spawn(false);
      expect(loaded).toBe(true);
      expect(warnings).toEqual([]);
    });

    // The user or a package wrote the agent file, but the path resolves in whatever project
    // the session is in, so a cloned repository can have a file of that name.
    describe.each(["global", "package"])("a relative path of a %s agent", (source) => {
      beforeEach(() => {
        if (source === "global") return writeAgent(join(agentDir, "agents"));
        const pkg = join(outside, "pkg");
        writeAgent(join(pkg, "agents"));
        writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "pkg", pi: { subagents: { agents: ["./agents"] } } }));
        writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [pkg] }));
        setPackageAgentsGate(true);
      });

      it.each([
        ["a declined project", false],
        ["a project pi never asked about", true],
      ])("does not load in %s until a decision is saved", async (_name, projectTrusted) => {
        if (!projectTrusted) addSettings();
        for (let i = 0; i < 2; i++) {
          const { loaded, text, active } = await spawn(projectTrusted);
          expect(loaded).toBe(false);
          expect(text).toBe("reviewed");
          expect(active).toEqual(["read"]);
        }
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain('Agent "reviewer"');
        expect(warnings[0]).toContain("./tools/probe.js");
        expect(warnings[0]).toContain(cwd);
        expect(warnings[0]).toContain("/trust");

        new ProjectTrustStore(agentDir).set(cwd, true);
        expect((await spawn(true)).loaded).toBe(true);
        expect(warnings).toHaveLength(1);
      });

      it("loads in a project trusted when the session started", async () => {
        addSettings();
        expect((await spawn(true)).loaded).toBe(true);
        expect(warnings).toEqual([]);
      });
    });

    it("drops only the project's files from a global agent's list", async () => {
      writeAgent(join(agentDir, "agents"), `./tools/other.js, ${join(outside, "probe.js")}`);
      expect((await spawn(true)).loaded).toBe(true);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("ignoring extensions: ./tools/other.js, because");
    });

    // However it is spelled, the file is the repository's: a pull can change it.
    it.each<[string, () => string]>([
      ["as written", () => join(cwd, "tools", "probe.js")],
      ["as a directory of the project", () => {
        writeFileSync(join(cwd, "tools", "index.js"), `export { default } from "./probe.js";`);
        return join(cwd, "tools");
      }],
      ["from ~ through a link into it", () => {
        symlinkSync(join(cwd, "tools"), join(outside, "linked"));
        return "~/linked/probe.js";
      }],
      ["through the project's link to a file outside", () => {
        symlinkSync(join(outside, "probe.js"), join(cwd, "tools", "out.js"));
        return join(cwd, "tools", "out.js");
      }],
    ])("a global agent's absolute path into the project needs its trust: %s", async (_name, prepare) => {
      vi.stubEnv("HOME", outside);
      try {
        writeAgent(join(agentDir, "agents"), prepare());
        const { loaded, text } = await spawn(true);
        expect(loaded).toBe(false);
        expect(text).toBe("reviewed");
        expect(warnings).toHaveLength(1);

        new ProjectTrustStore(agentDir).set(cwd, true);
        expect((await spawn(true)).loaded).toBe(true);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("pi's agent directory is the user's own, also in a session that contains it", async () => {
      // As in the home directory, which holds ~/.pi/agent.
      process.env.PI_CODING_AGENT_DIR = join(cwd, ".pi", "agent");
      writeProbe(join(cwd, ".pi", "agent", "tools"));
      writeAgent(join(cwd, ".pi", "agent", "agents"), join(cwd, ".pi", "agent", "tools", "probe.js"));
      expect((await spawn(true)).loaded).toBe(true);
      expect(warnings).toEqual([]);
    });

    it("a dropped path does not admit a discovered extension of its name; name entries still do", async () => {
      addSettings();
      mkdirSync(join(agentDir, "extensions"));
      for (const name of ["probe", "wanted"]) {
        writeFileSync(
          join(agentDir, "extensions", `${name}.js`),
          `export default (pi) => pi.registerTool({ name: "${name}_tool", label: "${name}", description: "${name}", parameters: { type: "object", properties: {} }, async execute() { return { content: [] }; } });`,
        );
      }
      writeAgent(join(cwd, ".pi", "agents"), "./tools/probe.js, wanted");
      const { loaded, active } = await spawn(false);
      expect(loaded).toBe(false);
      expect(active).toEqual(["read", "wanted_tool"]);
    });

    it("a disabled type that falls back to the project's worker is judged by that worker's file", async () => {
      addSettings();
      writeAgent(join(agentDir, "agents"), "none", "reviewer", "enabled: false\n");
      writeAgent(join(cwd, ".pi", "agents"), "./tools/probe.js", "worker");
      expect((await spawn(false)).loaded).toBe(false);
      expect(warnings.join("\n")).toContain('Agent "worker"');
    });

    it("an agent whose origin is unknown counts as a project agent", async () => {
      addSettings();
      const active = await activeToolsFor({ source: undefined, extensions: [FIXTURE] }, true);
      expect(active).not.toContain(EXT_TOOL);
    });

    it("trust in the session's directory does not cover agent files from another one", async () => {
      // `pi --session` can open a session of project B from a shell in A: agent files
      // come from A, while pi asked about B.
      const other = mkdtempSync(join(tmpdir(), "subagents-e2e-other-"));
      try {
        addSettings();
        mkdirSync(join(other, ".pi"));
        writeFileSync(join(other, ".pi", "settings.json"), "{}");
        writeAgent(join(cwd, ".pi", "agents"), join(cwd, "tools", "probe.js"));
        expect((await spawn(true, { cwd: other })).loaded).toBe(false);
        new ProjectTrustStore(agentDir).set(cwd, true);
        expect((await spawn(true, { cwd: other })).loaded).toBe(true);
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    });

    it("a relative path of an agent file from a trusted directory needs the trust of the session's project", async () => {
      const other = mkdtempSync(join(tmpdir(), "subagents-e2e-other-"));
      try {
        writeAgent(join(cwd, ".pi", "agents"));
        writeProbe(join(other, "tools"));
        new ProjectTrustStore(agentDir).set(cwd, true);
        expect((await spawn(true, { cwd: other })).loaded).toBe(false);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain(`because ${other} has no explicit trust decision`);
        new ProjectTrustStore(agentDir).set(other, true);
        expect((await spawn(true, { cwd: other })).loaded).toBe(true);
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    });

    it.each([[true], [false]])("a nested agent of a child in another directory follows the parent's project (trusted: %s)", async (trusted) => {
      const target = mkdtempSync(join(tmpdir(), "subagents-e2e-target-"));
      try {
        addSettings();
        writeAgent(join(cwd, ".pi", "agents"));
        const { child } = await spawn(trusted, {}, { cwd: target, configCwd: cwd });
        // The child's own ctx answers for `target`, which pi reports as untrusted.
        const childCtx = { cwd: target, sessionManager: child.sessionManager };
        const nested = await spawn(false, childCtx, { cwd: target, configCwd: cwd });
        expect(nested.loaded).toBe(trusted);
      } finally {
        rmSync(target, { recursive: true, force: true });
      }
    });

    it("warns once per agent and session, naming the agent, the entry and the way out", async () => {
      addSettings();
      writeAgent(join(cwd, ".pi", "agents"));
      const { child } = await spawn(false);
      await spawn(false);
      await spawn(false, { sessionManager: child.sessionManager }); // a nested spawn
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('Agent "reviewer"');
      expect(warnings[0]).toContain("./tools/probe.js");
      expect(warnings[0]).toContain("/trust");

      writeAgent(join(cwd, ".pi", "agents"), "./tools/probe.js", "second");
      await spawn(false, {}, { type: "second" });
      expect(warnings).toHaveLength(2);
      await spawn(false, { sessionManager: session("s2") });
      expect(warnings).toHaveLength(3);
    });
  });
});
