import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { prepare, probe } from "../../src/sandbox/backend.ts";

it.runIf(process.platform === "linux" && process.env.PI_SANDBOX !== "bubblewrap")(
	"enforces real Bubblewrap mounts, including in-place-only file grants, or reports an unavailable host",
	async ({ skip }) => {
		// Check host capability independently. Once this succeeds a production probe failure must fail the test.
		const env = { PATH: "/usr/bin:/bin", LC_ALL: "C" };
		const binary = "/usr/bin/bwrap";
		const entry = fs.lstatSync(binary, { throwIfNoEntry: false });
		if (!entry?.isFile() || entry.mode & 0o6000) {
			await expect(probe()).rejects.toThrow(/Linux Bubblewrap.*\/usr\/bin\/bwrap/);
			return skip("No regular non-setid /usr/bin/bwrap on this host.");
		}
		const control = spawnSync(binary, [
			"--unshare-user", "--unshare-pid", "--ro-bind", "/", "/", "--dev-bind", "/dev", "/dev", "--proc", "/proc", "--", "/bin/true",
		], { cwd: "/tmp", env, encoding: "utf8", timeout: 5000 });
		if ((control.error as NodeJS.ErrnoException | undefined)?.code === "EACCES" ||
			(control.status === 1 && /namespace|operation not permitted|permission denied|unknown option/i.test(control.stderr))) {
			await expect(probe()).rejects.toThrow(/Linux Bubblewrap/);
			return skip(`Host cannot run Bubblewrap namespaces. ${control.stderr?.trim() || control.error?.message}`);
		}
		if (control.error) throw control.error;
		expect(control.status, control.stderr).toBe(0);
		await expect(probe()).resolves.toBeUndefined();

		const root = fs.mkdtempSync("/tmp/pi-bwrap-exact-");
		try {
			const target = join(root, "target");
			const staged = join(root, "staged");
			fs.writeFileSync(target, "original");
			fs.writeFileSync(staged, "replacement");
			const before = fs.lstatSync(target, { bigint: true });
			const launch = prepare({ writableDirectories: [], writableFiles: [target], readOnly: [], fixed: [] }, {
				file: process.execPath, env, args: ["-e", `
					const assert = require('node:assert/strict');
					const fs = require('node:fs');
					assert.equal(process.env.PI_SANDBOX, 'bubblewrap');
					fs.writeFileSync('target', 'updated');
					assert.throws(() => fs.renameSync('staged', 'target'), /EROFS|EBUSY|EXDEV/);
					assert.throws(() => fs.writeFileSync('sibling', 'wrong'), /EROFS/);`],
			});
			launch.revalidate?.();
			const result = spawnSync(launch.file, launch.args, { cwd: root, env: launch.env, encoding: "utf8", timeout: 5000 });
			if (result.error) throw result.error;
			expect(result.status, result.stderr).toBe(0);
			expect(fs.lstatSync(target, { bigint: true }).ino).toBe(before.ino);
			expect(fs.readFileSync(target, "utf8")).toBe("updated");
			expect(fs.readFileSync(staged, "utf8")).toBe("replacement");
			expect(fs.existsSync(join(root, "sibling"))).toBe(false);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	}, 20_000,
);
