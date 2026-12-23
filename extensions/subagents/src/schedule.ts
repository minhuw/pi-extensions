/**
 * schedule.ts — `SubagentScheduler`: timer-driven dispatcher of scheduled subagents.
 *
 * Mirrors the engine shape of pi-cron-schedule/src/scheduler.ts:
 *   - two-Map split (jobs = croner Cron, intervals = setInterval/setTimeout)
 *   - addJob/removeJob/updateJob/scheduleJob/unscheduleJob/executeJob
 *   - static parsers for cron / "+10m" / "5m" / ISO formats
 *
 * Differences vs pi-cron-schedule:
 *   - Persistence is via ScheduleStore (PID-locked, session-scoped, atomic).
 *   - `executeJob` calls `manager.spawn(..., { bypassQueue: true })` instead
 *     of dispatching a user message — schedule fires bypass maxConcurrent so
 *     a 5-minute interval can't be deferred behind 4 long-running agents.
 *   - Result delivery is implicit: spawn → background completion → existing
 *     `subagent-notification` path. No new delivery code.
 *   - Jobs already in the store at `start` fire only in a project the user
 *     explicitly trusts (project-trust.ts): the file may come with a repository.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Cron } from "croner";
import { nanoid } from "nanoid";
import type { AgentManager } from "./agent-manager.js";
import { getAgentConfig } from "./agent-types.js";
import { normalizeMaxTurns } from "./agent-runner.js";
import { resolveSpawnType } from "./agent-types.js";
import { isWorkerSlotFiller, MODEL_OVERRIDE_ERROR } from "./invocation-config.js";
import { trustsProject } from "./project-trust.js";
import { resolveSpawnModel } from "./spawn-model.js";
import { modelSupportsServiceTier } from "./service-tier.js";
import type { ScheduleStore } from "./schedule-store.js";
import type { IsolationMode, ScheduledSubagent, ServiceTierInput, SubagentType, ThinkingLevel } from "./types.js";

/** Maximum delay accepted by Node's 32-bit signed timer API (~24.85 days). */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/** Event emitted on `pi.events` for cross-extension consumers. */
export type ScheduleChangeEvent =
  | { type: "added"; job: ScheduledSubagent }
  | { type: "removed"; jobId: string }
  | { type: "updated"; job: ScheduledSubagent }
  | { type: "fired"; jobId: string; agentId: string; name: string }
  | { type: "error"; jobId: string; error: string };

/** Params accepted at job creation — ID, timestamps, and state are derived. */
export interface NewJobInput {
  name: string;
  description: string;
  schedule: string;
  subagent_type: SubagentType;
  prompt: string;
  model?: string;
  thinking?: ThinkingLevel;
  service_tier?: ServiceTierInput;
  max_turns?: number;
  isolated?: boolean;
  isolation?: IsolationMode;
}

const jobCount = (n: number) => (n === 1 ? "1 scheduled job" : `${n} scheduled jobs`);

export class SubagentScheduler {
  private jobs = new Map<string, Cron>();
  private intervals = new Map<string, NodeJS.Timeout>();
  private store: ScheduleStore | undefined;
  private pi: ExtensionAPI | undefined;
  private ctx: ExtensionContext | undefined;
  private manager: AgentManager | undefined;
  /** Enabled jobs that `start` left unarmed for want of trust. They stay in the store. */
  private held = new Set<string>();

  /** `reloadAgents` loads the agent files again, as the Agent tool does before it resolves a type. */
  constructor(private readonly reloadAgents: () => void = () => {}) {}

  /**
   * Start the scheduler: bind to a session's store and arm its enabled jobs, or hold
   * them all when the user does not explicitly trust the project they are stored in.
   */
  start(pi: ExtensionAPI, ctx: ExtensionContext, manager: AgentManager, store: ScheduleStore): void {
    this.pi = pi;
    this.ctx = ctx;
    this.manager = manager;
    this.store = store;

    const jobs = store.list().filter(job => job.enabled);
    // They may be the user's own: Pi does not ask about a project that holds nothing else.
    const notice = `Not running the ${jobCount(jobs.length)} waiting in ${store.filePath}, even if you created ${jobs.length === 1 ? "it" : "them"} yourself`;
    if (jobs.length > 0 && !trustsProject(ctx, ctx.cwd, notice)) {
      this.held = new Set(jobs.map(job => job.id));
      this.showHeld();
    }
    for (const job of jobs) this.scheduleJob(job);
  }

