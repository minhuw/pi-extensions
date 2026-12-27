import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { MessageChannel, type Worker } from "node:worker_threads";
import { createEventBus, SessionManager } from "@earendil-works/pi-coding-agent";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionHandler,
	ExtensionToolContext,
	SessionStartEvent,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SANDBOX_ENTRY } from "../../sandbox-contract.ts";
import { releaseAndCollectWorkspace } from "../gc.ts";
import workspaceExtension, { settleWorkspaceSweeps, type WorkspaceToolParameters } from "../index.ts";
import { ensureWorkspacesClosure, workspacesDir } from "../policy.ts";
import { readRegistry, registryLockFilePath, touchWorkspace, withRegistryLock } from "../registry.ts";
import { inspectRemoval, removalWorker, removeWorkspaceDirectory } from "../removal.ts";
import { createRecordingUi, createWorkspaceSandbox, type WorkspaceSandbox } from "./support/session-harness.ts";

let sandbox: string;
let cwd: string;
let agentDir: string;

beforeEach(async () => {
	sandbox = fs.realpathSync(await mkdtemp(path.join(os.tmpdir(), "pi-removal-async-")));
	cwd = path.join(sandbox, "project");
	agentDir = path.join(sandbox, "agent");
	await ensureWorkspacesClosure(cwd);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
});

afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await rm(sandbox, { recursive: true, force: true });
});

async function disposable(name: string) {
	return (await touchWorkspace(cwd, { name, source: "tool", ttlMs: 0 }, agentDir)).entry;
}

