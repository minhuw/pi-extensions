import { createEventBus, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ForemanQuota } from "../../../foreman-quota.ts";
import { claimDelegationMode, sessionModes, type ForemanPool } from "../../../session-modes.ts";
import { withForemanWorkers } from "../../src/adapter/foreman-workers.ts";
import { Occurrences } from "../../src/journal/keys.ts";
import { AgentError, type AgentRunner, type AgentRunRequest, type AgentRunResult } from "../../src/types.ts";
import { fakeRole } from "../support/fake-runner.ts";
import { TEST_LIMITS, withRun } from "../steps/harness.ts";

type WorkerBinding = { provider: string; modelId: string };
type QuotaPayload = { respond: (result: Promise<readonly ForemanQuota[]>) => void };

const cleanups: Array<() => void> = [];
let sequence = 0;

afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((done, fail) => {
		resolve = done;
		reject = fail;
	});
	return { promise, resolve, reject };
}

interface SetupOptions {
	pool?: ForemanPool;
	mode?: "off" | "swarm";
	catalog?: readonly WorkerBinding[];
	contextSignal?: AbortSignal;
	modelRegistry?: unknown;
	run?: (request: AgentRunRequest) => Promise<AgentRunResult> | AgentRunResult;
}

function setup(options: SetupOptions = {}) {
	const sessionId = `foreman-worker-test-${++sequence}`;
	const claim = claimDelegationMode(sessionId);
	cleanups.push(() => { claim.release(); });
	if (options.mode === "swarm") claim.publish("swarm");
	else if (options.pool) claim.publish(options.pool);

	const events = createEventBus();
	const pi = { events } as unknown as ExtensionAPI;
	let available = options.catalog ?? options.pool?.workers ?? [];
	const aliases = new Map<string, string>();
	const modelRegistry = "modelRegistry" in options
		? options.modelRegistry
		: {
			getAvailable: () => available.map(({ provider, modelId }) => ({ provider, id: modelId })),
			find: (provider: string, id: string) => ({ provider, id, magpieAliasTarget: aliases.get(id) }),
		};
	const ctx = {
		sessionManager: { getSessionId: () => sessionId },
		modelRegistry,
		...(options.contextSignal && { signal: options.contextSignal }),
	} as unknown as ExtensionContext;
	let activeCtx: ExtensionContext = ctx;
	const calls: AgentRunRequest[] = [];
	const runner: AgentRunner = {
		async run(request): Promise<AgentRunResult> {
			calls.push(request);
			return options.run ? options.run(request) : { text: `reply-${calls.length}` };
		},
	};
	const wrapped = withForemanWorkers(pi, () => activeCtx, runner);
	return {
		id: sessionId, claim, events, ctx, calls, wrapped, aliases,
		setCatalog: (next: readonly WorkerBinding[]) => { available = next; },
		setContext: (next: ExtensionContext) => { activeCtx = next; },
	};
}

function serveQuota(events: ReturnType<typeof createEventBus>, rows: () => readonly ForemanQuota[] | Promise<readonly ForemanQuota[]>) {
	const listener = vi.fn((payload: unknown) => {
		(payload as QuotaPayload).respond(Promise.resolve(rows()));
	});
	events.on("pi-extensions.foreman-quota", listener);
	return listener;
}

function baseRequest(overrides: Partial<AgentRunRequest> = {}): AgentRunRequest {
	return {
		role: fakeRole("worker", true),
		prompt: "do the work",
		cwd: "/tmp/herder-worker-test",
		signal: new AbortController().signal,
		timeoutMs: 1_000,
		stallMs: 1_000,
		step: { key: "task-0", id: "task", attempt: 1 },
		...overrides,
	};
}

async function expectFatal(promise: Promise<unknown>, pattern: RegExp): Promise<AgentError> {
	const error = await promise.then(() => undefined, (failure: unknown) => failure);
	expect(error).toBeInstanceOf(AgentError);
	const failure = error as AgentError;
	expect(failure.errorClass).toBe("fatal");
	expect(failure.message).toMatch(pattern);
	return failure;
}

