import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { groupAlive, pidAlive, terminateGroup } from "../../src/core/group.ts";
import { isLive } from "../../src/format.ts";
import { isLiveStatus, type ProcessInfo, type ProcessStatus } from "../../src/types.ts";

afterEach(() => {
	vi.restoreAllMocks();
});

function errno(code: string): NodeJS.ErrnoException {
	const error = new Error(code) as NodeJS.ErrnoException;
	error.code = code;
	return error;
}

describe("pidAlive and groupAlive", () => {
	it("probes pid and -pgid with signal 0", () => {
		const killSpy = vi.spyOn(process, "kill").mockReturnValue(true);
		expect(pidAlive(1234)).toBe(true);
		expect(groupAlive(5678)).toBe(true);
		expect(killSpy).toHaveBeenNthCalledWith(1, 1234, 0);
		expect(killSpy).toHaveBeenNthCalledWith(2, -5678, 0);
	});

	it("preserves ESRCH, EPERM, and rethrow semantics for both helpers", () => {
		const killSpy = vi.spyOn(process, "kill");

		killSpy.mockImplementation(() => {
			throw errno("ESRCH");
		});
		expect(pidAlive(42)).toBe(false);
		expect(groupAlive(42)).toBe(false);

		killSpy.mockImplementation(() => {
			throw errno("EPERM");
		});
		expect(pidAlive(42)).toBe(true);
		expect(groupAlive(42)).toBe(true);

		const unexpected = errno("EINVAL");
		killSpy.mockImplementation(() => {
			throw unexpected;
		});
		expect(() => pidAlive(42)).toThrow(unexpected);
		expect(() => groupAlive(42)).toThrow(unexpected);
	});
});

describe("terminateGroup", () => {
	/** A group whose only member has exited but stays unreaped until `end` stops its parent. */
	async function zombieGroup() {
		// Replacing the shell leaves a parent that never waits for the job.
		const parent = spawn("/bin/sh", ["-c", "set -m; sleep 0.5 & echo $!; exec sleep 30"], { stdio: ["ignore", "pipe", "ignore"] });
		const exit = once(parent, "exit");
		const pgid = Number(String((await once(parent.stdout, "data"))[0]).trim());
		await delay(1000);
		return { pgid, end: async () => { parent.kill("SIGKILL"); await exit; } };
	}

	it("keeps polling a group that only has unreaped members, which macOS refuses to signal", async () => {
		const { pgid, end } = await zombieGroup();
		try {
			expect(groupAlive(pgid)).toBe(true);
			const terminated = terminateGroup(pgid, 5000);
			terminated.catch(() => {});
			await end();
			expect(await terminated).toBe("terminated");
		} finally {
			await end();
		}
	});

	it("reports such a group as stuck when it stays", async () => {
		const { pgid, end } = await zombieGroup();
		try {
			expect(await terminateGroup(pgid, 100)).toBe("stuck");
		} finally {
			await end();
		}
	});

	it("reports a group as killed when only SIGKILL is refused, and still fails on other errors", async () => {
		let killed = false;
		let code = "EPERM";
		vi.spyOn(process, "kill").mockImplementation((_pid, signal) => {
			if (signal === "SIGKILL") {
				killed = true;
				throw errno(code);
			}
			if (killed) throw errno("ESRCH");
			return true;
		});
		expect(await terminateGroup(4242, 0)).toBe("killed");
		killed = false;
		code = "EINVAL";
		await expect(terminateGroup(4242, 0)).rejects.toThrow("EINVAL");
	});
});

describe("isLiveStatus", () => {
	it.each<[ProcessStatus, boolean]>([
		["starting", true],
		["running", true],
		["ready", true],
		["stopping", true],
		["exited", false],
		["stopped", false],
	])("classifies %s as live=%s consistently with format.isLive", (status, expected) => {
		expect(isLiveStatus(status)).toBe(expected);
		const info: ProcessInfo = {
			id: "p_0001",
			name: "dev",
			command: "true",
			cwd: "/tmp",
			owner: "test",
			pid: 1,
			status,
			startedAt: 0,
			urls: [],
			logPath: "/tmp/p_0001.log",
			logBytes: 0,
			restarts: 0,
			attached: false,
		};
		expect(isLive(info)).toBe(expected);
	});
});
