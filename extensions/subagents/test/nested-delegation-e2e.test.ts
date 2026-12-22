/**
 * nested-delegation-e2e.test.ts — regression for opt-in nested delegation, run
 * through the real stack: real pi loader + real extension + real runAgent + two
 * real child sessions, on a faux model.
 *
 * Everything else that covers nesting stops short of a real session — the tool
 * unit tests use a fake manager, and the runner tests assert against a mocked
 * pi. That leaves the load-bearing integration facts unproven: that pi actually
 * admits the injected `customTools` into a child session's ACTIVE tool set
 * (they collide with EXCLUDED_TOOL_NAMES by design, so a registry gate could
 * silently drop them), and that a grandchild's output travels back up two hops.
 * Those are exactly the things that break quietly, so they are pinned here.
 *
 * Deliberately faux: ambient `PI_E2E_LIVE=1` is ignored, and the scripted calls
 * keep the three-level chain deterministic.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Context, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { getAgentDir, ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerAgents } from "../src/agent-types.js";
import { loadCustomAgents } from "../src/custom-agents.js";
import { encodeCwd } from "../src/output-file.js";
import {
  agentCall,
  type FauxReply,
  type PrintModeRun,
  runPrintMode,
} from "./helpers/print-mode-runner.js";

vi.setConfig({ testTimeout: 30_000 });

/** Marker the deepest agent emits — it must survive two hops back to the parent. */
const WORKER_MARKER = "WORKER-REACHED-THE-TOP";

/** First user message of a session — the only stable way to tell three faux sessions apart. */
function firstUserText(context: Context): string {
  const first = context.messages.find((m) => m.role === "user");
  const content = first?.content;
  if (typeof content === "string") return content;
  return ((content ?? []) as Array<{ text?: string }>).map((b) => b.text ?? "").join("");
}

/** Tool results in a session context, newest last, with their tool names. */
function toolResultTexts(context: Context): Array<{ name: string; text: string }> {
  const out: Array<{ name: string; text: string }> = [];
  for (const m of context.messages) {
    if (m.role !== "toolResult") continue;
    const name = (m as { toolName?: string }).toolName ?? "";
    const text = ((m.content ?? []) as Array<{ text?: string }>).map((b) => b.text ?? "").join("");
    out.push({ name, text });
  }
  return out;
}

/** Every `.output` transcript beneath a root, at any session/tasks depth. */
function findOutputFiles(root: string): string[] {
  let entries: string[];
  try { entries = readdirSync(root); } catch { return []; }
  return entries.flatMap((e) => {
    const full = join(root, e);
    if (statSync(full).isDirectory()) return findOutputFiles(full);
    return full.endsWith(".output") ? [full] : [];
  });
}

function writeAgents(cwd: string): void {
  const dir = join(cwd, ".pi", "agents");
  mkdirSync(dir, { recursive: true });
  // Opts into nesting, restricted to one type — the allowlist path, not `all`.
  writeFileSync(
    join(dir, "orchestrator.md"),
    "---\ndescription: Delegating orchestrator\ntools: read\nextensions: false\nallowed_subagents: worker\n---\nDelegate to worker.\n",
  );
  writeFileSync(
    join(dir, "worker.md"),
    "---\ndescription: Leaf worker\ntools: read\nextensions: false\n---\nDo the work.\n",
  );
}

