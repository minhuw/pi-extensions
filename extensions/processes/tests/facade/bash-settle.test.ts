// The bash override against a real process manager, with the start-up grace period of a launch held instead of timed:
// a foreground command that exits inside it must return at once, and one that outlives it must behave as before.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerBash } from "../../src/bash.ts";
import { createProcessManager } from "../../src/manager.ts";
import { createCtx, createPi, testGate } from "./fakes.ts";

/** The waits a launch asked for; only its start-up grace period is a timers/promises wait with a signal. */
const settle = vi.hoisted(() => ({ waits: [] as Array<{ aborted: boolean; release(): void }> }));

vi.mock("node:timers/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:timers/promises")>();
	const held = (ms?: number, value?: unknown, options?: { signal?: AbortSignal }) => {
		if (!options?.signal) return actual.setTimeout(ms, value as never, options as never);
		return new Promise((resolve, reject) => {
			const wait = { aborted: false, release: () => resolve(value) };
			const onAbort = () => {
				wait.aborted = true;
				const error = new Error("The operation was aborted");
				error.name = "AbortError";
				reject(error);
			};
			if (options.signal!.aborted) onAbort();
			else options.signal!.addEventListener("abort", onAbort, { once: true });
			settle.waits.push(wait);
		});
	};
	return { ...actual, setTimeout: held as typeof actual.setTimeout };
});

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	for (const wait of settle.waits.splice(0)) wait.release();
});

const text = (result: { content: { type: string; text?: string }[] }) => result.content.map((part) => part.text ?? "").join("");

/** Fails with a clear message, instead of hanging, when a call waits out the held grace period. */
function within<T>(work: Promise<T>): Promise<T> {
	return Promise.race([
		work,
		new Promise<never>((_, reject) => {
			setTimeout(() => reject(new Error("the call waited for the start-up grace period to end")), 5_000).unref();
		}),
	]);
}

function setup() {
	const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "processes-settle-")));
	const manager = createProcessManager({ stateDir: path.join(cwd, "state"), shell: { shell: "/bin/sh", args: ["-c"] } });
	cleanups.push(async () => {
		try {
			await manager.shutdown();
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});
	const pi = createPi();
	const ctx = createCtx("session-a", { cwd });
	registerBash(pi.api, () => manager, testGate(pi, ctx, manager), () => false, { promoteAfterMs: 60_000, urlSettleMs: 200, inputMinRunMs: 0 });
	const bash = (command: string) => pi.tools.get("bash")!.execute("call-1", { command }, undefined, undefined, ctx);
	return { manager, bash };
}

describe("start-up grace period", () => {
	it("returns a command that exits at once, without waiting out the period", { timeout: 15_000 }, async () => {
		const { manager, bash } = setup();
		const result = await within(bash("true"));
		expect(result.structuredContent.exit_code).toBe(0);
		expect(settle.waits).toHaveLength(1);
		// The period's timer is not left running.
		expect(settle.waits[0]!.aborted).toBe(true);
		expect(manager.list()).toEqual([]);
	});

	it("returns a command with output and a nonzero exit code the same way", { timeout: 15_000 }, async () => {
		const { manager, bash } = setup();
		const result = await within(bash("echo out; echo err >&2; exit 3"));
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("out");
		expect(text(result)).toContain("err");
		expect(text(result)).toContain("Command exited with code 3");
		expect(result.structuredContent.exit_code).toBe(3);
		expect(settle.waits).toHaveLength(1);
		expect(settle.waits[0]!.aborted).toBe(true);
		expect(manager.list()).toEqual([]);
	});

	it("keeps a command that outlives the period attached until it exits", { timeout: 15_000 }, async () => {
		const { manager, bash } = setup();
		let returned = false;
		const pending = bash("sleep 2; echo done").then((result) => {
			returned = true;
			return result;
		});
		await vi.waitFor(() => expect(settle.waits).toHaveLength(1));
		expect(returned).toBe(false);
		expect(manager.list()[0]).toMatchObject({ attached: true, status: "running" });
		settle.waits[0]!.release();
		const result = await pending;
		expect(returned).toBe(true);
		expect(text(result)).toContain("done");
		expect(text(result)).not.toContain("moved to the background");
		expect(result.structuredContent.exit_code).toBe(0);
		expect(manager.list()).toEqual([]);
	});
});
