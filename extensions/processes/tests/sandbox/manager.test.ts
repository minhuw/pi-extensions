import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GroupHold, LaunchGate, PreparedLaunch, SandboxOperation, ShellLaunch } from "../../../sandbox-contract.ts";
import { groupAlive, pidAlive } from "../../src/core/group.ts";
import { createProcessManager } from "../../src/manager.ts";
import type { StartOptions } from "../../src/types.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

function setup(maxLive = 1) {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "process-gate-"));
	const manager = createProcessManager({ stateDir: path.join(cwd, "state"), shell: { shell: "/bin/sh", args: ["-c"] }, maxLive });
	const options: StartOptions = { command: "exec sleep 30", cwd, owner: "session-id", name: "service", ready: false };
	cleanups.push(async () => {
		try {
			await manager.shutdown();
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});
	return { manager, options };
}

function gate(overrides: Partial<LaunchGate> = {}, key = "off"): LaunchGate {
	return {
		owner: "stable-owner",
		async prepare(_operation, launch) {
			return { key, launch, async commit(spawn) { return spawn(); } };
		},
		...overrides,
	};
}

function recordingHold() {
	return {
		started: vi.fn<GroupHold["started"]>(async () => {}),
		finish: vi.fn<GroupHold["finish"]>(async () => {}),
	};
}

function withHold(hold: GroupHold, prepare = (shell: ShellLaunch) => shell) {
	return gate({
		async prepare(_operation, shell) {
			return { key: "on", launch: prepare(shell), async commit(spawn) { return spawn(hold); } };
		},
	});
}

function barrier() {
	let open!: () => void;
	const wait = new Promise<void>((resolve) => { open = resolve; });
	return { wait, open };
}

describe("invocation identity and reuse", () => {
	it("keeps owner identity even with the sandbox off and requires a fresh policy match before reuse", async () => {
		const { manager, options } = setup();
		expect(manager.sandboxVersion).toBe(1);
		const first = await manager.start(options, gate());
		expect(first.process.owner).toBe(options.owner);
		expect(JSON.stringify(manager.list())).not.toContain("stable-owner");
		const copied = gate({ owner: "same-id-different-session" });
		for (const other of [undefined, copied]) {
			await expect(manager.start(options, other)).rejects.toThrow(/owner/);
			await expect(manager.restart(first.process.id, other)).rejects.toThrow(/owner/);
		}
		await expect(manager.start({ ...options, owner: "other-session" }, gate())).rejects.toThrow(/owner/);
		await expect(manager.start(options, gate({}, "on"))).rejects.toThrow(/policy/);
		await expect(manager.start(options, gate({ async prepare() { throw new Error("revoked"); } }))).rejects.toThrow("revoked");
		const same = gate({
			async prepare(_operation, launch) {
				return { key: "off", launch, async commit() { throw new Error("must not commit a reuse"); } };
			},
		});
		expect(await manager.start(options, same)).toMatchObject({ reused: true, process: { pid: first.process.pid } });
		expect(groupAlive(first.process.pid!)).toBe(true);
	});

	it("never upgrades a standalone record using an invocation's gate", async () => {
		const { manager, options } = setup();
		const { process: standalone } = await manager.start(options);
		await expect(manager.start(options, gate({}, "on"))).rejects.toThrow(/owner/);
		await expect(manager.restart(standalone.id, gate())).rejects.toThrow(/owner/);
		expect(groupAlive(standalone.pid!)).toBe(true);
		await manager.stop(standalone.id);
		await expect(manager.restart(standalone.id, gate())).rejects.toThrow(/owner/);
	});

	it("passes the original bash operation and merged environment, then uses only the prepared snapshot", async () => {
		const { manager, options } = setup();
		const output: Buffer[] = [];
		const hold = recordingHold();
		const seen: SandboxOperation[] = [];
		const command = "echo original";
		let locked = false;
		hold.started.mockImplementation(async () => {
			expect(locked).toBe(false);
			await delay(30);
		});
		const bash = gate({
			async prepare(operation, shell) {
				seen.push(operation);
				expect(shell).toMatchObject({ file: "/bin/sh", args: ["-c", command], env: { PATH: process.env.PATH, EXTRA: "original" } });
				const launch = { file: "/bin/sh", args: ["-c", 'echo "$EXTRA"; echo stderr >&2; exit 9'], env: { EXTRA: "wrapped" } };
				return {
					key: "on", launch,
					async commit(spawn) {
						launch.args[1] = "exit 1";
						launch.env.EXTRA = "changed";
						locked = true;
						const result = spawn(hold);
						expect(result).not.toBeInstanceOf(Promise);
						// The command exits while commit is still pending.
						await delay(60);
						locked = false;
						return result;
					},
				};
			},
		});
		const input = { ...options, command, env: { EXTRA: "original" }, attached: true, onOutput: (chunk: Buffer) => output.push(chunk) };
		const pending = manager.start(input, bash);
		input.command = "exit 2";
		input.env.EXTRA = "changed";
		const { process: info } = await pending;
		expect(seen).toEqual([{ kind: "bash", command, cwd: options.cwd }]);
		expect(info).toMatchObject({ status: "exited", exitCode: 9, command });
		expect(Buffer.concat(output).toString().trim().split("\n").sort()).toEqual(["stderr", "wrapped"]);
		expect(hold.started).toHaveBeenCalledWith(info.pid);
		expect(hold.finish).toHaveBeenCalledExactlyOnceWith("gone");
		expect(hold.started).toHaveBeenCalledBefore(hold.finish);
	});
});