describe("withForemanWorkers", () => {
	it("passes off, Swarm, read-only, verifier, curator, and already pinned requests through unchanged", async () => {
		const pool: ForemanPool = { workers: [{ provider: "faux", modelId: "alpha" }] };

		const off = setup({ mode: "off", catalog: pool.workers });
		const offQuota = vi.fn();
		off.events.on("pi-extensions.foreman-quota", offQuota);
		const offRequest = baseRequest({ effort: "low" });
		expect((await off.wrapped.run(offRequest)).text).toBe("reply-1");
		expect(off.calls).toHaveLength(1);
		expect(off.calls[0]).toBe(offRequest);
		expect(off.calls[0]?.worker).toBeUndefined();
		expect(offQuota).not.toHaveBeenCalled();

		const swarm = setup({ mode: "swarm", catalog: pool.workers });
		// A leftover pool entry alone never enables Foreman while Swarm is active.
		sessionModes().foreman?.set(swarm.id, pool);
		const swarmQuota = vi.fn();
		swarm.events.on("pi-extensions.foreman-quota", swarmQuota);
		const swarmRequest = baseRequest({ effort: "low" });
		await swarm.wrapped.run(swarmRequest);
		expect(swarm.calls).toHaveLength(1);
		expect(swarm.calls[0]).toBe(swarmRequest);
		expect(swarm.calls[0]?.worker).toBeUndefined();
		expect(swarmQuota).not.toHaveBeenCalled();

		const active = setup({ pool, catalog: pool.workers });
		const activeQuota = vi.fn();
		active.events.on("pi-extensions.foreman-quota", activeQuota);
		const requests = [
			baseRequest({ role: fakeRole("explorer", false) }),
			baseRequest({ role: fakeRole("verifier", false), step: undefined }),
			baseRequest({ role: fakeRole("curator"), step: undefined }),
			baseRequest({ worker: { provider: "faux", modelId: "drawn" } }), // An Arena candidate.
		];
		for (const request of requests) {
			await active.wrapped.run(request);
			expect(active.calls.at(-1)).toBe(request);
			expect(active.calls.at(-1)?.worker).toBe(request.worker);
		}
		expect(active.calls).toHaveLength(requests.length);
		expect(activeQuota).not.toHaveBeenCalled();
	});

	it("rotates fairly across equally eligible workers when quota is unknown", async () => {
		const workers: WorkerBinding[] = [
			{ provider: "local", modelId: "alpha" },
			{ provider: "local", modelId: "beta" },
			{ provider: "local", modelId: "gamma" },
		];
		const fx = setup({ pool: { workers }, catalog: workers });
		const rows: ForemanQuota[] = [
			{ slot: 1, status: "unknown" },
			{ slot: 2, status: "unknown" },
			{ slot: 3, status: "unknown" },
		];
		const listener = serveQuota(fx.events, () => rows);
		const selected: string[] = [];
		for (let attempt = 1; attempt <= 4; attempt++) {
			const result = await fx.wrapped.run(baseRequest({ step: { key: "task-0", id: "task", attempt } }));
			expect(result.text).toBe(`reply-${attempt}`);
			selected.push(fx.calls.at(-1)?.worker?.modelId ?? "missing");
		}
		expect(selected).toEqual(["alpha", "beta", "gamma", "alpha"]);
		expect(listener).toHaveBeenCalledTimes(4);
		expect(listener.mock.calls[0]?.[0]).toMatchObject({ ctx: fx.ctx, signal: expect.any(AbortSignal) });
	});

	it("rotates a usage-limited route for the retry and later steps through the real executor", () => withRun(async (h) => {
		const workers: WorkerBinding[] = [
			{ provider: "local", modelId: "alpha" },
			{ provider: "local", modelId: "beta" },
		];
		h.runner.add(
			{ match: "first", files: { "first.txt": "one\n" }, text: "first" },
			{ match: "second", files: { "second.txt": "two\n" }, text: "second" },
		);
		const fx = setup({
			pool: { workers }, catalog: workers,
			run(request) {
				if (request.worker?.modelId === "alpha") {
					throw new AgentError("usage_limit", "alpha usage limit", { transcriptRef: "outputs/alpha.txt" });
				}
				return h.runner.run(request);
			},
		});
		serveQuota(fx.events, () => [
			{ slot: 1, status: "unknown" },
			{ slot: 2, status: "unknown" },
		]);
		const executor = h.executor({ runner: fx.wrapped });
		const ctx = { launch: 7, occurrences: new Occurrences() };

		const first = await executor.run("first", {}, ctx);
		const second = await executor.run("second", {}, ctx);
		expect(first).toMatchObject({ status: "ok", text: "first", reused: false });
		expect(second).toMatchObject({ status: "ok", text: "second", reused: false });
		expect(fx.calls.map((call) => [call.step?.attempt, call.worker?.modelId])).toEqual([[1, "alpha"], [2, "beta"], [1, "beta"]]);
		expect(h.sleeps).toEqual([]);
		expect(h.events().filter((event) => event.t === "step.failed")).toMatchObject([
			{ attempt: 1, errorClass: "rate_limit", message: "alpha usage limit", final: false, transcriptRef: "outputs/alpha.txt" },
		]);
		h.assertClean();
	}));

	it("switches through every limited worker without spending the retry budget", () => withRun(async (h) => {
		const workers = ["alpha", "beta", "gamma", "delta", "epsilon"].map((modelId) => ({ provider: "local", modelId }));
		h.runner.add({ match: "last", files: { "last.txt": "last\n" }, text: "last" });
		const fx = setup({
			pool: { workers }, catalog: workers,
			run(request) {
				if (request.worker?.modelId !== "epsilon") {
					throw new AgentError("usage_limit", `${request.worker?.modelId} usage limit`);
				}
				return h.runner.run(request);
			},
		});
		serveQuota(fx.events, () => workers.map((_, index) => ({ slot: index + 1, status: "unknown" })));
		const executor = h.executor({ runner: fx.wrapped });

		const result = await executor.run("last", {}, { launch: 1, occurrences: new Occurrences() });
		expect(result).toMatchObject({ status: "ok", text: "last", reused: false });
		expect(fx.calls.map((call) => [call.step?.attempt, call.worker?.modelId])).toEqual([
			[1, "alpha"], [2, "beta"], [3, "gamma"], [4, "delta"], [5, "epsilon"],
		]);
		expect(h.sleeps).toEqual([]);
		const failures = h.events().filter((event) => event.t === "step.failed");
		expect(failures.map((event) => [event.attempt, event.errorClass, event.final])).toEqual([
			[1, "rate_limit", false], [2, "rate_limit", false], [3, "rate_limit", false], [4, "rate_limit", false],
		]);
		h.assertClean();
	}));

	it("keeps three ordinary retries before a worker switch", () => withRun(async (h) => {
		const workers: WorkerBinding[] = [
			{ provider: "local", modelId: "alpha" },
			{ provider: "local", modelId: "beta" },
		];
		let alphaCalls = 0;
		h.runner.add({ match: "recover", files: { "recovered.txt": "ok\n" }, text: "recovered" });
		const fx = setup({
			pool: { workers }, catalog: workers,
			run(request) {
				if (request.worker?.modelId === "alpha") {
					alphaCalls++;
					if (alphaCalls <= 3) throw new AgentError("transient", `transient ${alphaCalls}`);
					throw new AgentError("usage_limit", "alpha usage limit");
				}
				return h.runner.run(request);
			},
		});
		serveQuota(fx.events, () => [
			{ slot: 1, status: "available" },
			{ slot: 2, status: "unknown" },
		]);
		const executor = h.executor({ runner: fx.wrapped, limits: { ...TEST_LIMITS, retryBackoffMs: [5, 11, 17] } });

		const result = await executor.run("recover", {}, { launch: 1, occurrences: new Occurrences() });
		expect(result).toMatchObject({ status: "ok", text: "recovered", reused: false });
		expect(fx.calls.map((call) => [call.step?.attempt, call.worker?.modelId])).toEqual([
			[1, "alpha"], [2, "alpha"], [3, "alpha"], [4, "alpha"], [5, "beta"],
		]);
		expect(h.sleeps).toEqual([5, 11, 17]);
		const failures = h.events().filter((event) => event.t === "step.failed");
		expect(failures.map((event) => [event.attempt, event.errorClass, event.final])).toEqual([
			[1, "transient", false], [2, "transient", false], [3, "transient", false], [4, "rate_limit", false],
		]);
		h.assertClean();
	}));

	it("starts the ordinary retry budget after a worker switch", () => withRun(async (h) => {
		const workers: WorkerBinding[] = [
			{ provider: "local", modelId: "alpha" },
			{ provider: "local", modelId: "beta" },
		];
		let betaCalls = 0;
		h.runner.add({ match: "after switch", files: { "after.txt": "ok\n" }, text: "done" });
		const fx = setup({
			pool: { workers }, catalog: workers,
			run(request) {
				if (request.worker?.modelId === "alpha") throw new AgentError("usage_limit", "alpha usage limit");
				if (++betaCalls === 1) throw new AgentError("transient", "beta transient");
				return h.runner.run(request);
			},
		});
		serveQuota(fx.events, () => [
			{ slot: 1, status: "unknown" },
			{ slot: 2, status: "unknown" },
		]);
		const executor = h.executor({ runner: fx.wrapped, limits: { ...TEST_LIMITS, retryBackoffMs: [5, 11, 17] } });

		const result = await executor.run("after switch", {}, { launch: 1, occurrences: new Occurrences() });
		expect(result).toMatchObject({ status: "ok", text: "done", reused: false });
		expect(fx.calls.map((call) => [call.step?.attempt, call.worker?.modelId])).toEqual([
			[1, "alpha"], [2, "beta"], [3, "beta"],
		]);
		expect(h.sleeps).toEqual([5]);
		h.assertClean();
	}));

	it("stops the launch only when all workers are limited and forgets them for the next launch", () => withRun(async (h) => {
		const workers: WorkerBinding[] = [
			{ provider: "local", modelId: "alpha" },
			{ provider: "local", modelId: "beta" },
		];
		let limited = true;
		h.runner.add({ match: "next", files: { "next.txt": "next\n" }, text: "next" });
		const fx = setup({
			pool: { workers }, catalog: workers,
			run(request) {
				if (limited) throw new AgentError("usage_limit", `${request.worker?.modelId} usage limit`);
				return h.runner.run(request);
			},
		});
		serveQuota(fx.events, () => [
			{ slot: 1, status: "unknown" },
			{ slot: 2, status: "unknown" },
		]);
		const executor = h.executor({ runner: fx.wrapped });
		const firstCtx = { launch: 1, occurrences: new Occurrences() };

		const first = await executor.run("first", {}, firstCtx);
		expect(first).toMatchObject({ status: "failed", error: { class: "usage_limit", message: "beta usage limit" } });
		expect(await executor.run("later", {}, firstCtx)).toMatchObject({ status: "failed", error: { class: "usage_limit" } });
		expect(fx.calls.map((call) => call.worker?.modelId)).toEqual(["alpha", "beta"]);
		expect(h.sleeps).toEqual([]);

		limited = false;
		const next = await executor.run("next", {}, { launch: 2, occurrences: new Occurrences() });
		expect(next).toMatchObject({ status: "ok", text: "next", reused: false });
		expect(fx.calls[2]?.worker?.modelId).toBe("alpha");
		h.assertClean();
	}));

	it("counts two aliases of one canonical route once and preserves the retry error details", async () => {
		const workers: WorkerBinding[] = [
			{ provider: "magpie", modelId: "alias-a" },
			{ provider: "magpie", modelId: "alias-b" },
			{ provider: "local", modelId: "beta" },
		];
		const cause = new Error("provider billing");
		const fx = setup({
			pool: { workers }, catalog: workers,
			run(request) {
				if (request.worker?.provider === "magpie") {
					throw new AgentError("usage_limit", "shared route usage limit", { cause });
				}
				return { text: "beta reply" };
			},
		});
		serveQuota(fx.events, () => [
			{ slot: 1, status: "unknown", canonicalId: "east/shared" },
			{ slot: 2, status: "unknown", canonicalId: "east/shared" },
			{ slot: 3, status: "unknown" },
		]);

		const error = await fx.wrapped.run(baseRequest()).then(() => undefined, (failure: unknown) => failure);
		expect(error).toMatchObject({ errorClass: "rate_limit", message: "shared route usage limit", cause });
		fx.setCatalog([workers[1]!, workers[2]!]);
		await expect(fx.wrapped.run(baseRequest())).resolves.toMatchObject({ text: "beta reply" });
		await expect(fx.wrapped.run(baseRequest())).resolves.toMatchObject({ text: "beta reply" });
		expect(fx.calls.map((call) => call.worker?.modelId)).toEqual(["alias-a", "beta", "beta"]);
	});

	it("prefers confirmed headroom, rotates within that tier, and still picks one worker with Arena enabled", async () => {
		const workers: WorkerBinding[] = [
			{ provider: "gateway/api", modelId: "team/alpha" },
			{ provider: "local", modelId: "beta" },
			{ provider: "local", modelId: "gamma" },
		];
		const fx = setup({ pool: { workers, thinking: "high", arena: true }, catalog: workers });
		serveQuota(fx.events, () => [
			{ slot: 1, status: "available", providerGroup: "alpha" },
			{ slot: 2, status: "unknown" },
			{ slot: 3, status: "available", providerGroup: "gamma" },
		]);
		const selected: WorkerBinding[] = [];
		for (let attempt = 1; attempt <= 4; attempt++) {
			const request = baseRequest({ effort: "low", step: { key: "task-0", id: "task", attempt } });
			await fx.wrapped.run(request);
			const forwarded = fx.calls.at(-1)!;
			selected.push(forwarded.worker!);
			expect(forwarded.effort).toBe("high");
			expect(request.worker).toBeUndefined();
			expect(request.effort).toBe("low");
		}
		expect(selected).toEqual([workers[0], workers[2], workers[0], workers[2]]);
	});

	it("leaves usage-limit failures unchanged when Arena is enabled", async () => {
		const workers: WorkerBinding[] = [
			{ provider: "local", modelId: "alpha" },
			{ provider: "local", modelId: "beta" },
		];
		const fx = setup({
			pool: { workers, arena: true }, catalog: workers,
			run: () => { throw new AgentError("usage_limit", "arena usage limit"); },
		});
		serveQuota(fx.events, () => [
			{ slot: 1, status: "unknown" },
			{ slot: 2, status: "unknown" },
		]);

		const error = await fx.wrapped.run(baseRequest()).then(() => undefined, (failure: unknown) => failure);
		expect(error).toMatchObject({ errorClass: "usage_limit", message: "arena usage limit" });
		expect(fx.calls).toHaveLength(1);
	});

	it("binds the exact approved pair and overrides effort only when the pool pins thinking", async () => {
		const worker: WorkerBinding = { provider: "gateway/api", modelId: "team/alpha" };
		const fx = setup({ pool: { workers: [worker], thinking: "high", arena: true }, catalog: [worker] });
		serveQuota(fx.events, () => [{ slot: 1, status: "available" }]);

		await fx.wrapped.run(baseRequest({ effort: "low" }));
		expect(fx.calls[0]?.worker).toEqual(worker);
		expect(fx.calls[0]?.effort).toBe("high");

		fx.claim.publish({ workers: [worker] });
		await fx.wrapped.run(baseRequest({ effort: "low" }));
		expect(fx.calls[1]?.worker).toEqual(worker);
		expect(fx.calls[1]?.effort).toBe("low");

		await fx.wrapped.run(baseRequest());
		expect(fx.calls[2]?.worker).toEqual(worker);
		expect(fx.calls[2]?.effort).toBeUndefined();
	});

	it("applies shared group exhaustion and catalog availability, then fails closed when no route remains", async () => {
		const workers: WorkerBinding[] = [
			{ provider: "magpie", modelId: "east/one" },
			{ provider: "magpie", modelId: "east/two" },
			{ provider: "local", modelId: "four" },
		];
		const fx = setup({ pool: { workers }, catalog: workers });
		serveQuota(fx.events, () => [
			{ slot: 1, status: "exhausted", providerGroup: "east", canonicalId: "east/one" },
			{ slot: 2, status: "unknown", providerGroup: "east", canonicalId: "east/two" },
			{ slot: 3, status: "unknown" },
		]);
		await fx.wrapped.run(baseRequest());
		expect(fx.calls[0]?.worker).toEqual(workers[2]);

		fx.setCatalog([]);
		await expectFatal(fx.wrapped.run(baseRequest()), /no approved worker is eligible/i);
		expect(fx.calls).toHaveLength(1);
	});

	it("fails closed with no eligible route instead of falling back", async () => {
		const workers: WorkerBinding[] = [{ provider: "local", modelId: "alpha" }];
		const fx = setup({ pool: { workers }, catalog: [] });
		serveQuota(fx.events, () => [{ slot: 1, status: "available" }]);
		await expectFatal(fx.wrapped.run(baseRequest()), /no approved worker is eligible/i);
		expect(fx.calls).toHaveLength(0);
	});

	it.each(["request", "session"] as const)("fails closed when the %s aborts during quota lookup", async (source) => {
		const workers: WorkerBinding[] = [{ provider: "local", modelId: "alpha" }];
		const controller = new AbortController();
		const fx = setup({
			pool: { workers }, catalog: workers,
			...(source === "session" && { contextSignal: controller.signal }),
		});
		const asked = deferred<void>();
		const rows = deferred<readonly ForemanQuota[]>();
		fx.events.on("pi-extensions.foreman-quota", (payload) => {
			(payload as QuotaPayload).respond(rows.promise);
			asked.resolve();
		});
		const pending = fx.wrapped.run(baseRequest(source === "request" ? { signal: controller.signal } : {}));
		await asked.promise;
		controller.abort();
		await expectFatal(pending, /aborted/i);
		expect(fx.calls).toHaveLength(0);
	});

	it("rejects a pre-aborted request without consulting quota", async () => {
		const workers: WorkerBinding[] = [{ provider: "local", modelId: "alpha" }];
		const fx = setup({ pool: { workers }, catalog: workers });
		const quota = vi.fn();
		fx.events.on("pi-extensions.foreman-quota", quota);
		const controller = new AbortController();
		controller.abort();
		await expectFatal(fx.wrapped.run(baseRequest({ signal: controller.signal })), /aborted/i);
		expect(quota).not.toHaveBeenCalled();
		expect(fx.calls).toHaveLength(0);
	});

	it.each(["pool", "revert", "swarm", "session"] as const)("fails closed when the %s changes during quota lookup", async (change) => {
		const worker: WorkerBinding = { provider: "local", modelId: "alpha" };
		const replacement: WorkerBinding = { provider: "local", modelId: "beta" };
		const original: ForemanPool = { workers: [worker] };
		const fx = setup({ pool: original, catalog: [worker, replacement] });
		const asked = deferred<void>();
		const rows = deferred<readonly ForemanQuota[]>();
		fx.events.on("pi-extensions.foreman-quota", (payload) => {
			(payload as QuotaPayload).respond(rows.promise);
			asked.resolve();
		});
		const pending = fx.wrapped.run(baseRequest());
		await asked.promise;
		if (change === "pool") fx.claim.publish({ workers: [replacement] });
		else if (change === "revert") {
			fx.claim.publish({ workers: [replacement] });
			fx.claim.publish(original);
		} else if (change === "swarm") fx.claim.publish("swarm");
		else fx.setContext({
			sessionManager: { getSessionId: () => "another-session" },
			modelRegistry: fx.ctx.modelRegistry,
		} as unknown as ExtensionContext);
		// A mode switch must release the lookup even when the quota provider never answers.
		if (change === "session") rows.resolve([{ slot: 1, status: "available" }]);
		await expectFatal(pending, /changed|invalid|cancelled/i);
		expect(sessionModes().listeners.size).toBe(0);
		expect(fx.calls).toHaveLength(0);
	});

	it("fails closed when a Magpie alias leads elsewhere once its quota arrives", async () => {
		const workers: WorkerBinding[] = [{ provider: "magpie", modelId: "alpha" }, { provider: "local", modelId: "beta" }];
		const fx = setup({ pool: { workers }, catalog: workers });
		fx.aliases.set("alpha", "east/alpha");
		serveQuota(fx.events, async () => {
			await Promise.resolve();
			if (fx.calls.length) fx.aliases.set("alpha", "west/alpha"); // The catalog refreshes during the second lookup.
			return [{ slot: 1, status: "available", canonicalId: "east/alpha" }];
		});
		await fx.wrapped.run(baseRequest());
		expect(fx.calls.map(call => call.worker)).toEqual([workers[0]]);
		await expectFatal(fx.wrapped.run(baseRequest()), /route changed/);
		expect(fx.calls).toHaveLength(1);
	});

	it.each([
		["missing catalog", {}],
		["throwing catalog", { getAvailable: () => { throw new Error("catalog offline"); } }],
	] as const)("fails closed when the verified catalog is unavailable (%s)", async (_name, modelRegistry) => {
		const workers: WorkerBinding[] = [{ provider: "local", modelId: "alpha" }];
		const fx = setup({ pool: { workers }, modelRegistry });
		await expectFatal(fx.wrapped.run(baseRequest()), /catalog|quota/i);
		expect(fx.calls).toHaveLength(0);
	});

	it("fails closed when the quota response rejects", async () => {
		const workers: WorkerBinding[] = [{ provider: "local", modelId: "alpha" }];
		const fx = setup({ pool: { workers }, catalog: workers });
		fx.events.on("pi-extensions.foreman-quota", (payload) => {
			(payload as QuotaPayload).respond(Promise.reject(new Error("quota offline")));
		});
		await expectFatal(fx.wrapped.run(baseRequest()), /catalog|quota/i);
		expect(fx.calls).toHaveLength(0);
	});
});
