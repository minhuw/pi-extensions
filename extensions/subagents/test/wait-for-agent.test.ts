import { describe, expect, it, vi } from "vitest";
import type { AgentRecord } from "../src/types.js";
import { waitForAgent } from "../src/wait-for-agent.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function record(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return { id: "agent-1", status: "queued", ...overrides } as AgentRecord;
}

describe("waitForAgent", () => {
  it("walks queued -> startup -> promise and returns the run result", async () => {
    const gate = deferred<void>();
    const startup = deferred<void>();
    const run = deferred<string>();
    const rec = record({ startGate: gate.promise });
    const awaitStartup = vi.fn(() => startup.promise);

    const wait = waitForAgent(rec, awaitStartup, undefined, 5);

    // Still queued on startGate: neither startup nor the run promise is awaited.
    await new Promise((r) => setTimeout(r, 10));
    expect(awaitStartup).not.toHaveBeenCalled();

    rec.status = "running";
    gate.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(awaitStartup).toHaveBeenCalledWith("agent-1");

    // Promise attaches while async startup is still in flight.
    rec.promise = run.promise;
    startup.resolve();
    await Promise.resolve();
    run.resolve("DONE");

    await expect(wait).resolves.toEqual({ startupError: undefined });
  });

  it("polls while queued without a startGate, then awaits the run", async () => {
    const run = deferred<string>();
    const rec = record();
    const awaitStartup = vi.fn(async () => {});
    const wait = waitForAgent(rec, awaitStartup, undefined, 5);

    setTimeout(() => {
      rec.status = "running";
      rec.promise = run.promise;
      setTimeout(() => run.resolve("DONE"), 0);
    }, 5);

    await expect(wait).resolves.toEqual({ startupError: undefined });
    expect(awaitStartup).not.toHaveBeenCalled();
  });

  it("returns a startup failure as startupError without throwing", async () => {
    const rec = record({
      status: "running",
      promise: undefined,
    });
    const awaitStartup = vi.fn(async () => {
      throw new Error("startup failed");
    });

    await expect(waitForAgent(rec, awaitStartup, undefined, 5)).resolves.toEqual({
      startupError: "startup failed",
    });
  });

  it("aborts only the wait during startup and keeps the child running", async () => {
    const startup = deferred<void>();
    const rec = record({ status: "running", promise: undefined });
    const controller = new AbortController();
    const wait = waitForAgent(rec, () => startup.promise, controller.signal, 5);

    controller.abort();
    await expect(wait).rejects.toMatchObject({ name: "AbortError" });
    expect(rec.status).toBe("running");
    expect(rec.resultConsumed).toBeUndefined();

    // A late startup settlement is absorbed, and the child remains unconsumed.
    startup.resolve();
    await Promise.resolve();
    expect(rec.resultConsumed).toBeUndefined();
  });
});
