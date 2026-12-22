import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureWorkspacesClosure, workspacesDir } from "../policy.ts";
import {
	readRegistryState,
	registryLockFilePath,
	touchWorkspace,
	withRegistryLock,
	writeRegistryStateUnlocked,
} from "../registry.ts";
import { createWorkspaceSandbox, type WorkspaceSandbox } from "./support/session-harness.ts";

// Passes through; a test hooks a call to act between two steps of the lock.
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		linkSync: vi.fn(actual.linkSync),
		readFileSync: vi.fn(actual.readFileSync),
		renameSync: vi.fn(actual.renameSync),
	};
});

/** Processes started by a test need seconds on a busy machine; the lock's own limits are set where they matter. */
const PROCESS_TIMEOUT_MS = 60_000;

/**
 * Touches workspace `name`. With `stopAt` it stops once, until `<signal>.go` exists: before writing the content of the
 * lock (`content`), or before renaming a file onto a path that contains `stopAt`.
 */
const touchScript = `
	const [cwd, agentDir, name, stopAt, signal] = process.argv.slice(1);
	const fs = process.getBuiltinModule("node:fs");
	const { renameSync, writeFileSync } = fs;
	let stopped = false;
	const stop = () => {
		if (stopped) return;
		stopped = true;
		writeFileSync(signal, "");
		const giveUpAt = performance.now() + 60_000;
		while (!fs.existsSync(signal + ".go")) {
			if (performance.now() > giveUpAt) throw new Error("never told to go on");
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
		}
	};
	if (stopAt === "content") {
		fs.writeFileSync = (file, ...rest) => {
			if (typeof file === "number" || String(file).includes(".registry.lock")) stop();
			writeFileSync(file, ...rest);
		};
	} else if (stopAt) {
		fs.renameSync = (from, to) => {
			if (to.includes(stopAt)) stop();
			renameSync(from, to);
		};
	}
	process.getBuiltinModule("node:module").syncBuiltinESMExports();
	const { touchWorkspace } = await import(${JSON.stringify(new URL("../registry.ts", import.meta.url).href)});
	const later = setTimeout;
	globalThis.setTimeout = (...args) => {
		if (stopped) writeFileSync(signal + ".waiting", "");
		return later(...args);
	};
	await touchWorkspace(cwd, { name }, agentDir);
	if (signal) writeFileSync(signal + ".done", "");
`;

let sandbox: WorkspaceSandbox;
let cwd: string;
let lockPath: string;

beforeEach(async () => {
	sandbox = await createWorkspaceSandbox({ prefix: "pi-workspace-lock-", createOutsideDir: false });
	cwd = fs.realpathSync(sandbox.projectCwd);
	lockPath = registryLockFilePath(cwd);
	await ensureWorkspacesClosure(cwd);
});

afterEach(async () => {
	vi.mocked(fs.linkSync).mockReset();
	vi.mocked(fs.readFileSync).mockReset();
	vi.mocked(fs.renameSync).mockReset();
	await sandbox.cleanup();
});

function childArgs(name: string, ...stop: string[]): string[] {
	return ["--experimental-strip-types", "-e", touchScript, cwd, sandbox.agentDir, name, ...stop];
}

/** Starts a process that touches workspace `name`, and blocks this thread until it has stopped at `stopAt`. */
function startStopped(name: string, stopAt: string) {
	const signal = path.join(sandbox.sandboxRoot, name);
	const child = spawn(process.execPath, childArgs(name, stopAt, signal), { stdio: ["ignore", "ignore", "pipe"] });
	let stderr = "";
	child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
	const exited = new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
		child.on("error", reject);
		child.on("close", (code) => resolve({ code, stderr }));
	});
	waitForFile(signal);
	return { child, exited, signal, goOn: () => fs.writeFileSync(`${signal}.go`, "") };
}

function waitForFile(...files: string[]): void {
	const giveUpAt = performance.now() + PROCESS_TIMEOUT_MS / 2;
	while (!files.some((file) => fs.existsSync(file))) {
		if (performance.now() > giveUpAt) throw new Error(`no ${files.join(" or ")}`);
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
	}
}

function deadPid(): number {
	return spawnSync(process.execPath, ["-e", ""]).pid;
}

const lockFiles = () => fs.readdirSync(workspacesDir(cwd)).filter((name) => name.includes(".registry.lock"));
const names = async () => (await readRegistryState(cwd)).entries.map((entry) => entry.name).sort();
const touch = (name: string, timeoutMs?: number) =>
	withRegistryLock(cwd, () => touchWorkspace(cwd, { name }, sandbox.agentDir), { timeoutMs });

