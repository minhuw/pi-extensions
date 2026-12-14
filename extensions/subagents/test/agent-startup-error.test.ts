/**
 * agent-startup-error.test.ts — a spawn that never starts must fail the tool
 * call, not return a message (#179).
 *
 * The assertion is `rejects`, and that is the whole point: the tool reports
 * failure by throwing, which pi turns into `isError: true`. A returned
 * diagnostic reaches the parent model as a subagent that ran and reported
 * this — and the model retries the same doomed call.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/worktree.js", async () => {
  const actual = await vi.importActual<typeof import("../src/worktree.js")>("../src/worktree.js");
  return { ...actual, createWorktree: vi.fn(() => undefined) };
});

import subagentsExtension from "../src/index.js";
import { ctx as baseCtx, makePi } from "./helpers/boot-extension.js";

function boot() {
  const { pi, tools } = makePi();
  subagentsExtension(pi);
  return tools;
}

let cwd: string;
let originalCwd: string;
let originalAgentDir: string | undefined;
let originalHome: string | undefined;

const ctx = () => baseCtx({ mode: undefined, cwd });

describe("Agent startup failures fail the tool call (#179)", () => {
  beforeEach(() => {
    originalCwd = process.cwd();
    cwd = mkdtempSync(join(tmpdir(), "startup-error-"));
    process.chdir(cwd);
    originalAgentDir = process.env.PI_CODING_AGENT_DIR;
    originalHome = process.env.HOME;
    process.env.PI_CODING_AGENT_DIR = join(cwd, "agent-dir");
    process.env.HOME = cwd;
  });

  afterEach(() => {
  delete (globalThis as any)[Symbol.for("pi-subagents:host")];
    process.chdir(originalCwd);
    if (originalAgentDir == null) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    if (originalHome == null) delete process.env.HOME;
    else process.env.HOME = originalHome;
    rmSync(cwd, { recursive: true, force: true });
  });

  for (const background of [false, true]) {
    it(`rejects instead of returning the diagnostic (run_in_background: ${background})`, async () => {
      const tools = boot();

      await expect(
        tools.get("Agent").execute(
          "tc-1",
          {
            prompt: "do it",
            description: "worktree probe",
            subagent_type: "worker",
            isolation: "worktree",
            run_in_background: background,
          },
          undefined, undefined, ctx(),
        ),
      ).rejects.toThrow('Cannot run with isolation: "worktree"');
    });
  }
});