describe("abort during release and inspection", () => {
	it.each([
		["first walk", 1, false],
		["second walk", 2, true],
	] as const)("Escape during the %s keeps the directory and its registration and releases the lock", async (_label, targetWalk, expectLock) => {
		const entry = await disposable("demo");
		const file = path.join(entry.path, "keep.txt");
		await writeFile(file, "important");

		const controller = new AbortController();
		const origRun = removalWorker.run;
		let scanCount = 0;
		let lockAtAbort: boolean | undefined;
		vi.spyOn(removalWorker, "run").mockImplementation((task, signal) => {
			const pending = origRun(task, signal);
			if (task.op === "scan" && ++scanCount === targetWalk) {
				lockAtAbort = fs.existsSync(registryLockFilePath(cwd));
				// Abort synchronously after the real worker starts and registers its listener.
				controller.abort();
			}
			return pending;
		});

		await expect(
			releaseAndCollectWorkspace({ cwd, agentDir, name: "demo", signal: controller.signal }),
		).rejects.toMatchObject({
			name: "AbortError",
			message: expect.stringMatching(/aborted release of workspace "demo" during inspection.*directory and registration were kept/i),
		});

		expect(lockAtAbort).toBe(expectLock);
		expect(fs.existsSync(file)).toBe(true);
		expect(fs.readFileSync(file, "utf8")).toBe("important");
		expect(await readRegistry(cwd)).toMatchObject([{ name: "demo", releasedAt: expect.any(String) }]);
		expect(fs.existsSync(registryLockFilePath(cwd))).toBe(false);

		// A subsequent release without abort cleanly removes the kept workspace.
		vi.restoreAllMocks();
		const retry = await releaseAndCollectWorkspace({ cwd, agentDir, name: "demo" });
		expect(retry?.removed).toBe(true);
		expect(fs.existsSync(entry.path)).toBe(false);
		expect(await readRegistry(cwd)).toEqual([]);
	});

	it("keeps the directory when the abort arrives after the last walk, before the delete", async () => {
		const entry = await disposable("demo");
		const file = path.join(entry.path, "keep.txt");
		await writeFile(file, "important");

		const controller = new AbortController();
		const origRun = removalWorker.run;
		const tasks: string[] = [];
		vi.spyOn(removalWorker, "run").mockImplementation(async (task, signal) => {
			const result = await origRun(task, signal);
			if (tasks.push(task.op) === 2) controller.abort();
			return result;
		});

		await expect(
			releaseAndCollectWorkspace({ cwd, agentDir, name: "demo", signal: controller.signal }),
		).rejects.toMatchObject({ name: "AbortError" });
		expect(tasks).toEqual(["scan", "scan"]);
		expect(fs.readFileSync(file, "utf8")).toBe("important");
		expect(await readRegistry(cwd)).toMatchObject([{ name: "demo" }]);
	});

	it("aborts a registry lock wait promptly without waiting for the lock timeout", async () => {
		const lockPath = registryLockFilePath(cwd);
		await writeFile(lockPath, JSON.stringify({ pid: process.ppid, token: "live-owner", ts: Date.now() }));
		const controller = new AbortController();
		setImmediate(() => controller.abort());

		await expect(
			withRegistryLock(cwd, async () => "acquired", { timeoutMs: 30_000, signal: controller.signal }),
		).rejects.toMatchObject({ name: "AbortError" });
		expect(fs.existsSync(lockPath)).toBe(true);
	});

	it.skipIf(process.platform === "win32").each(["worktree list", "config --file"])("aborts a stalled git %s promptly on signal", async (command) => {
		const mainRepo = path.join(sandbox, "main");
		const runGit = (dir: string, ...args: string[]) => execFileSync("git", [
			"-c", "user.name=Test", "-c", "user.email=test@example.com", ...args,
		], {
			cwd: dir, encoding: "utf8", stdio: "pipe",
			env: { PATH: process.env.PATH, HOME: sandbox, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1" },
		});
		runGit(sandbox, "init", mainRepo);
		await writeFile(path.join(mainRepo, "tracked"), "seed");
		runGit(mainRepo, "add", "tracked");
		runGit(mainRepo, "commit", "-m", "seed");
		const entry = await disposable("wt");
		if (command === "worktree list") runGit(mainRepo, "worktree", "add", "--detach", entry.path);
		else runGit(sandbox, "clone", mainRepo, entry.path);

		const ready = path.join(sandbox, "git-ready");
		const bin = path.join(sandbox, "bin");
		await mkdir(bin);
		await writeFile(path.join(bin, "git"), `#!/bin/sh
PATH=\${PATH#*:}
if [ "$3 $4" = '${command}' ]; then
  : > "${ready}"
  exec sleep 60
fi
exec git "$@"
`, { mode: 0o755 });
		vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);

		const controller = new AbortController();
		const watcher = setInterval(() => {
			if (fs.existsSync(ready)) {
				clearInterval(watcher);
				controller.abort();
			}
		}, 5);
		try {
			await expect(inspectRemoval(entry.path, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
		} finally {
			clearInterval(watcher);
		}
		expect(fs.existsSync(path.join(entry.path, "tracked"))).toBe(true);
	});
});

describe("removal worker", () => {
	it("rejects an aborted check only once its thread has ended", async () => {
		const started = new Promise<Worker>((resolve) => process.once("worker", resolve));
		const controller = new AbortController();
		const pending = removalWorker.run({ op: "scan", base: cwd, root: cwd }, controller.signal);
		controller.abort();
		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		// Node resets the id when the thread is gone.
		expect((await started).threadId).toBe(-1);
	});

	it("rejects when the thread ends without an answer", async () => {
		// The worker ignores an unknown task and exits normally.
		await expect(removalWorker.run({ op: "unknown" } as never)).rejects.toThrow(/worker exited with code 0/);
	});

	it("refuses a name that is not valid UTF-8", async () => {
		// Node lists invalid bytes as U+FFFD. macOS cannot store them, but it can store that character itself.
		const dir = path.join(sandbox, "names");
		await mkdir(path.join(dir, "nested"), { recursive: true });
		await writeFile(path.join(dir, "nested", "bad-\ufffd"), "");
		await expect(inspectRemoval(dir)).rejects.toThrow(`ambiguous file name at ${path.join(dir, "nested")}`);
	});

	it.each([
		["the workspaces directory by a link to an outside one", (root: string, moved: string, outside: string) => {
			fs.renameSync(root, moved);
			fs.symlinkSync(outside, root);
		}],
		["the workspace itself", (root: string, moved: string) => {
			fs.renameSync(path.join(root, "demo"), moved);
			fs.mkdirSync(path.join(root, "demo"));
			fs.writeFileSync(path.join(root, "demo/keep.txt"), "new");
		}],
		["the workspaces directory around the same workspace", (root: string, moved: string) => {
			fs.renameSync(root, moved);
			fs.mkdirSync(root);
			fs.renameSync(path.join(moved, "demo"), path.join(root, "demo"));
		}],
		["an ancestor by a link to its new location", (root: string, moved: string) => {
			fs.renameSync(path.dirname(root), moved);
			fs.symlinkSync(moved, path.dirname(root));
		}],
	])("refuses to delete after a swap of %s while the worker starts", async (_label, swap) => {
		const entry = await disposable("demo");
		const file = path.join(entry.path, "keep.txt");
		await writeFile(file, "important");
		const outside = path.join(sandbox, "outside");
		await mkdir(path.join(outside, "demo"), { recursive: true });
		await writeFile(path.join(outside, "demo/keep.txt"), "outside");

		const origRun = removalWorker.run;
		vi.spyOn(removalWorker, "run").mockImplementation((task, signal) => {
			if (task.op === "rm") swap(path.dirname(entry.path), path.join(sandbox, "moved"), outside);
			return origRun(task, signal);
		});
		const plan = await inspectRemoval(entry.path);
		await expect(removeWorkspaceDirectory(entry.path, plan)).rejects.toThrow(/replaced before removal/);
		expect(fs.existsSync(file)).toBe(true);
		expect(fs.readFileSync(path.join(outside, "demo/keep.txt"), "utf8")).toBe("outside");
	});
});

describe("workspace tool AbortSignal handling", () => {
	let wsSandbox: WorkspaceSandbox;

	beforeEach(async () => {
		wsSandbox = await createWorkspaceSandbox("pi-removal-tool-abort-");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await wsSandbox.cleanup();
	});

	async function setupTool() {
		const ui = createRecordingUi();
		const sessionManager = SessionManager.inMemory(wsSandbox.projectCwd);
		sessionManager.appendCustomEntry(SANDBOX_ENTRY, { enabled: false });
		const ctx = {
			sessionManager,
			cwd: wsSandbox.projectCwd,
			mode: "rpc",
			hasUI: true,
			ui: ui.context,
		} as unknown as ExtensionCommandContext & ExtensionToolContext;
		let start!: ExtensionHandler<SessionStartEvent>;
		let tool!: ToolDefinition<typeof WorkspaceToolParameters>;
		workspaceExtension({
			events: createEventBus(),
			on(event: string, handler: typeof start) { if (event === "session_start") start = handler; },
			registerTool(definition: typeof tool) { tool = definition; },
			registerCommand() {},
			appendEntry: vi.fn(),
		} as unknown as ExtensionAPI);
		await start({ type: "session_start", reason: "startup" }, ctx);
		await settleWorkspaceSweeps();
		return {
			exec: (params: { action: "create" | "release" | "list"; name?: string }, signal?: AbortSignal) =>
				tool.execute("call", params, signal, undefined, ctx),
		};
	}

	it("respects the tool signal before release, during check, and after removal has begun", async () => {
		const { exec } = await setupTool();
		await exec({ action: "create", name: "demo" });
		const dir = path.join(workspacesDir(wsSandbox.projectCwd), "demo");
		await writeFile(path.join(dir, "file.txt"), "data");

		// 1. Already aborted before starting: lease, directory, and registration stay untouched.
		const preAborted = new AbortController();
		preAborted.abort();
		await expect(exec({ action: "release", name: "demo" }, preAborted.signal)).rejects.toMatchObject({
			name: "AbortError",
			message: expect.stringMatching(/before starting.*not changed/i),
		});
		expect(fs.existsSync(path.join(dir, "file.txt"))).toBe(true);
		expect((await readRegistry(wsSandbox.projectCwd))[0]?.releasedAt).toBeUndefined();

		// 2. Aborted during check: throws clear error and keeps directory and registration.
		const checkAbort = new AbortController();
		const origRun = removalWorker.run;
		vi.spyOn(removalWorker, "run").mockImplementation((task, signal) => {
			const pending = origRun(task, signal);
			if (task.op === "scan") checkAbort.abort();
			return pending;
		});
		await expect(exec({ action: "release", name: "demo" }, checkAbort.signal)).rejects.toMatchObject({
			name: "AbortError",
			message: expect.stringMatching(/during inspection.*directory and registration were kept/i),
		});
		expect(fs.existsSync(path.join(dir, "file.txt"))).toBe(true);
		expect(await readRegistry(wsSandbox.projectCwd)).toMatchObject([{ name: "demo", releasedAt: expect.any(String) }]);

		// 3. Aborted during list inspection: throws AbortError promptly.
		const listAbort = new AbortController();
		vi.restoreAllMocks();
		vi.spyOn(removalWorker, "run").mockImplementation((task, signal) => {
			const pending = origRun(task, signal);
			if (task.op === "scan") listAbort.abort();
			return pending;
		});
		await expect(exec({ action: "list" }, listAbort.signal)).rejects.toMatchObject({ name: "AbortError" });

		// 4. Aborted after removal has begun: deletion finishes cleanly and reports what happened.
		const rmAbort = new AbortController();
		vi.restoreAllMocks();
		vi.spyOn(removalWorker, "run").mockImplementation((task, signal) => {
			const pending = origRun(task, signal);
			if (task.op === "rm") rmAbort.abort();
			return pending;
		});
		const finished = await exec({ action: "release", name: "demo" }, rmAbort.signal);
		const text = finished.content[0]?.type === "text" ? finished.content[0].text : "";
		expect(finished.details).toMatchObject({ removed: true });
		expect(text).toContain("cancelled after removal had begun; deletion finished");
		expect(fs.existsSync(dir)).toBe(false);
		expect(await readRegistry(wsSandbox.projectCwd)).toEqual([]);
	});
});

describe("event loop responsiveness and two-walk consistency", () => {
	it("keeps the event loop running for timers and messages during a check and removal", async () => {
		const dir = path.join(sandbox, "many-files");
		await mkdir(dir, { recursive: true });
		for (let d = 0; d < 20; d++) {
			const sub = path.join(dir, `sub-${d}`);
			fs.mkdirSync(sub);
			for (let f = 0; f < 100; f++) {
				fs.writeFileSync(path.join(sub, `f-${f}.txt`), "abcd");
			}
		}

		const origRun = removalWorker.run;
		const observed: Record<string, { immediateTicks: number; messageDelivered: boolean }> = {};

		vi.spyOn(removalWorker, "run").mockImplementation((task, signal) => {
			const pending = origRun(task, signal);
			let active = true;
			let immediateTicks = 0;
			let messageDelivered = false;

			const { port1, port2 } = new MessageChannel();
			port2.once("message", () => {
				if (active) messageDelivered = true;
			});
			port1.postMessage("ping");

			function tick() {
				if (!active) return;
				immediateTicks += 1;
				setImmediate(tick);
			}
			setImmediate(tick);

			return pending.finally(() => {
				active = false;
				port1.close();
				port2.close();
				observed[task.op] = { immediateTicks, messageDelivered };
			});
		});

		const plan = await inspectRemoval(dir);
		expect(plan).toEqual({ sizeBytes: 20 * 100 * 4, worktrees: [] });
		expect(observed.scan?.immediateTicks).toBeGreaterThan(0);
		expect(observed.scan?.messageDelivered).toBe(true);

		await removeWorkspaceDirectory(dir, plan);
		expect(fs.existsSync(dir)).toBe(false);
		expect(observed.rm?.immediateTicks).toBeGreaterThan(0);
		expect(observed.rm?.messageDelivered).toBe(true);
	});

	it("blocks release when the directory changes between the two walks", async () => {
		const entry = await disposable("changing");
		const original = path.join(entry.path, "original.txt");
		const added = path.join(entry.path, "added-between-walks.txt");
		await writeFile(original, "first");

		const origRun = removalWorker.run;
		const lockStates: boolean[] = [];
		vi.spyOn(removalWorker, "run").mockImplementation(async (task, signal) => {
			if (task.op === "scan") lockStates.push(fs.existsSync(registryLockFilePath(cwd)));
			const result = await origRun(task, signal);
			if (task.op === "scan" && lockStates.length === 1) {
				await writeFile(added, "new content");
			}
			return result;
		});

		const outcome = await releaseAndCollectWorkspace({ cwd, agentDir, name: "changing" });
		expect(lockStates).toEqual([false, true]);
		expect(outcome).toMatchObject({
			removed: false,
			report: { status: "REVIEW", removalBlocked: true },
		});
		expect(outcome?.report.reasons.join()).toMatch(/plan changed/i);
		expect(fs.readFileSync(original, "utf8")).toBe("first");
		expect(fs.readFileSync(added, "utf8")).toBe("new content");
		expect(await readRegistry(cwd)).toMatchObject([{ name: "changing" }]);
		expect(fs.existsSync(registryLockFilePath(cwd))).toBe(false);
	});
});
