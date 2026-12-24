import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { SandboxPolicy, ShellLaunch } from "../../../sandbox-contract.ts";

const BWRAP = "/usr/bin/bwrap";

// Directory contents (especially /tmp and the registry) can change between prepare and spawn.
function identity(entry: fs.BigIntStats): string {
	return `${entry.dev}:${entry.ino}:${entry.birthtimeNs}:${entry.isDirectory()}`;
}

function executable(): string {
	try {
		fs.accessSync(BWRAP, fs.constants.X_OK);
		const entry = fs.lstatSync(BWRAP, { bigint: true });
		if (!entry.isFile() || (entry.mode & 0o6000n)) throw new Error("Expected a regular, non-setid executable.");
		return identity(entry);
	} catch (error) {
		throw new Error(`Linux Bubblewrap requires an executable ${BWRAP} without setuid or setgid. If it is missing, the user can run /deps install bwrap or install the system's bubblewrap package.`, { cause: error });
	}
}

function source(file: string): fs.BigIntStats {
	const entry = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
	if (!entry) throw new Error(`Linux Bubblewrap requires an existing mount source at "${file}".`);
	if (!(entry.isDirectory() || (entry.isFile() && entry.nlink === 1n)) || fs.realpathSync.native(file) !== file) {
		throw new Error(`Expected a canonical directory or single-link regular file at "${file}".`);
	}
	return entry;
}

/** Each launch owns its observations until the synchronous commit under the Workspace lock. */
export function prepare(policy: SandboxPolicy, launch: ShellLaunch) {
	const binary = executable();
	const paths = new Set<string>();
	for (const group of [policy.writableDirectories, policy.writableFiles, policy.readOnly, policy.fixed]) {
		if (!Array.isArray(group)) throw new Error("Invalid sandbox policy.");
		for (const file of group) {
			if (typeof file !== "string" || /[\0\ud800-\udfff]/u.test(file) || !path.isAbsolute(file) || file === "/"
				|| path.resolve(file) !== file || /^\/(dev|proc|sys)(\/|$)/.test(file)) {
				throw new Error("Invalid Linux sandbox mount path.");
			}
			paths.add(file);
		}
	}
	// Share the network and the manager's process group. --die-with-parent would cut short TERM cleanup.
	// The host's /dev keeps GPUs and other devices usable. The user's own permissions still decide which ones open.
	const args = ["--unshare-user", "--unshare-pid", "--ro-bind", "/", "/", "--dev-bind", "/dev", "/dev", "--proc", "/proc"];
	const directories = new Set(policy.writableDirectories);
	const files = new Set(policy.writableFiles);
	const readOnly = new Set(policy.readOnly);
	const writable = new Map<string, boolean>();
	const observed = new Map<string, string>();
	for (const file of [...paths].sort((a, b) => a.length - b.length)) {
		const entry = source(file);
		if (directories.has(file) && !entry.isDirectory()) throw new Error(`Expected a sandbox directory at "${file}".`);
		if (files.has(file) && !entry.isFile()) throw new Error(`Expected an existing regular sandbox file at "${file}".`);
		const id = identity(entry);
		if (observed.has(id)) throw new Error(`Aliased sandbox mount at "${file}".`);
		observed.set(id, file);

		// Bind fixed ancestors such as .pi individually to prevent rename. Inherit only
		// the nearest mount's mode, including read-only overrides of broader grants.
		let parent = path.dirname(file);
		while (parent !== "/" && !writable.has(parent)) parent = path.dirname(parent);
		const allowed = !readOnly.has(file) && (directories.has(file) || files.has(file) || writable.get(parent) === true);
		writable.set(file, allowed);
		args.push(allowed ? "--bind" : "--ro-bind", file, file);
	}
	args.push("--", launch.file, ...launch.args);
	return {
		file: BWRAP, args, env: { ...launch.env, PI_SANDBOX: "bubblewrap" },
		revalidate() {
			if (executable() !== binary) throw new Error(`Linux Bubblewrap executable ${BWRAP} changed before launch.`);
			for (const [id, file] of observed) {
				if (identity(source(file)) !== id) throw new Error(`Linux sandbox mount changed before launch at "${file}".`);
			}
		},
	};
}

/** Verify actual host-visible effects on both sides of each boundary, all on the same filesystem. */
export async function probe(): Promise<void> {
	executable();
	if (fs.realpathSync.native("/tmp") !== "/tmp") throw new Error("Linux Bubblewrap requires a canonical /tmp.");
	const root = fs.mkdtempSync("/tmp/pi-bwrap-");
	try {
		const project = path.join(root, "project");
		const pi = path.join(project, ".pi");
		const store = path.join(pi, "workspaces");
		const owned = path.join(store, "owned");
		const protectedFile = path.join(store, "protected");
		const exact = path.join(root, "target");
		const sibling = path.join(root, "sibling");
		for (const dir of [project, pi, store, owned, path.join(project, "movable")]) fs.mkdirSync(dir);
		for (const file of [exact, sibling, protectedFile]) fs.writeFileSync(file, "original");
		const launch = prepare({ writableDirectories: [project, owned], writableFiles: [exact], readOnly: [store], fixed: [pi] }, {
			file: "/bin/sh",
			args: ["-ec", `
				printf ok > inside
				printf ok > .pi/inside
				printf ok > .pi/workspaces/owned/inside
				printf ok > ../target
				if printf wrong > ../sibling; then exit 11; fi
				if printf wrong > .pi/workspaces/protected; then exit 12; fi
				mv movable moved
				if mv .pi renamed; then exit 13; fi`],
			env: { HOME: root, PATH: "/usr/bin:/bin", TMPDIR: project, LC_ALL: "C" },
		});
		launch.revalidate();
		await promisify(execFile)(launch.file, launch.args, { cwd: project, env: launch.env, timeout: 5000, maxBuffer: 4096 });
		const expected = [project, pi, owned].map((dir) => path.join(dir, "inside"));
		if (![...expected, exact].every((file) => fs.readFileSync(file, "utf8") === "ok")
			|| ![sibling, protectedFile].every((file) => fs.readFileSync(file, "utf8") === "original")
			|| !fs.lstatSync(path.join(project, "moved")).isDirectory() || fs.existsSync(path.join(project, "renamed"))) {
			throw new Error("Unexpected sandbox write permissions.");
		}
	} catch (error) {
		const { code, signal, stderr } = error as { code?: string | number; signal?: string; stderr?: string };
		// Never echo the execFile error's command line. Only the probe runs with a controlled environment.
		const reason = stderr?.match(/^bwrap: .{1,300}/m)?.[0] ?? signal ?? (code !== undefined ? `status ${code}` : "unexpected write permissions");
		throw new Error(`Linux Bubblewrap failed its write protection probe (${reason}). Check unprivileged user and PID namespaces and bind mount support. If Ubuntu's AppArmor blocks them, the user can run /deps install bwrap.`, { cause: error });
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}
