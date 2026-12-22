import fs from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SANDBOX_EVENT, type SandboxPolicy, type SandboxRequest, type ShellLaunch } from "../../../sandbox-contract.ts";
import { bindSandbox } from "../../src/sandbox/adapter.ts";
import * as backend from "../../src/sandbox/backend.ts";
import * as linux from "../../src/sandbox/linux.ts";
import { createCtx, createPi, resetShared } from "../facade/fakes.ts";

const bwrap = "/usr/bin/bwrap";
const empty: SandboxPolicy = { writableDirectories: [], writableFiles: [], readOnly: [], fixed: [] };
const shell: ShellLaunch = { file: "/bin/sh", args: ["-c", "printf '%s' \"$1\"", "test", "--bind"], env: {} };

describe.runIf(process.platform !== "win32")("Linux Bubblewrap policy", () => {
	let root: string, project: string, binary: string, exact: string;

	beforeEach(() => {
		root = fs.realpathSync.native(fs.mkdtempSync("/tmp/pi-bwrap-policy-"));
		project = join(root, "project");
		binary = join(root, "bwrap");
		exact = join(root, "one");
		fs.mkdirSync(project);
		fs.writeFileSync(binary, "fixture");
		fs.writeFileSync(exact, "original");
		// Exercise real policy paths on macOS and Linux. Only the executable lookup is simulated.
		const { accessSync, lstatSync } = fs;
		vi.spyOn(fs, "accessSync").mockImplementation((file, mode) => {
			if (file !== bwrap) accessSync(file, mode);
		});
		vi.spyOn(fs, "lstatSync").mockImplementation((file, options) => lstatSync(file === bwrap ? binary : file, options));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		fs.rmSync(root, { recursive: true, force: true });
	});

	it("layers grants, required protections and inherited fixed ancestors without widening siblings", () => {
		const pi = join(project, ".pi");
		const store = join(pi, "workspaces");
		const owned = join(store, "owned");
		const peer = join(store, "peer");
		const pointer = join(owned, ".git");
		const common = join(project, ".git");
		const herder = join(common, "herder");
		const run = join(herder, "worktrees/run");
		const slot = join(run, "current");
		for (const dir of [owned, peer, slot]) fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(pointer, "gitdir: fixture");
		const launch = linux.prepare({
			writableDirectories: [owned, slot, common, project, store, project], writableFiles: [exact],
			readOnly: [pointer, store, herder], fixed: [slot, owned, store, pointer, run, pi, peer, root],
		}, shell);
		const rules = launch.args.slice(launch.args.indexOf("/proc") + 1, launch.args.indexOf("--"));
		const modes = new Map<string, string>();
		for (let i = 0; i < rules.length; i += 3) {
			expect(rules[i + 1]).toBe(rules[i + 2]);
			modes.set(rules[i + 1], rules[i]);
		}
		expect(modes.size * 3).toBe(rules.length);
		expect(modes).toEqual(new Map([
			[root, "--ro-bind"], [project, "--bind"], [pi, "--bind"], [store, "--ro-bind"],
			[owned, "--bind"], [peer, "--ro-bind"], [pointer, "--ro-bind"], [exact, "--bind"],
			[common, "--bind"], [herder, "--ro-bind"], [run, "--ro-bind"], [slot, "--bind"],
		]));
		for (const file of modes.keys()) {
			for (const parent of modes.keys()) {
				if (file.startsWith(`${parent}/`)) expect(rules.indexOf(file)).toBeGreaterThan(rules.indexOf(parent));
			}
		}
	});

	it("uses the verified namespace flags, keeps shell arguments separate and derives no mounts from the environment", () => {
		const strange = join(project, 'a "quote" \\ =\n--bind $HOME 漢字');
		fs.mkdirSync(strange);
		const env = { HOME: root, TMPDIR: root, PI_SANDBOX: "seatbelt", PATH: "/untrusted" };
		const launch = linux.prepare({ ...empty, writableDirectories: [strange] }, { ...shell, env });
		expect(fs.accessSync).toHaveBeenCalledWith(bwrap, fs.constants.X_OK);
		expect(launch.file).toBe(bwrap);
		expect(launch.args).toEqual([
			"--unshare-user", "--unshare-pid", "--ro-bind", "/", "/", "--dev-bind", "/dev", "/dev", "--proc", "/proc",
			"--bind", strange, strange, "--", shell.file, ...shell.args,
		]);
		expect(launch.env).toEqual({ ...env, PI_SANDBOX: "bubblewrap" });
		expect(env.PI_SANDBOX).toBe("seatbelt");
	});

	it("rejects missing grants and required protections without creating any target", () => {
		for (const key of Object.keys(empty)) {
			for (const file of [join(project, "missing"), join(project, ".pi/workspaces"), join(project, ".git/herder")]) {
				expect(() => linux.prepare({ ...empty, [key]: [file] }, shell)).toThrow(/existing mount source/);
			}
		}
		expect(fs.readdirSync(project)).toEqual([]);
	});

	it("rejects noncanonical, device, link and mistyped sources", () => {
		const alias = join(root, "alias");
		fs.symlinkSync(project, alias);
		fs.mkdirSync(join(project, "subdir"));
		for (const file of ["/", "//", "", ".", "/dev", "/dev/null", "/proc", "/sys", `${root}/`, `${root}/..`, `${root}\0`,
			`${root}\ud800`, alias, join(alias, "subdir"), exact]) {
			expect(() => linux.prepare({ ...empty, writableDirectories: [file] }, shell)).toThrow();
		}
		expect(() => linux.prepare({ ...empty, writableFiles: [project] }, shell)).toThrow(/regular/);
		fs.linkSync(exact, join(root, "hardlink"));
		for (const key of ["fixed", "readOnly", "writableFiles"]) {
			for (const file of [alias, exact, "/dev/tty"]) expect(() => linux.prepare({ ...empty, [key]: [file] }, shell)).toThrow();
		}
	});

	it("rejects loss or replacement of the executable even with the child marker", async () => {
		const launch = linux.prepare(empty, { ...shell, env: { PI_SANDBOX: "bubblewrap" } });
		fs.renameSync(binary, `${binary}-old`);
		fs.writeFileSync(binary, "new");
		expect(launch.revalidate).toThrow(/executable.*changed/);
		vi.mocked(fs.accessSync).mockImplementation(() => { throw new Error("unavailable"); });
		expect(launch.revalidate).toThrow(/Linux Bubblewrap.*\/usr\/bin\/bwrap/);
		expect(() => linux.prepare(empty, shell)).toThrow(/Linux Bubblewrap.*\/usr\/bin\/bwrap/);
		await expect(linux.probe()).rejects.toThrow(/Linux Bubblewrap.*\/usr\/bin\/bwrap/);
	});

	it("allows directory churn and in-place edits, but each source must still have its observed identity at commit", () => {
		const policy = { ...empty, writableDirectories: [root], writableFiles: [exact], fixed: [project] };
		const first = linux.prepare(policy, shell);
		fs.mkdirSync(join(root, "temporary"));
		fs.writeFileSync(exact, "edited");
		expect(first.revalidate).not.toThrow();
		fs.renameSync(exact, `${exact}-old`);
		fs.writeFileSync(exact, "new");
		const next = linux.prepare(policy, shell);
		expect(first.revalidate).toThrow(/changed before launch/);
		expect(next.revalidate).not.toThrow();
		fs.renameSync(project, `${project}-old`);
		fs.mkdirSync(project);
		expect(next.revalidate).toThrow(/changed before launch/);
	});

	it.each(["link", "directory", "hardlink", "missing"])("rejects a %s substituted for an exact grant", (kind) => {
		const launch = linux.prepare({ ...empty, writableFiles: [exact] }, shell);
		if (kind === "hardlink") fs.linkSync(exact, `${exact}-link`);
		else {
			fs.unlinkSync(exact);
			if (kind === "link") fs.symlinkSync(project, exact);
			if (kind === "directory") fs.mkdirSync(exact);
		}
		expect(launch.revalidate).toThrow();
	});

	it("rechecks even a read-only mount replaced inside the authorization commit before calling spawn", async () => {
		resetShared();
		vi.spyOn(backend, "probe").mockResolvedValue(undefined);
		vi.spyOn(backend, "prepare").mockImplementation(linux.prepare);
		const pi = createPi(), ctx = createCtx("linux");
		const authority = {
			owner: "owner", required: () => true,
			async authorize() {
				return {
					policy: { ...empty, readOnly: [project] },
					async commit<T>(spawn: () => T) {
						fs.renameSync(project, `${project}-old`);
						fs.mkdirSync(project);
						return spawn();
					},
				};
			},
		};
		pi.bus.on(SANDBOX_EVENT, (value) => {
			const request = value as SandboxRequest;
			if (request.target === "workspace" && request.session === ctx.sessionManager) request.reply(authority);
		});
		const binding = bindSandbox(pi.api.events, ctx.sessionManager);
		try {
			const pending = await binding.gate(ctx).prepare({ kind: "restart", command: "true", cwd: root }, shell);
			const spawn = vi.fn();
			await expect(pending.commit(spawn)).rejects.toThrow(/changed before launch/);
			expect(spawn).not.toHaveBeenCalled();
		} finally {
			binding.close();
			resetShared();
		}
	});
});