  /** Stop all timers; drop refs. Safe to call repeatedly. */
  stop(): void {
    for (const cron of this.jobs.values()) cron.stop();
    this.jobs.clear();
    for (const t of this.intervals.values()) clearTimeout(t);
    this.intervals.clear();
    if (this.held.size > 0) {
      this.held.clear();
      this.showHeld();
    }
    this.store = undefined;
    this.pi = undefined;
    this.ctx = undefined;
    this.manager = undefined;
  }

  /** True if start() has bound a store and the scheduler is active. */
  isActive(): boolean {
    return this.store !== undefined;
  }

  list(): ScheduledSubagent[] {
    return this.store?.list() ?? [];
  }

  /** Whether a job stored before this session does not fire, because the project is not explicitly trusted. */
  isHeld(jobId: string): boolean {
    return this.held.has(jobId);
  }

  /** Keep held jobs in the footer: Pi draws the history of a session opened at startup below the notice. */
  private showHeld(): void {
    if (!this.ctx?.hasUI) return;
    const n = this.held.size;
    this.ctx.ui.setStatus("subagents-schedules", n > 0 ? `${jobCount(n)} paused · project not trusted (/trust)` : undefined);
  }

  /**
   * Build a `ScheduledSubagent` from user input. Validates the schedule
   * format and tags `scheduleType`. Throws on invalid input.
   */
  buildJob(input: NewJobInput): ScheduledSubagent {
    const detected = SubagentScheduler.detectSchedule(input.schedule);
    return {
      id: nanoid(10),
      name: input.name,
      description: input.description,
      schedule: detected.normalized,
      scheduleType: detected.type,
      intervalMs: detected.intervalMs,
      subagent_type: input.subagent_type,
      prompt: input.prompt,
      model: input.model,
      thinking: input.thinking,
      service_tier: input.service_tier,
      max_turns: input.max_turns,
      isolated: input.isolated,
      isolation: input.isolation,
      enabled: true,
      createdAt: new Date().toISOString(),
      runCount: 0,
    };
  }

  /** Add a job, persist, and arm if enabled. Returns the stored job. */
  addJob(input: NewJobInput): ScheduledSubagent {
    const store = this.requireStore();
    if (store.hasName(input.name)) {
      throw new Error(`A scheduled job named "${input.name}" already exists.`);
    }
    const job = this.buildJob(input);
    store.add(job);
    if (job.enabled) this.scheduleJob(job);
    this.emit({ type: "added", job });
    return job;
  }

  removeJob(id: string): boolean {
    const store = this.requireStore();
    if (!store.get(id)) return false;
    this.unscheduleJob(id);
    const ok = store.remove(id);
    if (ok) this.emit({ type: "removed", jobId: id });
    if (this.held.delete(id)) this.showHeld();
    return ok;
  }

  /** Toggle / mutate a job. Re-arms based on the new `enabled` state. */
  updateJob(id: string, patch: Partial<ScheduledSubagent>): ScheduledSubagent | undefined {
    const store = this.requireStore();
    const updated = store.update(id, patch);
    if (!updated) return undefined;
    this.unscheduleJob(id);
    if (updated.enabled) this.scheduleJob(updated);
    this.emit({ type: "updated", job: updated });
    return updated;
  }

  /** Next-run time as ISO, or undefined if not currently armed. */
  getNextRun(jobId: string): string | undefined {
    const cron = this.jobs.get(jobId);
    if (cron) return cron.nextRun()?.toISOString();
    const job = this.store?.get(jobId);
    if (!job?.enabled || this.isHeld(jobId)) return undefined;
    if (job.scheduleType === "once") return job.schedule;
    if (job.scheduleType === "interval" && typeof job.intervalMs === "number" && Number.isFinite(job.intervalMs) && job.intervalMs > 0) {
      // Before the first fire there's no `lastRun`, so fall back to "now" —
      // accurate at create time (the timer was just armed) and within
      // intervalMs of correct in any pre-first-fire view.
      const base = job.lastRun ? new Date(job.lastRun).getTime() : Date.now();
      return new Date(base + job.intervalMs).toISOString();
    }
    return undefined;
  }