describe("reservations and replacement", () => {
	it("protects a pending start's name and capacity and releases both on denial", async () => {
		const { manager, options } = setup();
		const release = barrier();
		const first = manager.start(options, gate({ async prepare() { await release.wait; throw new Error("denied"); } }));
		try {
			expect(manager.list()).toEqual([]);
			await expect(manager.start(options, gate())).rejects.toThrow(/reserved/);
			await expect(manager.start({ ...options, name: "second" })).rejects.toThrow(/limit/);
		} finally {
			release.open();
		}
		await expect(first).rejects.toThrow("denied");
		expect((await manager.start(options, gate())).reused).toBe(false);
	});

	it("serializes authorization, keeps the old group on preflight denial, then replaces it at capacity", async () => {
		const { manager, options } = setup();
		const first = await manager.start(options, gate());
		const release = barrier();
		const entered = barrier();
		const actions: string[] = [];
		const denied = manager.restart(first.process.id, gate({
			async prepare() {
				actions.push("denied");
				entered.open();
				await release.wait;
				throw new Error("cancelled");
			},
		}));
		const rejected = expect(denied).rejects.toThrow("cancelled");
		const second = manager.restart(options.name!, gate({
			async prepare(operation, launch) {
				actions.push("accepted");
				expect(operation).toEqual({ kind: "restart", command: options.command, cwd: options.cwd });
				expect(groupAlive(first.process.pid!)).toBe(true);
				return { key: "new", launch, async commit(spawn) {
					expect(groupAlive(first.process.pid!)).toBe(false);
					return spawn();
				} };
			},
		}));
		try {
			await entered.wait;
			await expect(manager.start(options, gate())).rejects.toThrow(/reserved/);
			expect(actions).toEqual(["denied"]);
			expect(manager.get(first.process.id).status).toBe("running");
		} finally {
			release.open();
		}
		await rejected;
		const replacement = await second;
		expect(replacement).toMatchObject({ id: first.process.id, restarts: 1 });
		expect(actions).toEqual(["denied", "accepted"]);
		expect((await manager.start(options, gate({}, "new"))).process.pid).toBe(replacement.pid);
		await expect(manager.restart(first.process.id)).rejects.toThrow(/owner/);
	});

	it("keeps the slot and name while stopped and never retries a revoked final commit", async () => {
		const { manager, options } = setup();
		const hold = recordingHold();
		const first = await manager.start(options, withHold(hold));
		const entered = barrier();
		const release = barrier();
		const commit: PreparedLaunch["commit"] = vi.fn(async () => {
			entered.open();
			await release.wait;
			throw new Error("policy changed");
		});
		const restarting = manager.restart(first.process.id, gate({ async prepare(_operation, launch) { return { key: "on", launch, commit }; } }));
		try {
			await entered.wait;
			expect(manager.get(first.process.id).status).toBe("stopped");
			expect(hold.finish).toHaveBeenCalledExactlyOnceWith("gone");
			await expect(manager.start(options, gate())).rejects.toThrow(/reserved/);
			await expect(manager.start({ ...options, name: "other" })).rejects.toThrow(/limit/);
			expect(manager.clear()).toBe(0);
		} finally {
			release.open();
		}
		await expect(restarting).rejects.toThrow("policy changed");
		expect(commit).toHaveBeenCalledTimes(1);
		expect(manager.get(first.process.id)).toMatchObject({ status: "stopped", restarts: 0 });
		const blocker = await manager.start({ ...options, name: "other" });
		await expect(manager.restart(first.process.id, gate())).rejects.toThrow(/limit/);
		await manager.stop(blocker.process.id);
		expect((await manager.restart(first.process.id, gate())).restarts).toBe(1);
	});
});

