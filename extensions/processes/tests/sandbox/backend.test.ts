import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SandboxPolicy, ShellLaunch } from "../../../sandbox-contract.ts";
import { prepare, probe } from "../../src/sandbox/backend.ts";

const empty: SandboxPolicy = { writableDirectories: [], writableFiles: [], readOnly: [], fixed: [] };
const shell = (command: string, ...args: string[]): ShellLaunch => ({
	file: "/bin/bash", args: ["-o", "pipefail", "-c", command, "test", ...args], env: {},
});

it("fails closed when the native backend is unavailable even with a sandbox marker", async () => {
	vi.stubEnv("PI_SANDBOX", process.platform === "linux" ? "bubblewrap" : "seatbelt");
	const unavailable = vi.spyOn(fs, "accessSync").mockImplementation(() => { throw new Error("missing sandbox-exec"); });
	try {
		const reason = process.platform === "darwin" ? /missing sandbox-exec/
			: process.platform === "linux" ? /Linux Bubblewrap.*\/usr\/bin\/bwrap/ : /unsupported/;
		expect(() => prepare(empty, shell("true"))).toThrow(reason);
		await expect(probe()).rejects.toThrow(reason);
	} finally {
		unavailable.mockRestore();
		vi.unstubAllEnvs();
	}
});