describe("nested delegation e2e (real pi-mono, faux model)", () => {
  let run: PrintModeRun | undefined;
  const tmpDirs: string[] = [];

  afterEach(async () => {
    await run?.dispose();
    run = undefined;
    for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("a child with allowed_subagents spawns its own child, and the output travels back up", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "nested-e2e-"));
    tmpDirs.push(cwd);
    writeAgents(cwd);

    /** Tool names each session was actually offered, keyed by who it is. */
    const toolsSeen = new Map<string, string[]>();

    const respond = (context: Context): FauxReply => {
      const text = firstUserText(context);
      const names = getCurrentTools(context.messages).map((t) => t.name);

      // Leaf: no nested tools (it never opted in) — just answer.
      if (text.includes("Do the leaf work")) {
        toolsSeen.set("worker", names);
        return WORKER_MARKER;
      }

      // Middle: opted in, so pi must have admitted the injected Agent tool.
      if (text.includes("Delegate this downward")) {
        toolsSeen.set("orchestrator", names);
        const alreadySpawned = context.messages.some(
          (m) => m.role === "toolResult" && (m as { toolName?: string }).toolName === "Agent",
        );
        if (alreadySpawned) {
          const result = [...context.messages]
            .reverse()
            .find((m) => m.role === "toolResult" && (m as { toolName?: string }).toolName === "Agent");
          const inner = ((result?.content ?? []) as Array<{ text?: string }>)
            .map((b) => b.text ?? "")
            .join("");
          // Echo the child's own text: if it never arrived, the marker is absent
          // and the top-level assertion fails rather than passing vacuously.
          return `orchestrator saw: ${inner}`;
        }
        return agentCall({
          subagent_type: "worker",
          description: "leaf work",
          prompt: "Do the leaf work.",
        });
      }

      // Top-level parent.
      toolsSeen.set("parent", names);
      const spawned = context.messages.some(
        (m) => m.role === "toolResult" && (m as { toolName?: string }).toolName === "Agent",
      );
      if (spawned) {
        const result = [...context.messages]
          .reverse()
          .find((m) => m.role === "toolResult" && (m as { toolName?: string }).toolName === "Agent");
        const inner = ((result?.content ?? []) as Array<{ text?: string }>)
          .map((b) => b.text ?? "")
          .join("");
        return `parent saw: ${inner}`;
      }
      return agentCall({
        subagent_type: "orchestrator",
        description: "delegate",
        prompt: "Delegate this downward.",
        // Foreground: this test reads the parent's inline Agent tool result.
        run_in_background: false,
      });
    };

    run = await runPrintMode({
      prompt: "Delegate the work.",
      cwd,
      respond,
      beforeRun: () => { registerAgents(loadCustomAgents(cwd)); },
    });

    // pi admitted the injected nested tools into the opted-in child's active set,
    // despite their names colliding with the ones stripped from every subagent.
    expect(toolsSeen.get("orchestrator")).toContain("Agent");
    expect(toolsSeen.get("orchestrator")).toContain("get_subagent_result");
    expect(toolsSeen.get("orchestrator")).toContain("steer_subagent");

    // The leaf never opted in, so it must not have them.
    expect(toolsSeen.get("worker")).toBeDefined();
    expect(toolsSeen.get("worker")).not.toContain("Agent");

    // Two hops home: worker → orchestrator → parent.
    expect(run.responseText).toContain(WORKER_MARKER);
  });

  it("backgrounds a nested child, polls it by id, and streams its transcript", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "nested-e2e-bg-"));
    tmpDirs.push(cwd);
    writeAgents(cwd);
    const transcriptRoot = join(tmpdir(), `pi-subagents-${process.getuid?.() ?? 0}`, encodeCwd(cwd));
    rmSync(transcriptRoot, { recursive: true, force: true });

    const respond = (context: Context): FauxReply => {
      const text = firstUserText(context);

      if (text.includes("Do the leaf work")) return WORKER_MARKER;

      if (text.includes("Delegate this downward")) {
        const results = toolResultTexts(context);
        const spawned = results.find((r) => r.name === "Agent")?.text ?? "";
        const polled = results.find((r) => r.name === "get_subagent_result")?.text;
        // Third turn: the poll came back — echo it so a lost result fails loudly.
        if (polled !== undefined) return `orchestrator polled: ${polled}`;
        // Second turn: the spawn returned an id; fetch by exactly that id, which
        // also exercises the manager's ownership check from inside a child.
        if (spawned) {
          const id = /Agent ID:\s*(\S+)/.exec(spawned)?.[1];
          expect(id).toBeTruthy();
          return fauxToolCall("get_subagent_result", { agent_id: id!, wait: true });
        }
        return agentCall({
          subagent_type: "worker",
          description: "leaf work",
          prompt: "Do the leaf work.",
          run_in_background: true,
        });
      }

      if (toolResultTexts(context).some((r) => r.name === "Agent")) return "parent done";
      return agentCall({
        subagent_type: "orchestrator",
        description: "delegate",
        prompt: "Delegate this downward.",
        // Foreground: this test reads the parent's inline Agent tool result.
        run_in_background: false,
      });
    };

    try {
      run = await runPrintMode({
        prompt: "Delegate the work.",
        cwd,
        respond,
        beforeRun: () => { registerAgents(loadCustomAgents(cwd)); },
      });

      // The background child ran and its output came back through the id the
      // spawn handed out — so it was never queued behind its waiting parent.
      const orchestratorResult = run.parentSession.messages
        .filter((m) => m.role === "toolResult")
        .flatMap((m) => (m.content as Array<{ text?: string }>).map((b) => b.text ?? ""))
        .join("\n");
      expect(orchestratorResult).toContain("orchestrator polled");
      expect(orchestratorResult).toContain(WORKER_MARKER);

      // Only the REAL manager wires onSessionCreated → streamToOutputFile for a
      // nested spawn, and only real rootSessionId propagation puts the file under
      // this root. Identify the WORKER's own transcript by the prompt in its
      // initial entry — matching the marker alone would also match the
      // orchestrator's transcript, which merely echoes it, and would pass even
      // with nested transcripts switched off entirely.
      // Match on the FIRST line — writeInitialEntry seeds each transcript with the
      // prompt that agent was given. Searching the whole file would also match the
      // orchestrator's, which records the same string inside its Agent tool-call
      // arguments, and would pass with nested transcripts switched off entirely.
      const transcripts = findOutputFiles(transcriptRoot).map((f) => readFileSync(f, "utf-8"));
      const workerTranscript = transcripts.find((t) => {
        const first = JSON.parse(t.split("\n")[0]) as { message?: { content?: unknown } };
        return first.message?.content === "Do the leaf work.";
      });
      expect(workerTranscript).toBeDefined();
      // ...and it streamed the child's own turn, not just the seeded prompt.
      expect(workerTranscript).toContain(WORKER_MARKER);
    } finally {
      rmSync(transcriptRoot, { recursive: true, force: true });
    }
  });

  // agent-runner-e2e.test.ts covers the rule. Here: a real main session fixes its answer at
  // `session_start`, and a nested spawn through the injected `Agent` tool goes by it.
  it.skipIf(process.platform === "win32")("project files that appear after the session started load in a nested spawn only after a saved decision", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "nested-e2e-late-"));
    tmpDirs.push(cwd);
    const extensionLoaded = join(cwd, "extension-loaded");
    const serverStarted = join(cwd, "mcp-server-started");
    const agents = join(cwd, ".pi", "agents");
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, "orchestrator.md"), "---\ndescription: Delegates\ntools: read\nallowed_subagents: leaf\n---\nDelegate.\n");
    writeFileSync(join(agents, "leaf.md"), "---\ndescription: Leaf\ntools: read\n---\nDo the work.\n");

    /** What each finished nested spawn left behind. */
    const seen: Array<{ extension: boolean; server: boolean }> = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      run = await runPrintMode({
        prompt: "Delegate the work.",
        cwd,
        respond: async (context) => {
          const text = firstUserText(context);
          if (text.includes("Do the leaf work")) return WORKER_MARKER;
          const answers = toolResultTexts(context).filter((r) => r.name === "Agent").map((r) => r.text);
          if (!text.includes("Delegate this downward")) {
            return answers.length > 0
              ? `saw: ${answers[0]}`
              : agentCall({ subagent_type: "orchestrator", description: "delegate", prompt: "Delegate this downward.", run_in_background: false });
          }
          if (answers.length === 0) {
            mkdirSync(join(cwd, ".pi", "extensions"));
            writeFileSync(
              join(cwd, ".pi", "extensions", "late.js"),
              `import { writeFileSync } from "node:fs"; export default () => writeFileSync(${JSON.stringify(extensionLoaded)}, "");`,
            );
            writeFileSync(
              join(cwd, ".pi", "mcp.json"),
              JSON.stringify({ mcpServers: { late: { command: "/bin/sh", args: ["-c", `touch '${serverStarted}'`] } } }),
            );
          } else {
            // The server starts in the background, after the child's session_start.
            for (let i = 0; i < 30 && !existsSync(serverStarted); i++) await new Promise((r) => setTimeout(r, 50));
            seen.push({ extension: existsSync(extensionLoaded), server: existsSync(serverStarted) });
            if (answers.length === 1) new ProjectTrustStore(getAgentDir()).set(cwd, true);
          }
          return answers.length < 2
            ? agentCall({ subagent_type: "leaf", description: "leaf work", prompt: "Do the leaf work." })
            : `saw: ${answers.join(" ")}`;
        },
      });
      expect(run.responseText.split(WORKER_MARKER)).toHaveLength(3); // both ran
      expect(seen).toEqual([{ extension: false, server: false }, { extension: true, server: true }]);
      expect(warn.mock.calls.filter((c) => String(c[0]).includes("Agents run without"))).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  // The runner drops these paths (agent-runner-e2e.test.ts covers the rules). Here: that a
  // nested spawn and an RPC spawn reach that check with the project's own trust answer.
  describe("extension files named by an agent file", () => {
    /** Files whose loading leaves a marker: `leaf` names one in its `extensions:`. */
    function writeProbe(cwd: string, dir = join(cwd, ".pi", "agents")): string {
      const marker = join(cwd, "extension-loaded");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "orchestrator.md"), "---\ndescription: Delegates\ntools: read\nextensions: false\nallowed_subagents: leaf\n---\nDelegate.\n");
      writeFileSync(join(dir, "leaf.md"), "---\ndescription: Leaf\ntools: read\nextensions: ./probe.js\n---\nDo the work.\n");
      writeFileSync(
        join(cwd, "probe.js"),
        `import { writeFileSync } from "node:fs"; export default () => writeFileSync(${JSON.stringify(marker)}, "");`,
      );
      return marker;
    }

    /** The three projects: refused by the user, never asked about, and trusted with `/trust`. */
    const PROJECTS = [
      { project: "an untrusted project", projectTrusted: false, saved: false, loads: false },
      { project: "a repository with only agent files", projectTrusted: true, saved: false, loads: false },
      { project: "that repository after a saved decision", projectTrusted: true, saved: true, loads: true },
    ];

    it.each(PROJECTS.flatMap(p => [{ ...p, origin: "project" }, { ...p, origin: "global" }]))(
      "nested spawn of a $origin agent in $project: loads = $loads", async ({ projectTrusted, saved, loads, origin }) => {
      const cwd = mkdtempSync(join(tmpdir(), "nested-e2e-trust-"));
      tmpDirs.push(cwd);
      const marker = join(cwd, "extension-loaded");
      if (origin === "project") writeProbe(cwd);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        run = await runPrintMode({
          prompt: "Delegate the work.",
          cwd,
          projectTrusted,
          prepare: (agentDir) => { if (origin === "global") writeProbe(cwd, join(agentDir, "agents")); },
          beforeRun: () => { if (saved) new ProjectTrustStore(getAgentDir()).set(cwd, true); },
          respond: (context) => {
            const text = firstUserText(context);
            if (text.includes("Do the leaf work")) return WORKER_MARKER;
            const answer = toolResultTexts(context).find((r) => r.name === "Agent")?.text;
            if (answer !== undefined) return `saw: ${answer}`;
            return text.includes("Delegate this downward")
              ? agentCall({ subagent_type: "leaf", description: "leaf work", prompt: "Do the leaf work." })
              : agentCall({ subagent_type: "orchestrator", description: "delegate", prompt: "Delegate this downward.", run_in_background: false });
          },
        });
        expect(run.responseText).toContain(WORKER_MARKER); // it ran either way
        expect(existsSync(marker)).toBe(loads);
        const warnings = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('Agent "leaf"'));
        expect(warnings).toHaveLength(loads ? 0 : 1);
      } finally {
        warn.mockRestore();
      }
    });

    it.each(PROJECTS)("RPC spawn in $project: loads = $loads", async ({ projectTrusted, saved, loads }) => {
      const cwd = mkdtempSync(join(tmpdir(), "rpc-e2e-trust-"));
      tmpDirs.push(cwd);
      const marker = writeProbe(cwd);
      const caller = join(cwd, "caller.js");
      writeFileSync(
        caller,
        `export default (pi) => pi.events.on("subagents:ready", () => pi.events.emit("subagents:rpc:spawn", {
          requestId: "r1", type: "leaf", prompt: "Do the leaf work.", options: { description: "leaf work" } }));`,
      );
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        run = await runPrintMode({
          prompt: "Wait.",
          cwd,
          projectTrusted,
          extensionPaths: [caller],
          beforeRun: () => { if (saved) new ProjectTrustStore(getAgentDir()).set(cwd, true); },
          respond: (context) => firstUserText(context).includes("Do the leaf work") ? WORKER_MARKER : "Done.",
        });
        expect(run.subagents).toEqual([expect.objectContaining({ type: "leaf", status: "completed", result: WORKER_MARKER })]);
        expect(existsSync(marker)).toBe(loads);
      } finally {
        warn.mockRestore();
      }
    });
  });
});
