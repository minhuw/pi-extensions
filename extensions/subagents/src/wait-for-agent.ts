/**
 * wait-for-agent.ts — shared blocking wait ladder for `get_subagent_result(wait: true)`,
 * used by both the top-level and nested surfaces.
 *
 * Cancellation stops only the caller's wait: the background agent keeps running
 * and its result stays unconsumed so its completion notification can still be
 * delivered. Queued records have no promise yet (it's created when the queue
 * starts them), and isolated worktree agents also have a gap after leaving the
 * queue where `status === "running"` while `record.promise` is still unset until
 * `createWorktree` finishes — wait through both before awaiting `record.promise`.
 */
import { abortable } from "./abortable.js";
import { NOTIFICATION_HOLD_MS } from "./completion-outbox.js";
import type { AgentRecord } from "./types.js";

// A queued result wait must observe completion before its held notification
// can fire, so successful waits can still suppress that redundant nudge.
export const QUEUE_WAIT_POLL_MS = Math.floor(NOTIFICATION_HOLD_MS / 4);

/** Minimal manager surface needed to wait for an agent's async startup. */
export interface StartupWaiter {
  /** Resolves once the spawned agent is running; rejects on a startup failure. */
  awaitStartup(id: string): Promise<void>;
}

/** Adapt a manager to the startup-waiter surface without naming its method at the call site. */
export function startupWaiterFor(manager: StartupWaiter): StartupWaiter {
  return { awaitStartup: (id) => manager.awaitStartup(id) };
}

/** Wait for a spawned agent's startup, preserving the manager's rejection on failure. */
export function awaitAgentStartup(manager: StartupWaiter, id: string): Promise<void> {
  return manager.awaitStartup(id);
}

export interface WaitForAgentResult {
  /** Startup failure message, unless the caller aborted while waiting. */
  startupError?: string;
}

/**
 * Block until `record` leaves the queue, finishes async startup, and settles its
 * run promise, aborting only the wait when `signal` fires. A startup failure is
 * returned as `startupError` (callers decide how to surface it) rather than thrown,
 * unless the caller aborted first.
 */
export async function waitForAgent(
  record: AgentRecord,
  managerOrStartup: StartupWaiter | ((id: string) => Promise<void>),
  signal?: AbortSignal,
  pollMs: number = QUEUE_WAIT_POLL_MS,
): Promise<WaitForAgentResult> {
  const awaitStartup = typeof managerOrStartup === "function"
    ? managerOrStartup
    : (id: string) => managerOrStartup.awaitStartup(id);
  let startupError: string | undefined;

  while (record.status === "queued") {
    await abortable(
      record.startGate ?? new Promise<void>((resolve) => setTimeout(resolve, pollMs)),
      signal,
    );
  }
  if (record.status === "running" && !record.promise) {
    try {
      await abortable(awaitStartup(record.id), signal);
    } catch (err) {
      if (signal?.aborted) throw signal.reason;
      startupError = err instanceof Error ? err.message : String(err);
    }
  }
  if (record.promise) await abortable(record.promise, signal);

  return { startupError };
}