describe.runIf(process.platform === "darwin")("native macOS write sandbox", () => {
	// Seatbelt cannot be nested. Policy validation can still run inside a sandbox.
	const onHost = process.env.PI_SANDBOX !== "seatbelt";
	const itOnHost = it.runIf(onHost);
	let root: string;
	let project: string;
	let tmp: string;
	let outside: string;
	let policy: SandboxPolicy;
	let env: NodeJS.ProcessEnv;

	beforeEach(() => {
		root = fs.mkdtempSync("/private/tmp/pi-backend-");
		project = path.join(root, "project");
		tmp = path.join(root, "tmp");
		outside = path.join(root, "outside");
		for (const dir of [project, tmp, outside]) fs.mkdirSync(dir);
		policy = { ...empty, writableDirectories: [project, tmp] };
		env = { PATH: "/usr/bin:/bin", LC_ALL: "C", HOME: outside, TMPDIR: tmp };
	});

	afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

	function run(launch: ShellLaunch) {
		const result = spawnSync(launch.file, launch.args, {
			cwd: project, env: launch.env, encoding: "utf8", timeout: 5000, maxBuffer: 8192,
		});
		if (result.error) throw result.error;
		return { status: result.status, stdout: result.stdout, stderr: result.stderr };
	}
	function sandbox(command: string, ...args: string[]) {
		return run(prepare(policy, { ...shell(command, ...args), env }));
	}

	it("allows numbered /dev/fd descriptors in the profile", () => {
		const launch = prepare(empty, shell("true"));
		const profile = launch.args[launch.args.indexOf("-p") + 1];
		expect(profile).toContain('(regex #"^/dev/fd/[0-9]+$")');
		expect(profile).not.toContain('(literal "/dev/fd/1")');
		expect(profile).not.toContain('(literal "/dev/fd/2")');
	});

	itOnHost("probes writable and read-only subtrees, exact files, sibling denial and fixed entries", async () => {
		await expect(probe()).resolves.toBeUndefined();
	});

	itOnHost("keeps policy strings, command text and arguments separate and constrains descendants", () => {
		const strange = path.join(root, 'a "quote" \\ =\n)) (allow file-write*) ; $HOME 漢字');
		const sibling = path.join(outside, "control");
		fs.mkdirSync(strange);
		fs.symlinkSync(outside, path.join(project, "link"));
		policy.writableDirectories.push(strange);
		const command = `printf '%s' "$2" > "$1/ok" && /bin/bash -c 'printf denied > link/control'`;
		const value = "$(exit 42) ; ' ` \\ \n";
		env.HTTP_PROXY = "http://127.0.0.1:1";
		const original = { ...shell(command, strange, value), env };
		const launch = prepare(policy, original);
		expect(launch.file).toBe("/usr/bin/sandbox-exec");
		expect(launch.args.slice(launch.args.indexOf("--") + 1)).toEqual([original.file, ...original.args]);
		const profile = launch.args[launch.args.indexOf("-p") + 1];
		expect(profile).not.toContain(strange);
		expect(profile).not.toContain(command);
		expect(launch.env).toEqual({ ...env, PI_SANDBOX: "seatbelt", CLANG_MODULE_CACHE_PATH: path.join(tmp, "pi-clang-modules") });
		expect(env.PI_SANDBOX).toBeUndefined();
		expect(env.CLANG_MODULE_CACHE_PATH).toBeUndefined();
		expect(run({ ...shell('printf original > "$1"', sibling), env }).status).toBe(0);
		expect(run(launch)).toMatchObject({ status: 1, stderr: expect.stringContaining("Operation not permitted") });
		expect(fs.readFileSync(path.join(strange, "ok"), "utf8")).toBe(value);
		expect(sandbox('ln "$1" linked', sibling).stderr).toContain("Operation not permitted");
		expect(fs.readFileSync(sibling, "utf8")).toBe("original");
	});

	itOnHost("preserves an explicit Clang cache without granting it or an untrusted TMPDIR", () => {
		env.TMPDIR = outside;
		env.CLANG_MODULE_CACHE_PATH = path.join(outside, "modules");
		const command = 'printf "%s" "$CLANG_MODULE_CACHE_PATH"; mkdir "$CLANG_MODULE_CACHE_PATH"';
		expect(sandbox(command)).toMatchObject({ status: 1, stdout: env.CLANG_MODULE_CACHE_PATH });
		expect(fs.existsSync(env.CLANG_MODULE_CACHE_PATH)).toBe(false);
		delete env.CLANG_MODULE_CACHE_PATH;
		expect(prepare(policy, { ...shell("true"), env }).env.CLANG_MODULE_CACHE_PATH).toBeUndefined();
	});

	it("rejects noncanonical roots, substituted links, devices and changes of grant type", () => {
		const alias = path.join(root, "alias");
		fs.symlinkSync(outside, alias);
		for (const file of ["/", "//", ".", "", "/dev", "/dev/fd", `${project}/..`, `${project}/`, `${project}\0`, `${project}\ud800`, alias]) {
			expect(() => prepare({ ...empty, writableDirectories: [file] }, shell("true"))).toThrow();
		}
		for (const file of [outside, alias, path.join(alias, "missing"), path.join(outside, "missing", "file")]) {
			expect(() => prepare({ ...empty, writableFiles: [file] }, shell("true"))).toThrow();
		}
		expect(() => prepare({ ...policy, readOnly: [alias] }, shell("true"))).toThrow();
	});

	itOnHost("allows only a regular file at the approved name, including an initially missing file", () => {
		const file = path.join(outside, "one");
		policy.writableFiles = [file];
		for (const command of ["mkdir", "mkfifo", "ln -s /dev/null"]) {
			expect(sandbox(`${command} "$1"`, file).stderr).toContain("Operation not permitted");
			expect(fs.existsSync(file)).toBe(false);
		}
		expect(sandbox('printf new > "$1"', file).status).toBe(0);
		expect(sandbox('printf changed > "$1" && printf denied > "$HOME/sibling"', file).status).toBe(1);
		expect(fs.readFileSync(file, "utf8")).toBe("changed");
		expect(fs.existsSync(path.join(outside, "sibling"))).toBe(false);
	});

	itOnHost.for([
		{ style: "different case", name: "Notes", alias: "notes" },
		{ style: "decomposed Unicode", name: "Café", alias: "Café".normalize("NFD") },
	])("keeps exact grants and read-only subtrees scoped through $style aliases", ({ name, alias }, { skip }) => {
		const file = path.join(outside, name);
		const sibling = `${file}-sibling`;
		const protectedDir = path.join(project, name);
		const child = path.join(protectedDir, "child");
		fs.mkdirSync(protectedDir);
		for (const target of [file, sibling, child]) fs.writeFileSync(target, "original");
		const fileAlias = path.join(outside, alias);
		const siblingAlias = `${fileAlias}-sibling`;
		const childAlias = path.join(project, alias, "child");
		if (!fs.existsSync(fileAlias)) skip("This volume distinguishes the two spellings.");
		for (const [target, spelling] of [[file, fileAlias], [sibling, siblingAlias], [child, childAlias]]) {
			const { dev, ino } = fs.statSync(target);
			expect(fs.statSync(spelling)).toMatchObject({ dev, ino });
		}
		policy.writableFiles = [fs.realpathSync.native(file)];
		policy.readOnly = [fs.realpathSync.native(protectedDir)];
		expect(sandbox('printf ok > "$1"', fileAlias).status).toBe(0);
		expect(fs.readFileSync(file, "utf8")).toBe("ok");
		for (const denied of [siblingAlias, childAlias]) {
			expect(sandbox('printf wrong > "$1"', denied)).toMatchObject({ status: 1, stderr: expect.stringContaining("Operation not permitted") });
		}
		expect(fs.readFileSync(sibling, "utf8")).toBe("original");
		expect(fs.readFileSync(child, "utf8")).toBe("original");
	});

	itOnHost("orders overlapping workspace and Git grants by specificity and preserves fixed entries", () => {
		const pi = path.join(project, ".pi");
		const ws = path.join(pi, "workspaces");
		const owned = path.join(ws, "owned");
		const peer = path.join(ws, "peer");
		const herder = path.join(owned, ".git/herder");
		const slot = path.join(herder, "slot");
		const registry = path.join(ws, ".registry.json");
		for (const dir of [slot, peer]) fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(registry, "original");
		policy.writableDirectories = [slot, owned, project, tmp];
		policy.readOnly = [herder, ws, registry, path.join(slot, "private")];
		policy.fixed = [project, pi, ws, owned, slot];
		expect(sandbox('cd "$1" && mkdir a && mv a b && rmdir b && printf ok > result', owned).status).toBe(0);
		expect(sandbox('printf ok > "$1/data" && rm "$1/data"', slot).status).toBe(0);
		for (const file of [registry, path.join(peer, "new"), path.join(ws, "policy.json"), path.join(herder, "other"), path.join(slot, "private")]) {
			expect(sandbox('printf denied > "$1"', file).stderr).toContain("Operation not permitted");
		}
		expect(fs.readFileSync(registry, "utf8")).toBe("original");
		expect(sandbox('rmdir "$1"', slot).stderr).toContain("Operation not permitted");
		for (const entry of policy.fixed) {
			expect(sandbox('mv "$1" "$TMPDIR/moved"', entry).status).toBe(1);
			expect(fs.existsSync(entry)).toBe(true);
		}
	});

	itOnHost("matches pipes, stream redirects, tee, dd and tty behavior including fd 3", () => {
		const streams = `set -e
			printf 1 >/dev/stdout; printf 2 >/dev/stderr; printf 3 >/dev/fd/1; printf 4 >/dev/fd/2
			printf 5 >/dev/zero; printf 6 | tee /dev/stderr /dev/null; printf 7 | dd of=/dev/stdout count=1 2>/dev/null`;
		const control = run({ ...shell(streams), env });
		expect(control).toEqual({ status: 0, stdout: "1367", stderr: "246" });
		expect(sandbox(streams)).toEqual(control);
		const tty = ": >/dev/tty";
		expect(sandbox(tty)).toEqual(run({ ...shell(tty), env }));
		const other = "exec 3>&1; printf t >/dev/fd/3";
		expect(run({ ...shell(other), env }).status).toBe(0);
		expect(sandbox(other)).toEqual(run({ ...shell(other), env }));
		expect(sandbox('printf ok | tee /dev/null "$HOME/denied"')).toMatchObject({ status: 1, stdout: "ok" });
		expect(fs.existsSync(path.join(outside, "denied"))).toBe(false);
	});

	itOnHost("allows output process substitution inside writable directories", async () => {
		const tee = "printf sub | tee >(cat)";
		expect(sandbox(tee)).toMatchObject({ status: 0, stdout: "subsub" });
		const script = "exec > >(tee build.log) 2>&1\nprintf 'recorded\\n'";
		expect(sandbox(script)).toMatchObject({ status: 0, stdout: "recorded\n" });
		const log = path.join(project, "build.log");
		await vi.waitFor(() => expect(fs.readFileSync(log, "utf8")).toBe("recorded\n"), { timeout: 5000 });
	});

	itOnHost("denies output process substitution to an unwritable log path", () => {
		const denied = sandbox('exec > >(tee "$HOME/build.log") 2>&1\nprintf denied');
		expect(denied.stderr).toContain("Operation not permitted");
		expect(fs.existsSync(path.join(outside, "build.log"))).toBe(false);
	});

	itOnHost("cannot write through a read-only descriptor on an outside file", () => {
		const target = path.join(outside, "read-only");
		fs.writeFileSync(target, "original");
		const result = sandbox('exec 3<"$1"; printf changed >/dev/fd/3', target);
		expect(result.status).not.toBe(0);
		expect(fs.readFileSync(target, "utf8")).toBe("original");
	});

	const python = ["/opt/homebrew/bin/python3", "/Library/Developer/CommandLineTools/usr/bin/python3"].find(fs.existsSync);
	it.runIf(onHost && python)("transfers bytes through a PTY with only the master and numbered slave rules", () => {
		const script = `import os, pty, select
master, slave = pty.openpty()
os.write(slave, b'hi')
assert select.select([master], [], [], 1)[0] and os.read(master, 2) == b'hi'
os.close(slave)
os.close(master)`;
		const result = sandbox('"$1" -I -S -B -c "$2"', python!, script);
		expect(result.status, result.stderr).toBe(0);
	});

	itOnHost("permits only the system ps exception and keeps its caller, redirects, pipes and namesakes confined", () => {
		const command = "/bin/ps -p $$ -o pid=";
		const launch = prepare(policy, { ...shell(command), env });
		const profile = launch.args.indexOf("-p") + 1;
		const exception = '(allow process-exec (with no-sandbox) (literal "/bin/ps"))';
		if (fs.lstatSync("/bin/ps").mode & 0o4000) {
			expect(launch.args[profile].split("no-sandbox")).toHaveLength(2);
			const args = [...launch.args];
			args[profile] = args[profile].replace(exception, "");
			expect(run({ ...launch, args })).toMatchObject({ status: 126, stderr: expect.stringContaining("Operation not permitted") });
		}
		expect(run(launch)).toMatchObject({ status: 0, stdout: expect.stringMatching(/^\s*\d+\s*$/) });
		const denied = path.join(outside, "control");
		fs.writeFileSync(denied, "original");
		fs.writeFileSync(path.join(project, "ps"), '#!/bin/sh\nprintf wrong > "$1"\n', { mode: 0o700 });
		for (const script of [`${command} > "$1"`, `${command} && printf wrong > "$1"`, `${command} | /bin/sh -c 'read pid && printf wrong > "$1"' sh "$1"`, './ps "$1"']) {
			expect(sandbox(script, denied).stderr).toContain("Operation not permitted");
			expect(fs.readFileSync(denied, "utf8")).toBe("original");
		}
	});
});
