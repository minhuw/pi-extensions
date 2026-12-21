import { expect, it, vi } from "vitest";
import { fauxAssistantMessage, type FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import type { AgentSession, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { sessionModes } from "../../session-modes.ts";
import selfdriveExtension, { runtime as selfdriveRuntime, timing } from "../../selfdrive/index.ts";
import { createGoalTestEnv } from "./support/session.ts";

const selfdriveOn = (session: AgentSession) => sessionModes().modes.get(session.sessionManager.getSessionId())?.has("selfdrive") === true;
/** Per kickoff on the branch, the text of the assistant message that follows it. */
const kickoffAnswers = (session: AgentSession) => {
 const branch = session.sessionManager.getBranch();
 return branch.flatMap((entry, i) => {
  if (entry.type !== "custom_message" || entry.customType !== "selfdrive" || (entry.details as { kind?: string }).kind !== "start") return [];
  const answer = branch.slice(i).find(e => e.type === "message" && e.message.role === "assistant");
  return [answer?.type === "message" && answer.message.role === "assistant" ? answer.message.content.map(part => part.type === "text" ? part.text : "").join("") : undefined];
 });
};

it("coordinates real Goal and Selfdrive sessions at the activation boundary", async () => {
 const env = await createGoalTestEnv("pi-goal-boundary-");
 const oldAwake = selfdriveRuntime.keepAwake;
 const oldTiming = { ...timing };
 selfdriveRuntime.keepAwake = () => ({ kill() {} });
 timing.startMs = 60_000;
 const noop = () => {};
 const notes: string[] = [];
 const ui = { confirm: async () => true, notify: (message: string) => notes.push(message), setStatus: noop, setWidget: noop, setWorkingMessage: noop, setWorkingVisible: noop, setWorkingIndicator: noop, setHiddenThinkingLabel: noop } as unknown as ExtensionUIContext;
 try {
  async function start() {
   const { session, faux, errors } = await env.createSession({
    api: `goal-boundary-${env.sessionCount}`,
    extraExtensions: [selfdriveExtension],
    uiContext: ui,
   });
   faux.setResponses(Array.from({ length: 50 }, () => fauxAssistantMessage("ok")));
   const goal = () => session.sessionManager.getBranch().findLast(e => e.type === "custom" && e.customType === "goal-state");
   return { session, faux, errors, goal };
  }
  const a = await start();
  const b = await start();
  await a.session.prompt("/selfdrive on");
  await a.session.waitForIdle();
  await a.session.prompt("/goal blocked objective");
  expect(notes.at(-1)).toContain("Turn off Selfdrive before starting Goal");
  expect(a.goal()).toBeUndefined();
  await b.session.prompt("/goal independent objective");
  await b.session.waitForIdle();
  expect(b.goal()).toMatchObject({ data: { objective: "independent objective" } });
  await a.session.prompt("/selfdrive off");
  await a.session.waitForIdle();
  // Keep the Goal turn in flight until the Selfdrive activation aborts it.
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  a.faux.setResponses([(_context, options) => new Promise(resolve => { entered(); options?.signal?.addEventListener("abort", () => resolve(fauxAssistantMessage("", { stopReason: "aborted" })), { once: true }); }), ...Array.from({ length: 50 }, () => fauxAssistantMessage("driving"))]);
  const kickoffsBefore = kickoffAnswers(a.session).length;
  await a.session.prompt("/goal active objective");
  await started;
  await a.session.prompt("/selfdrive on");
  await vi.waitFor(() => expect(kickoffAnswers(a.session).slice(kickoffsBefore)).toEqual(["driving"]));
  await a.session.waitForIdle();
  expect(a.goal()).toMatchObject({ data: { state: "paused", objective: "active objective" } });
  expect(selfdriveOn(a.session)).toBe(true);
  await a.session.prompt("/goal resume");
  expect(notes.at(-1)).toContain("Turn off Selfdrive before resuming Goal");
  await a.session.prompt("/selfdrive off");
  await a.session.waitForIdle();
  expect(a.goal()).toMatchObject({ data: { state: "paused" } });
  expect(a.errors).toEqual([]);
  expect(b.errors).toEqual([]);
 } finally {
  try {
   await env.dispose();
  } finally {
   selfdriveRuntime.keepAwake = oldAwake;
   Object.assign(timing, oldTiming);
  }
 }
}, 10000);

it("keeps Selfdrive on when it aborts a Goal turn before its first request", async () => {
 const env = await createGoalTestEnv("pi-goal-boundary-");
 const oldAwake = selfdriveRuntime.keepAwake;
 selfdriveRuntime.keepAwake = () => ({ kill() {} });
 const noop = () => {};
 const ui = { confirm: async () => true, notify: noop, setStatus: noop } as unknown as ExtensionUIContext;
 let entered!: () => void, release!: () => void;
 const started = new Promise<void>(resolve => { entered = resolve; });
 const gate = new Promise<void>(resolve => { release = resolve; });
 try {
  const a = await env.createSession({
   api: "goal-boundary-starting",
   // Holds the Goal turn after Goal took it and before Pi has an abort signal for it.
   extraExtensions: [pi => { pi.on("before_agent_start", async () => { entered(); await gate; }); }, selfdriveExtension],
   uiContext: ui,
  });
  a.faux.setResponses(Array.from({ length: 50 }, (): FauxResponseStep => (_context, options) => fauxAssistantMessage(options?.signal?.aborted ? "" : "driving", { stopReason: options?.signal?.aborted ? "aborted" : "stop" })));
  await a.session.prompt("/goal active objective");
  await started;
  await a.session.prompt("/selfdrive on");
  release();
  await vi.waitFor(() => expect(kickoffAnswers(a.session)).toEqual(["driving"]));
  await a.session.waitForIdle();
  expect(a.session.sessionManager.getBranch().findLast(e => e.type === "custom" && e.customType === "goal-state")).toMatchObject({ data: { state: "paused" } });
  expect(selfdriveOn(a.session)).toBe(true);
  expect(a.errors).toEqual([]);
 } finally {
  release();
  try {
   await env.dispose();
  } finally {
   selfdriveRuntime.keepAwake = oldAwake;
  }
 }
}, 10000);