describe("process-group holds", () => {
	it.each(["missing", "invalid"])("finishes a %s executable as not-started and releases the reservation", async (failure) => {
		const { manager, options } = setup();
		const hold = recordingHold();
		const bad = withHold(hold, (shell) => ({ ...shell, file: failure === "missing" ? path.join(options.cwd, "missing") : "\0" }));
		await expect(manager.start(options, bad)).rejects.toThrow();
		expect(hold.started).not.toHaveBeenCalled();
		expect(hold.finish).toHaveBeenCalledExactlyOnceWith("not-started");
		expect(manager.list()).toEqual([]);
		expect((await manager.start(options, gate())).reused).toBe(false);
	});

	it("kills the new group on failed registration and surfaces both launch and cleanup failures", async () => {
		const { manager, options } = setup();
		const hold = recordingHold();
		hold.started.mockRejectedValue(new Error("registration failed"));
		hold.finish.mockRejectedValue(new Error("cleanup failed"));
		await expect(manager.start(options, withHold(hold))).rejects.toThrow(/registration failed.*cleanup failed/);
		const pid = hold.started.mock.calls[0][0];
		expect(groupAlive(pid)).toBe(false);
		expect(hold.finish).toHaveBeenCalledExactlyOnceWith("gone");
		expect(manager.list()).toEqual([]);
	});

	it("does not orphan a spawned group if the commit itself fails after spawning", async () => {
		const { manager, options } = setup();
		const hold = recordingHold();
		const input = { ...options, command: "echo $$ > shell.pid; exec sleep 30" };
		const postSpawnFailure = gate({
			async prepare(_operation, launch) {
				return { key: "on", launch, async commit(spawn) {
					spawn(hold);
					await vi.waitFor(() => expect(fs.existsSync(path.join(options.cwd, "shell.pid"))).toBe(true));
					throw new Error("lock release failed");
				} };
			},
		});
		await expect(manager.start(input, postSpawnFailure)).rejects.toThrow("lock release failed");
		const pid = Number(fs.readFileSync(path.join(options.cwd, "shell.pid"), "utf8"));
		expect(groupAlive(pid)).toBe(false);
		expect(hold.started).toHaveBeenCalledExactlyOnceWith(pid);
		expect(hold.finish).toHaveBeenCalledExactlyOnceWith("gone");
		expect(manager.list()).toEqual([]);
	});

	it("reports a failed hold release when a short command finishes during start", async () => {
		const { manager, options } = setup();
		const hold = recordingHold();
		hold.finish.mockRejectedValue(new Error("hold release failed"));
		const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
		await expect(manager.start({ ...options, command: "exit 0" }, withHold(hold))).rejects.toThrow("hold release failed");
		expect(warning).toHaveBeenCalledWith(expect.stringContaining("hold release failed"));
		expect(hold.finish).toHaveBeenCalledExactlyOnceWith("gone");
		expect(manager.list()).toEqual([]);
	});

	it("retains a detached run's hold after its shell exits until the last descendant has exited", async () => {
		const { manager, options } = setup();
		const hold = recordingHold();
		const input = { ...options, attached: true, command: "(trap '' TERM; exec sleep 30) >/dev/null 2>&1 & echo $!; sleep 0.35" };
		const { process: info } = await manager.start(input, withHold(hold));
		expect(manager.detach(info.id).pid).toBe(info.pid);
		const descendant = Number((await manager.logs(info.id)).lines[0]);
		await vi.waitFor(() => expect(pidAlive(info.pid!)).toBe(false));
		expect(pidAlive(descendant)).toBe(true);
		expect(hold.finish).not.toHaveBeenCalled();
		await vi.waitFor(() => expect(hold.finish).toHaveBeenCalledExactlyOnceWith("gone"), { timeout: 3000 });
		expect(pidAlive(descendant)).toBe(false);
		expect(groupAlive(info.pid!)).toBe(false);
	});

	it("waits for the terminating group and the old hold before starting the next group", async () => {
		const { manager, options } = setup();
		const old = recordingHold();
		const replacement = recordingHold();
		const release = barrier();
		const entered = barrier();
		let groupWasGone = false;
		old.finish.mockImplementation(async () => {
			groupWasGone = !groupAlive(old.started.mock.calls[0][0]);
			entered.open();
			await release.wait;
		});
		const input = { ...options, command: "(trap 'sleep .3; exit 0' TERM; while :; do sleep 1; done) >/dev/null 2>&1 & wait" };
		const first = await manager.start(input, withHold(old));
		const restarted = manager.restart(first.process.id, withHold(replacement));
		try {
			await entered.wait;
			expect(groupWasGone).toBe(true);
			expect(replacement.started).not.toHaveBeenCalled();
		} finally {
			release.open();
		}
		const next = await restarted;
		expect(replacement.started).toHaveBeenCalledExactlyOnceWith(next.pid);
		expect(replacement.finish).not.toHaveBeenCalled();
		await manager.shutdown();
		expect(old.finish).toHaveBeenCalledExactlyOnceWith("gone");
		expect(replacement.finish).toHaveBeenCalledExactlyOnceWith("gone");
	});

	it("marks an uncertain group unknown and refuses to replace it", async () => {
		const { manager, options } = setup();
		const hold = recordingHold();
		const { process: info } = await manager.start(options, withHold(hold));
		const kill = process.kill.bind(process);
		const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
		vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
			if (pid === -info.pid! && signal === 0) throw new Error("group probe failed");
			return kill(pid, signal);
		});
		kill(info.pid!, "SIGKILL");
		await vi.waitFor(() => expect(hold.finish).toHaveBeenCalledExactlyOnceWith("unknown"));
		await expect(manager.restart(info.id, gate())).rejects.toThrow(/group probe failed/);
		expect(warning).toHaveBeenCalledWith(expect.stringContaining("group probe failed"));
		expect(manager.get(info.id).restarts).toBe(0);
	});
});