  // ── Scheduling primitives ────────────────────────────────────────────

  private scheduleJob(job: ScheduledSubagent): void {
    const store = this.store;
    if (!store || this.isHeld(job.id)) return;
    this.unscheduleJob(job.id);
    try {
      if (job.scheduleType === "interval") {
        const intervalMs = job.intervalMs;
        if (typeof intervalMs !== "number" || !Number.isFinite(intervalMs) || intervalMs <= 0) {
          this.persist(job.id, { enabled: false, lastStatus: "error" });
          this.emit({
            type: "error",
            jobId: job.id,
            error: `Invalid interval ${String(intervalMs)}ms: must be a positive number.`,
          });
          return;
        }
        this.scheduleInterval(job.id, intervalMs);
      } else if (job.scheduleType === "once") {
        const target = new Date(job.schedule).getTime();
        const delay = target - Date.now();
        if (delay > 0) {
          this.scheduleTimeoutAt(job.id, target, () => {
            this.executeJob(job.id);
            // Auto-disable one-shots after they fire (mirrors pi-cron-schedule)
            const updated = this.persist(job.id, { enabled: false });
            if (updated) this.emit({ type: "updated", job: updated });
          });
        } else {
          // Past timestamp — disable, mark error, never fire
          store.update(job.id, { enabled: false, lastStatus: "error" });
          this.emit({ type: "error", jobId: job.id, error: `Scheduled time ${job.schedule} is in the past` });
        }
      } else {
        const cron = new Cron(job.schedule, () => this.executeJob(job.id));
        this.jobs.set(job.id, cron);
      }
    } catch (err) {
      this.emit({ type: "error", jobId: job.id, error: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * Arm a one-shot timer for an absolute epoch target, chaining intermediate
   * `MAX_TIMEOUT_MS` hops so delays > 2^31-1 ms never overflow Node's 32-bit
   * signed timer limit into an immediate 1ms firing.
   */
  private scheduleTimeoutAt(jobId: string, targetMs: number, onFire: () => void): void {
    const remaining = targetMs - Date.now();
    if (remaining <= 0) {
      this.intervals.delete(jobId);
      onFire();
      return;
    }
    const step = Math.min(remaining, MAX_TIMEOUT_MS);
    const t = setTimeout(() => {
      // Guard against stale callbacks if the job was unscheduled, re-armed, or stopped.
      if (this.intervals.get(jobId) !== t) return;
      const left = targetMs - Date.now();
      if (left > 0) {
        this.scheduleTimeoutAt(jobId, targetMs, onFire);
        return;
      }
      this.intervals.delete(jobId);
      onFire();
    }, step);
    this.intervals.set(jobId, t);
  }

  /**
   * Arm a repeating interval via chained `scheduleTimeoutAt` hops so intervals
   * exceeding `MAX_TIMEOUT_MS` never overflow `setInterval`'s 32-bit limit.
   */
  private scheduleInterval(jobId: string, intervalMs: number): void {
    const armNext = () => {
      const targetMs = Date.now() + intervalMs;
      this.scheduleTimeoutAt(jobId, targetMs, () => {
        if (!this.store || !this.store.get(jobId)?.enabled) return;
        armNext();
        this.executeJob(jobId);
      });
    };
    armNext();
  }

  private unscheduleJob(id: string): void {
    const cron = this.jobs.get(id);
    if (cron) {
      cron.stop();
      this.jobs.delete(id);
    }
    const t = this.intervals.get(id);
    if (t) {
      clearTimeout(t);
      clearInterval(t);
      this.intervals.delete(id);
    }
  }

  /**
   * Fire a job: persist running state, spawn (bypassing the concurrency
   * queue), persist completion. Fire-and-forget: the timer tick returns
   * immediately so other jobs keep firing.
   */
  private executeJob(id: string): void {
    const store = this.store;
    const pi = this.pi;
    const ctx = this.ctx;
    const manager = this.manager;
    if (!store || !pi || !ctx || !manager) return;
    const job = store.get(id);
    if (!job?.enabled) return;

    this.persist(id, { lastStatus: "running" });

    let agentId: string;
    try {
      // Re-resolve at fire time, after a reload: an agent file can be gone since the
      // last one, and a package's agents go when its project stops being trusted. The
      // catch below turns this into lastStatus: "error" plus an error event, like any
      // other fire-time failure.
      this.reloadAgents();
      const dispatch = resolveSpawnType(job.subagent_type);
      if (!dispatch.ok) throw new Error(dispatch.message);
      // Jobs stored before model overrides were removed may still name one.
      if (job.model !== undefined) throw new Error(MODEL_OVERRIDE_ERROR);
      if ("worker_slot" in job && !isWorkerSlotFiller(job.worker_slot)) throw new Error("Scheduled jobs cannot select a worker_slot.");
      // Resolve model and apply scope at fire time — settings, registry and
      // bindings may all have changed since the job was created (auth added or
      // removed, enabledModels narrowed). The shared spawn resolver applies the
      // same precedence and scope policy as every other spawn; a binding refusal
      // or scope error throws into the catch below and records the job as error.
      const sessionId = ctx.sessionManager?.getSessionId?.();
      const config = getAgentConfig(dispatch.type, sessionId);
      const modelResolution = resolveSpawnModel({
        agentType: dispatch.type,
        sessionId,
        config: { model: config?.model, displayName: config?.displayName },
        parentModel: ctx.model,
        modelRegistry: ctx.modelRegistry,
        cwd: ctx.cwd,
      });
      if (!modelResolution.ok) throw new Error(modelResolution.message);
      const resolvedModel = modelResolution.model;
      const scopeVerdict = modelResolution.scope;
      if (scopeVerdict.kind === "error") throw new Error(scopeVerdict.message);
      if (scopeVerdict.kind === "warn") ctx.ui?.notify(scopeVerdict.message, "warning");
      const effectiveThinking = modelResolution.foremanThinking ?? config?.thinking ?? job.thinking;
      let effectiveServiceTier = config?.serviceTier ?? job.service_tier;
      if (effectiveServiceTier && resolvedModel && !modelSupportsServiceTier(resolvedModel)) effectiveServiceTier = undefined;

      agentId = manager.spawn(pi, ctx, dispatch.type, job.prompt, {
        description: job.description,
        isBackground: true,
        bypassQueue: true,
        model: resolvedModel,
        maxTurns: config?.maxTurns ?? job.max_turns,
        isolated: job.isolated,
        thinkingLevel: effectiveThinking,
        foremanThinking: modelResolution.foremanThinking,
        serviceTier: effectiveServiceTier,
        isolation: job.isolation,
        // A scheduled run has no tool call to build this, so without it the
        // conversation viewer shows nothing about how the job was configured.
        // The model is left out on purpose: agent-manager fills in the effective
        // one when the session reports it, and naming the pre-session pick here
        // would only be right until then.
        invocation: {
          thinking: effectiveThinking,
          serviceTier: effectiveServiceTier,
          // Normalized like the Agent tool's own snapshot: `0` means unlimited,
          // and rendering it as "max turns: 0" would read as a limit of none.
          maxTurns: normalizeMaxTurns(config?.maxTurns ?? job.max_turns),
          isolated: job.isolated,
          runInBackground: true,
          isolation: job.isolation,
        },
        rootSessionId: sessionId,
      });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.persist(id, { lastRun: new Date().toISOString(), lastStatus: "error" });
      this.emit({ type: "error", jobId: id, error });
      return;
    }

    this.emit({ type: "fired", jobId: id, agentId, name: job.name });

    const finalize = (status: "success" | "error") => {
      const next = this.getNextRun(id);
      const current = store.get(id);
      this.persist(id, {
        lastRun: new Date().toISOString(),
        lastStatus: status,
        runCount: (current?.runCount ?? 0) + 1,
        nextRun: next,
      });
    };

    // AgentManager's promise resolves either way (its .catch returns ""), so we
    // can't infer success/failure from the promise — read record.status instead.
    // Terminal states: completed/steered = success; error/aborted/stopped = error.
    // awaitStartup first: with isolation: "worktree" the run promise only exists
    // once the repo copy is made, and a failed copy rejects here.
    manager.awaitStartup(agentId)
      .then(() => manager.getRecord(agentId)?.promise)
      .then(() => {
        const r = manager.getRecord(agentId);
        const failed = r?.status === "error" || r?.status === "aborted" || r?.status === "stopped";
        finalize(failed ? "error" : "success");
      })
      .catch(() => finalize("error"));
  }

  /**
   * Fire-time bookkeeping. A failed persist (e.g. the store lock is held by
   * another process) becomes an error event rather than a throw out of a timer
   * tick; the run itself is unaffected.
   */
  private persist(id: string, patch: Partial<ScheduledSubagent>): ScheduledSubagent | undefined {
    try {
      return this.store?.update(id, patch);
    } catch (err) {
      this.emit({ type: "error", jobId: id, error: err instanceof Error ? err.message : String(err) });
      return undefined;
    }
  }

  private emit(event: ScheduleChangeEvent): void {
    if (this.pi) this.pi.events.emit("subagents:scheduled", event);
  }

  private requireStore(): ScheduleStore {
    if (!this.store) throw new Error("Scheduler not started — no active session.");
    return this.store;
  }

  // ── Format detection / parsers (statics — pure) ──────────────────────

  /**
   * Sniff a schedule string and tag its type. Throws on invalid input.
   * Order matters: relative ("+10m") and interval ("5m") both match digit+unit;
   * relative requires the leading "+" to disambiguate.
   */
  static detectSchedule(s: string): { type: "cron" | "once" | "interval"; intervalMs?: number; normalized: string } {
    const trimmed = s.trim();
    // "+10m" — relative one-shot
    const rel = SubagentScheduler.parseRelativeTime(trimmed);
    if (rel !== null) return { type: "once", normalized: rel };
    // "5m" — interval
    const ivl = SubagentScheduler.parseInterval(trimmed);
    if (ivl !== null) return { type: "interval", intervalMs: ivl, normalized: trimmed };
    // ISO timestamp — one-shot. Reject past timestamps upfront so we never
    // create a dead-on-arrival record (scheduleJob's safety net still catches
    // micro-races and stale records reloaded from disk).
    if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) {
      const d = new Date(trimmed);
      if (!Number.isNaN(d.getTime())) {
        if (d.getTime() <= Date.now()) {
          throw new Error(`Scheduled time ${d.toISOString()} is in the past.`);
        }
        return { type: "once", normalized: d.toISOString() };
      }
    }
    // Cron — 6-field
    const cronCheck = SubagentScheduler.validateCronExpression(trimmed);
    if (cronCheck.valid) return { type: "cron", normalized: trimmed };
    throw new Error(
      `Invalid schedule "${s}". Use 6-field cron (e.g. "0 0 9 * * 1" — 9am every Monday), interval ("5m"/"1h"), or one-shot ("+10m" / ISO).`
    );
  }

  /** 6-field cron — 'second minute hour dom month dow'. */
  static validateCronExpression(expr: string): { valid: boolean; error?: string } {
    const trimmed = expr.trim();
    const fields = trimmed.split(/\s+/);
    if (fields.length !== 6) {
      return {
        valid: false,
        error: `Cron must have 6 fields (second minute hour dom month dow), got ${fields.length}. Example: "0 0 9 * * 1" for 9am every Monday.`,
      };
    }
    let cron: Cron | undefined;
    try {
      // Croner validates by construction; keep paused without a callback and
      // stop in finally so validation never leaks a live timer handle.
      cron = new Cron(trimmed, { paused: true });
      return { valid: true };
    } catch (e) {
      return { valid: false, error: e instanceof Error ? e.message : "Invalid cron expression" };
    } finally {
      cron?.stop();
    }
  }

  /** "+10s"/"+5m"/"+1h"/"+2d" → ISO timestamp. Non-positive durations return null. */
  static parseRelativeTime(s: string): string | null {
    const m = s.match(/^\+(\d+)(s|m|h|d)$/);
    if (!m) return null;
    const ms = parseInt(m[1], 10) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "s" | "m" | "h" | "d"];
    if (!Number.isFinite(ms) || ms <= 0) return null;
    const target = new Date(Date.now() + ms);
    if (Number.isNaN(target.getTime())) return null;
    return target.toISOString();
  }

  /** "10s"/"5m"/"1h"/"2d" → milliseconds. Non-positive intervals return null. */
  static parseInterval(s: string): number | null {
    const m = s.match(/^(\d+)(s|m|h|d)$/);
    if (!m) return null;
    const ms = parseInt(m[1], 10) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "s" | "m" | "h" | "d"];
    if (!Number.isSafeInteger(ms) || ms <= 0) return null;
    return ms;
  }
}