describe("registry lock recovery", { timeout: PROCESS_TIMEOUT_MS }, () => {
	it("loses no update when another process recovers the stale lock between our reading it and acting on it", async () => {
		const stale = JSON.stringify({ pid: deadPid(), token: "stale-token", ts: Date.now() });
		fs.writeFileSync(lockPath, stale);

		// 1. We have read the stale lock. Another process recovers it and stops before saving, holding a live lock.
		let holder: ReturnType<typeof startStopped> | undefined;
		const read = vi.mocked(fs.readFileSync).getMockImplementation()!;
		vi.mocked(fs.readFileSync).mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => {
			const content = read(...args);
			if (!holder && content === stale) {
				holder = startStopped("holder", ".registry.json");
				// 3. Once we wait for the lock, the holder saves what it has and releases.
				setTimeout(holder.goOn, 0);
			}
			return content;
		}) as typeof fs.readFileSync);
		// 2. If we move that live lock away, a third process gets the lock too and saves its workspace.
		let thirdTouched = false;
		const touchThird = () => {
			thirdTouched = true;
			const third = spawnSync(process.execPath, childArgs("third"));
			expect(third.status, String(third.stderr)).toBe(0);
		};
		const rename = vi.mocked(fs.renameSync).getMockImplementation()!;
		vi.mocked(fs.renameSync).mockImplementation((from, to) => {
			rename(from, to);
			if (from === lockPath && !thirdTouched) touchThird();
		});

		await touch("ours", PROCESS_TIMEOUT_MS);
		if (!thirdTouched) touchThird();

		const { code, stderr } = await holder!.exited;
		expect(code, stderr).toBe(0);
		expect(await names()).toEqual(["holder", "ours", "third"]);
		expect(lockFiles()).toEqual([]);
	});

	it("does not share the lock with a process that stops past the stale age while it creates it", async () => {
		const slow = startStopped("slow", "content");
		// Versions before claims created the lock empty, so others could take it over from the live process.
		const aged = new Date(Date.now() - 60_000);
		if (fs.existsSync(lockPath)) fs.utimesSync(lockPath, aged, aged);

		await withRegistryLock(cwd, async () => {
			const state = await readRegistryState(cwd);
			slow.goOn();
			waitForFile(`${slow.signal}.waiting`, `${slow.signal}.done`);
			writeRegistryStateUnlocked(cwd, { ...state, lastSweepAt: aged.toISOString() });
		});

		const { code, stderr } = await slow.exited;
		expect(code, stderr).toBe(0);
		expect(await names()).toEqual(["slow"]);
		expect((await readRegistryState(cwd)).lastSweepAt).toBe(aged.toISOString());
		expect(lockFiles()).toEqual([]);
	});

	it("waits for a live claimant, and replaces claimants that died before finishing", async () => {
		const stale = JSON.stringify({ pid: deadPid(), token: "stale-token", ts: Date.now() });
		fs.writeFileSync(lockPath, stale);

		// The first claims the stale lock, each later one the claim of the one before.
		for (const name of ["first", "second", "third"]) {
			const { child, exited } = startStopped(name, ".registry.lock");
			try {
				await expect(touch("ours", 50)).rejects.toThrow("Timed out acquiring workspace registry lock");
				expect(fs.readFileSync(lockPath, "utf8")).toBe(stale);
			} finally {
				child.kill("SIGKILL");
				await exited;
			}
		}
		expect(lockFiles().filter((name) => name.endsWith(".claim"))).toHaveLength(3);

		await touch("ours");
		expect(await names()).toEqual(["ours"]);
		expect(lockFiles()).toEqual([]);
	});

	it.each<[format: string, content: (pid: number) => string]>([
		["a bare PID", (pid) => String(pid)],
		["PID, token and time, as the version without claims wrote it", (pid) => JSON.stringify({ pid, token: "old", ts: Date.now() })],
	])("recovers a dead process's lock in the format %s", async (_format, content) => {
		fs.writeFileSync(lockPath, content(deadPid()));
		await touch("ours");
		expect(await names()).toEqual(["ours"]);
		expect(lockFiles()).toEqual([]);
	});

	it("recovers an empty lock only once it is past the stale age", async () => {
		fs.writeFileSync(lockPath, "");
		await expect(touch("ours", 50)).rejects.toThrow("Timed out acquiring workspace registry lock (unknown owner)");
		const aged = new Date(Date.now() - 31_000);
		fs.utimesSync(lockPath, aged, aged);
		await touch("ours");
		expect(await names()).toEqual(["ours"]);
		expect(lockFiles()).toEqual([]);
	});

	it.each(["ENOTSUP", "EPERM"])("locks and recovers without hard links (%s)", async (code) => {
		vi.mocked(fs.linkSync).mockImplementation(() => { throw Object.assign(new Error("no hard links"), { code }); });
		fs.writeFileSync(lockPath, JSON.stringify({ pid: deadPid(), token: "stale-token", ts: Date.now() }));
		await touch("recovered");
		await touch("created");
		expect(await names()).toEqual(["created", "recovered"]);
		expect(lockFiles()).toEqual([]);
	});
});