describe("shutdown", () => {
	it("abandons unanswered preflight without running a late reply", async () => {
		const { manager, options } = setup();
		const release = barrier();
		const commit = vi.fn(async () => { throw new Error("late commit"); });
		const starting = manager.start(options, gate({ async prepare(_operation, launch) {
			await release.wait;
			return { key: "on", launch, commit };
		} }));
		const rejected = expect(starting).rejects.toThrow(/shutting down/);
		try {
			await Promise.all([manager.shutdown(), rejected]);
		} finally {
			release.open();
		}
		await delay(10);
		expect(commit).not.toHaveBeenCalled();
		expect(manager.list()).toEqual([]);
	});

	it("rechecks shutdown inside the commit callback before creating the group", async () => {
		const { manager, options } = setup();
		const entered = barrier();
		const release = barrier();
		const hold = recordingHold();
		const starting = manager.start(options, gate({ async prepare(_operation, launch) {
			return { key: "on", launch, async commit(spawn) {
				entered.open();
				await release.wait;
				return spawn(hold);
			} };
		} }));
		await entered.wait;
		const rejected = expect(starting).rejects.toThrow(/shutting down/);
		const done = manager.shutdown();
		release.open();
		await Promise.all([done, rejected]);
		expect(hold.started).not.toHaveBeenCalled();
		expect(hold.finish).toHaveBeenCalledExactlyOnceWith("not-started");
		expect(manager.list()).toEqual([]);
	});
});
