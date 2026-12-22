/**
 * subagents-print-mode-e2e.test.ts — REAL end-to-end subagent runs through the
 * headless print-mode host (`test/helpers/print-mode-runner.ts`).
 *
 * Unlike agent-runner-e2e / ext-templates-e2e (which assert on the gated tool
 * set captured at construction and never drive a turn), these tests drive a real
 * parent turn that calls the `Agent` tool, lets the extension spawn a real child
 * session via the real `runAgent`, and waits for it through the real subagent
 * hold condition — then asserts on what actually flowed back.
 *
 * Deterministic: a scripted faux model drives both parent and child (no
 * network); ambient PI_E2E_LIVE is ignored.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Context, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { getAgentDir, ProjectTrustStore, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setFallbackSubagent } from "../src/agent-types.js";
import {
  agentCall,
  agentToolResults,
  conversationText,
  isSubagentContext,
  type PrintModeRun,
  routeBySession,
  runPrintMode,
} from "./helpers/print-mode-runner.js";

// Real pi-mono (loader + dynamic extension import + two live sessions) — a cold
// run under full-suite CPU contention can exceed vitest's 5s default.
vi.setConfig({ testTimeout: 30_000 });

describe("subagents print-mode e2e (scripted faux, real pi-mono)", () => {
  let run: PrintModeRun | undefined;
  const tmpDirs: string[] = [];

  afterEach(async () => {
    await run?.dispose();
    run = undefined;
    for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  // The one assumption the model/thinking display rests on, checked against a
  // REAL AgentSession rather than a stub: that a child session exposes the model
  // it resolved and the level it settled on, and that the manager writes both
  // onto the record. Every unit test in that area stubs the session, so nothing
  // else would notice pi moving or renaming either getter — the display would
  // just quietly go blank, which is the bug this whole area exists to fix.
  it("records the model and thinking level the child session actually resolved", async () => {
    run = await runPrintMode({
      prompt: "Delegate the greeting to a subagent.",
      respond: routeBySession({
        parentInitial: agentCall({
          subagent_type: "worker",
          description: "greet",
          prompt: "Say hello.",
          run_in_background: true,
        }),
        parentFinal: "done",
        subagent: "CHILD_GREETING_OK",
      }),
    });
    await run.manager?.waitForAll();

    // The background result names the id; the record behind it is the real one
    // the extension built from the real child session.
    const id = /Agent ID: (\S+)/.exec(agentToolResults(run.parentSession).join("\n"))?.[1];
    expect(id).toBeTruthy();
    const record = run.manager?.getRecord(id as string) as { invocation?: Record<string, unknown> };
    const invocation = record?.invocation;

    // faux/faux-1 is what the harness registers and the child inherits, so this
    // is the resolved identity travelling through the real code path.
    expect(invocation?.modelId).toBe("faux/faux-1");
    expect(invocation?.modelName).toBe("faux-1");
    expect(typeof invocation?.thinking).toBe("string");
    expect(invocation?.thinking).not.toBe("");
  });

  it("spawns a FOREGROUND subagent and routes its real output back to the parent", async () => {
    run = await runPrintMode({
      prompt: "Delegate the greeting to a subagent.",
      respond: routeBySession({
        parentInitial: agentCall({
          subagent_type: "worker",
          description: "greet",
          prompt: "Say hello.",
          run_in_background: false,
        }),
        // NON-circular: the parent's final answer echoes whatever the child's
        // result actually was in context. If the child output didn't reach the
        // parent, this returns CHILD_MISSING and the responseText assertion fails.
        parentFinal: (ctx: Context) => {
          const childOut = [...ctx.messages]
            .reverse()
            .find((m) => m.role === "toolResult" && (m as { toolName?: string }).toolName === "Agent");
          const text = ((childOut?.content ?? []) as Array<{ text?: string }>)
            .map((b) => b.text ?? "")
            .join("");
          return `Parent relays: ${text.includes("CHILD_GREETING_OK") ? "CHILD_GREETING_OK" : "CHILD_MISSING"}`;
        },
        subagent: "CHILD_GREETING_OK",
      }),
    });

    // The child actually ran: its output reached the parent via the Agent tool
    // result (real record.result), and the parent's final answer was derived
    // from that result — not a value the test hard-coded into the parent.
    const toolResults = agentToolResults(run.parentSession);
    expect(toolResults.length).toBe(1);
    expect(toolResults[0]).toContain("CHILD_GREETING_OK");
    expect(run.responseText).toContain("CHILD_GREETING_OK");
    expect(run.responseText).not.toContain("CHILD_MISSING");
    // Parent t1 (Agent call) + child t1 (reply) + parent t2 (final) = 3 calls.
    expect(run.modelCalls).toBeGreaterThanOrEqual(3);
  });

  it("the hold condition is load-bearing: it keeps a BACKGROUND child alive (vs abandoned without it)", async () => {
    // The child takes a beat to "think" (a real delay in its faux turn). That
    // delay is what makes the contrast causal and deterministic:
    //   - WITHOUT the hold, the parent's turn ends and the runner tears down
    //     before the child ever streams → the child is abandoned (2 model calls:
    //     parent's tool-call turn + its summary turn; the child never runs).
    //   - WITH the hold, the parent loop blocks in waitForAll() until the child
    //     finishes → the child's own model turn actually runs (≥3 calls).
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const respond = async (ctx: Context) => {
      const isParent = !isSubagentContext(ctx);
      if (!isParent) {
        await sleep(80); // child takes long enough that a non-held parent exits first
        return "CHILD_BG_RAN";
      }
      const spawned = ctx.messages.some(
        (m) => m.role === "toolResult" && (m as { toolName?: string }).toolName === "Agent",
      );
      return spawned
        ? "summarized"
        : agentCall({ description: "bg work", prompt: "Do background work.", run_in_background: true });
    };

    // Control: no hold → the child hasn't run by the time the parent turn ends.
    // `modelCalls` is snapshotted at that moment (it's a plain number on the
    // result), so draining afterwards to tear down cleanly doesn't change it.
    const noHold = await runPrintMode({ prompt: "go", hold: false, respond });
    const abandonedCalls = noHold.modelCalls;
    await noHold.manager?.waitForAll(); // let the orphan finish before dispose (avoids stale-ctx)
    await noHold.dispose();

    // Subject: hold on → child runs to completion before the parent finishes.
    run = await runPrintMode({ prompt: "go", hold: true, respond });

    // Background spawn returns its envelope synchronously either way.
    expect(agentToolResults(run.parentSession)[0]).toMatch(/background/i);
    // The hold is load-bearing: only with it does the child's turn actually run.
    expect(abandonedCalls).toBe(2); // parent tool-call + summary; child never streamed
    expect(run.modelCalls).toBeGreaterThan(abandonedCalls);
    expect(run.modelCalls).toBeGreaterThanOrEqual(3);
  });

  it("spawns a FRONTMATTER-defined (.pi/agents/*.md) agent and its prompt reaches the child", async () => {
    // A project agent whose body is a distinctive system prompt. Proving the
    // child SAW it proves the full chain: the extension discovers the .md from
    // process.cwd(), parses its frontmatter, and runAgent's buildAgentPrompt
    // feeds the body into the real child session.
    const MARKER = "SPYMARKER_FRONTMATTER_REACHED_CHILD";
    const cwd = mkdtempSync(join(tmpdir(), "subagents-fm-"));
    tmpDirs.push(cwd);
    mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
    writeFileSync(
      join(cwd, ".pi", "agents", "echo-spy.md"),
      `---\ndescription: "Echoes a marker proving its frontmatter prompt reached the child."\n---\n${MARKER}\n`,
    );

    run = await runPrintMode({
      prompt: "Delegate to the echo-spy agent.",
      cwd, // runner chdir's here so the extension discovers echo-spy.md
      respond: routeBySession({
        parentInitial: agentCall({
          subagent_type: "echo-spy",
          description: "echo",
          prompt: "Report what you were told.",
          run_in_background: false,
        }),
        parentFinal: "Reported.",
        // The child reflects whether the frontmatter body reached its own prompt.
        subagent: (ctx: Context) =>
          `child saw: ${getCurrentSystemPrompt(ctx.messages).includes(MARKER) ? MARKER : "MISSING"}`,
      }),
    });

    const toolResults = agentToolResults(run.parentSession);
    expect(toolResults.length).toBe(1);
    expect(toolResults[0]).toContain(MARKER);
    expect(toolResults[0]).not.toContain("MISSING");
    // The custom type resolved — it did NOT silently fall back to worker.
    expect(toolResults[0]).not.toMatch(/Unknown agent type/i);
  });

  it("spawns a FRONTMATTER-defined (.agents/agents/*.md) agent and its prompt reaches the child", async () => {
    const MARKER = "SPYMARKER_AGENTS_FRONTMATTER_REACHED_CHILD";
    const cwd = mkdtempSync(join(tmpdir(), "subagents-agents-fm-"));
    tmpDirs.push(cwd);
    mkdirSync(join(cwd, ".agents", "agents"), { recursive: true });
    writeFileSync(
      join(cwd, ".agents", "agents", "agents-spy.md"),
      `---\ndescription: "Echoes a marker from the .agents/agents workspace dir."\n---\n${MARKER}\n`,
    );

    run = await runPrintMode({
      prompt: "Delegate to the agents-spy agent.",
      cwd,
      respond: routeBySession({
        parentInitial: agentCall({
          subagent_type: "agents-spy",
          description: "echo workspace",
          prompt: "Report what you were told.",
          run_in_background: false,
        }),
        parentFinal: "Reported.",
        subagent: (ctx: Context) =>
          `child saw: ${getCurrentSystemPrompt(ctx.messages).includes(MARKER) ? MARKER : "MISSING"}`,
      }),
    });

    const toolResults = agentToolResults(run.parentSession);
    expect(toolResults.length).toBe(1);
    expect(toolResults[0]).toContain(MARKER);
    expect(toolResults[0]).not.toContain("MISSING");
    expect(toolResults[0]).not.toMatch(/Unknown agent type/i);
  });

  // `pi --session <file>` and `/resume` keep the session's own directory and leave the process
  // in the one pi was started in, whose agents are listed. package-agents-wiring.test.ts has the rules.
  it.each([false, true])("packages of the directory pi was started in count by its own decision (saved: %s)", async (savedForLaunch) => {
    const [project, launch, pkg] = ["project", "launch", "pkg"].map(name => mkdtempSync(join(tmpdir(), `subagents-${name}-`)));
    tmpDirs.push(project, launch, pkg);
    for (const [dir, settings] of [[project, {}], [launch, { packages: [pkg] }]] as const) {
      mkdirSync(join(dir, ".pi"));
      writeFileSync(join(dir, ".pi", "settings.json"), JSON.stringify(settings));
    }
    mkdirSync(join(pkg, "agents"));
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "pkg", pi: { subagents: { agents: ["./agents"] } } }));
    writeFileSync(join(pkg, "agents", "from-pkg.md"), "---\ndescription: From a package\n---\nWork.\n");
    const file = join(project, "session.jsonl");
    writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id: "s-project", timestamp: new Date().toISOString(), cwd: project })}\n`);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      run = await runPrintMode({
        prompt: "Delegate.",
        cwd: project,
        startedIn: launch,
        sessionManager: SessionManager.open(file),
        prepare: (agentDir) => {
          writeFileSync(join(agentDir, "subagents.json"), JSON.stringify({ packageAgents: true, fallbackSubagent: "none" }));
          if (savedForLaunch) new ProjectTrustStore(getAgentDir()).set(launch, true);
        },
        respond: routeBySession({
          parentInitial: agentCall({ subagent_type: "from-pkg", description: "d", prompt: "p", run_in_background: false }),
          parentFinal: "done",
          subagent: "PACKAGE_AGENT_RAN",
        }),
      });
      expect(run.parentSession.sessionManager.getCwd()).toBe(project);
      const result = agentToolResults(run.parentSession).join("\n");
      expect(result).toContain(savedForLaunch ? "PACKAGE_AGENT_RAN" : 'Unknown or disabled agent type: "from-pkg"');
      const named = warn.mock.calls.filter(c => String(c[0]).includes("Ignoring the packages named in"));
      expect(named).toHaveLength(savedForLaunch ? 0 : 1);
    } finally {
      setFallbackSubagent(undefined); // settings that a later run does not name stay as they are
      warn.mockRestore();
    }
  });

  it("a colored agent's name badge never reaches print-mode text", async () => {
    // Badges are a TUI concern: print mode renders no tool components, and the text the
    // model and `pi -p` see is built from plain display names. An escape sequence here
    // would mean color leaking into transcripts, headless output and the parent prompt.
    const cwd = mkdtempSync(join(tmpdir(), "subagents-color-"));
    tmpDirs.push(cwd);
    mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
    writeFileSync(
      join(cwd, ".pi", "agents", "painted.md"),
      '---\nname: Painted Agent\ncolor: purple\ndescription: "A colored agent."\n---\nBe brief.\n',
    );

    run = await runPrintMode({
      prompt: "Delegate to the painted agent.",
      cwd,
      respond: routeBySession({
        parentInitial: agentCall({
          subagent_type: "painted",
          description: "paint",
          prompt: "Report in.",
          run_in_background: false,
        }),
        parentFinal: "Done.",
        subagent: "Painted Agent reporting in.",
      }),
    });

    const result = agentToolResults(run.parentSession)[0];
    expect(result).toContain("Painted Agent reporting in."); // the escape check below is not vacuous
    expect(result).not.toContain("\u001b");
    expect(conversationText(run.parentSession)).not.toContain("\u001b");
  });

  it("errors clearly when faux mode is given no script", async () => {
    await expect(runPrintMode({ prompt: "x" })).rejects.toThrow(/provide `respond` or `steps`/);
  });

  it("times out with the runner's own descriptive error and restores the environment", async () => {
    const prevCwd = process.cwd();
    // A responder that never resolves — the turn stalls until the wall-clock guard fires.
    await expect(
      runPrintMode({ prompt: "stall", respond: () => new Promise(() => {}), timeoutMs: 300 }),
    ).rejects.toThrow(/print-mode runner timed out after 300ms/);
    // The failure path ran dispose(): cwd and global isolation were restored even
    // though the caller never received a dispose handle.
    expect(process.cwd()).toBe(prevCwd);
    expect((globalThis as Record<symbol, unknown>)[Symbol.for("pi-subagents:manager")]).toBeUndefined();
  });
});
