import { expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { createNotifier, type Notifier } from "../../processes/src/notify.ts";
import { sharedState, withUserStop } from "../../processes/src/state.ts";
import { info } from "../../processes/tests/facade/fakes.ts";
import { createGoalTestEnv, nextSettled } from "./support/session.ts";

it("wakes a real Pi run on the exits the Processes notifier reports, including a user stop and a restarted run", async () => {
 const env = await createGoalTestEnv("pi-goal-processes-");
 let notifier: Notifier | undefined;
 try {
  const { faux, session, errors } = await env.createSession({ api: "goal-processes", extraExtensions: [pi => { pi.on("session_start", (_event, ctx) => { notifier = createNotifier(pi, ctx, ctx.sessionManager.getSessionId()); }); }] });
  const owner = session.sessionManager.getSessionId();
  const goalState = () => { const entry = session.sessionManager.getBranch().findLast(e => e.type === "custom" && e.customType === "goal-state"); return entry?.type === "custom" ? entry.data : undefined; };
  const run = async (responses: FauxResponseStep[], trigger: () => unknown) => { faux.setResponses(responses); const settled = nextSettled(session); await trigger(); await settled; };
  const wait = (reason: string) => [fauxAssistantMessage([fauxToolCall("goal_update", { state: "waiting", reason, processIds: ["p_1"] })]), fauxAssistantMessage("Waiting.")];

  await run(wait("first exit"), () => session.prompt("/goal ship the build"));
  await run([fauxAssistantMessage("Noted.")], () => notifier!.handle({ type: "ready", via: "port", process: info({ owner, status: "ready", readyAt: 1_500 }) }));
  expect(goalState()).toMatchObject({ state: "waiting", reason: "first exit" });

  // The user's stop starts no turn by itself; the wait it ends, reported in the same batch, does.
  const stopped = info({ owner, status: "stopped", signal: "SIGTERM", endedAt: 2_000 });
  sharedState().waits.set("w_1", owner);
  await run(wait("second exit"), () => withUserStop("p_1", async () => {
   notifier!.handle({ type: "exit", requested: true, tail: [], process: stopped });
   notifier!.handle({ type: "wait_done", waitId: "w_1", until: "exit", outcome: "satisfied", tail: [], process: stopped });
  }));
  expect(goalState()).toMatchObject({ state: "waiting", reason: "second exit" });

  await run([fauxAssistantMessage([fauxToolCall("goal_update", { state: "completed", reason: "Build finished" })]), fauxAssistantMessage("Done.")],
   () => notifier!.handle({ type: "exit", requested: false, tail: ["built"], process: info({ owner, status: "exited", exitCode: 0, startedAt: 3_000, endedAt: 4_000, restarts: 1 }) }));
  expect(goalState()).toMatchObject({ state: "completed", reason: "Build finished" });
  expect(errors).toEqual([]);
 } finally {
  notifier?.dispose();
  await env.dispose();
 }
}, 10000);
