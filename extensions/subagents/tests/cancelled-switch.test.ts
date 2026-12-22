/**
 * A session switch that is announced but does not happen: pi emits
 * session_before_switch before it knows the outcome, and only session_shutdown
 * says that the session is over. Driven through the booted extension.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn() };
});

import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { ctx, type Hermetic, hermeticDir, makePi, textOf } from "../test/helpers/boot-extension.js";

const INTERVAL_MS = 5 * 60_000;

let hermetic: Hermetic;

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(runAgent).mockReset().mockResolvedValue({
    responseText: "done",
    session: { dispose: vi.fn() } as any,
    aborted: false,
    steered: false,
  });
  hermetic = hermeticDir({ settings: { schedulingEnabled: true, outputTranscript: false } });
});

afterEach(() => {
  vi.useRealTimers();
  hermetic.restore();
});

it("keeps firing a schedule after session_before_switch and stops it at session_shutdown", async () => {
  const { pi, tools, lifecycle } = makePi();
  subagentsExtension(pi);
  const context = ctx();
  await lifecycle.get("session_start")({}, context);
  const reply = await tools.get("Agent").execute(
    "tc-sched",
    { prompt: "sweep", description: "sweep", schedule: "5m", subagent_type: "worker" },
    undefined,
    undefined,
    context,
  );
  expect(textOf(reply)).toContain("Scheduled");

  await lifecycle.get("session_before_switch")({ type: "session_before_switch", reason: "resume" }, context);
  await vi.advanceTimersByTimeAsync(INTERVAL_MS);
  expect(runAgent).toHaveBeenCalledTimes(1);
  expect(vi.mocked(runAgent).mock.lastCall![2]).toBe("sweep");

  await lifecycle.get("session_shutdown")({ type: "session_shutdown", reason: "resume" }, context);
  await vi.advanceTimersByTimeAsync(3 * INTERVAL_MS);
  expect(runAgent).toHaveBeenCalledTimes(1);
});
