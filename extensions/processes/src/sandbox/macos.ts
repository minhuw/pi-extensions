import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { SandboxPolicy, ShellLaunch } from "../../../sandbox-contract.ts";

const SANDBOX = "/usr/bin/sandbox-exec";
const DEVICES = [
	["/dev/null", 0x03000002],
	["/dev/zero", 0x03000003],
	["/dev/tty", 0x02000000],
] as const;

function requireBackend(): void {
	if (process.platform !== "darwin") throw new Error("The write sandbox requires macOS.");
	fs.accessSync(SANDBOX, fs.constants.X_OK);
}

// Do not normalize an approval into a different path. In particular a symlink,
// a missing parent or a file replaced by a directory cannot become a tree grant.
function checkPath(file: string, kind: keyof SandboxPolicy): void {
	if (typeof file !== "string" || /[\0\ud800-\udfff]/u.test(file) || !path.isAbsolute(file)
		|| file === "/" || path.resolve(file) !== file || file === "/dev" || file.startsWith("/dev/")) {
		throw new Error("Invalid sandbox policy path.");
	}
	const entry = fs.lstatSync(file, { throwIfNoEntry: false });
	if (kind === "writableDirectories" && !entry?.isDirectory()) throw new Error("Expected a sandbox directory.");
	if (kind === "writableFiles" && entry && !entry.isFile()) throw new Error("Expected a regular sandbox file.");
	let existing = entry ? file : path.dirname(file);
	// A protection may cover a future path such as .git/herder or a recovery file.
	if (!entry && (kind === "readOnly" || kind === "fixed")) {
		while (!fs.lstatSync(existing, { throwIfNoEntry: false })) existing = path.dirname(existing);
	}
	if (!entry && !fs.lstatSync(existing).isDirectory()) throw new Error("Expected a real sandbox parent directory.");
	if (fs.realpathSync.native(existing) !== existing) throw new Error("Expected a canonical sandbox path.");
}

function profile(policy: SandboxPolicy): string[] {
	const args: string[] = [];
	const rules = ["(version 1)", "(allow default)", "(deny file-write*)"];
	for (const [device, number] of DEVICES) {
		const stat = fs.lstatSync(device);
		if (!stat.isCharacterDevice() || stat.rdev !== number) throw new Error(`Unexpected sandbox device ${device}.`);
	}
	rules.push(`(allow file-write-data (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty")
		(literal "/dev/fd/1") (literal "/dev/fd/2") (literal "/dev/ptmx") (regex #"^/dev/ttys[0-9][0-9][0-9]$"))`);

	// Seatbelt refuses setuid exec (EPERM) even with an ordinary process-exec allow.
	// Only Apple's ps leaves the sandbox. Shell redirections and pipeline peers stay inside.
	const ps = fs.lstatSync("/bin/ps");
	if (!ps.isFile() || ps.uid !== 0 || (ps.mode & 0o022) !== 0 || fs.realpathSync.native("/bin/ps") !== "/bin/ps") {
		throw new Error("Expected the system /bin/ps.");
	}
	if (ps.mode & 0o4000) rules.push('(allow process-exec (with no-sandbox) (literal "/bin/ps"))');

	const entries = (["writableDirectories", "writableFiles", "readOnly", "fixed"] as const).flatMap((kind) => {
		if (!Array.isArray(policy[kind])) throw new Error("Invalid sandbox policy.");
		return [...new Set(policy[kind])].map((file) => ({ kind, file }));
	});
	// Last matching rule wins. Parents precede children, read-only wins ties,
	// and a fixed entry is never removable even in a reopened subtree.
	entries.sort((a, b) => Number(a.kind === "fixed") - Number(b.kind === "fixed") || a.file.length - b.file.length);
	for (const { kind, file } of entries) {
		checkPath(file, kind);
		// Only generated parameter names enter the program. Paths can contain
		// quotes, backslashes, newlines and even complete SBPL expressions.
		const key = `P${args.length}`;
		args.push(`-D${key}=${file}`);
		const param = `(param "${key}")`;
		switch (kind) {
			case "writableDirectories": rules.push(`(allow file-write* (subpath ${param}))`); break;
			case "writableFiles": rules.push(`(allow file-write* (require-all (literal ${param}) (vnode-type REGULAR-FILE)))`); break;
			case "readOnly": rules.push(`(deny file-write* (subpath ${param}))`); break;
			case "fixed": rules.push(`(deny file-write-unlink (literal ${param}))`); break;
		}
	}
	return [...args, "-p", rules.join("\n")];
}

export function prepare(policy: SandboxPolicy, launch: ShellLaunch): ShellLaunch {
	requireBackend();
	const args = [...profile(policy), "--", launch.file, ...launch.args];
	const env: NodeJS.ProcessEnv = { ...launch.env, PI_SANDBOX: "seatbelt" };
	if (env.CLANG_MODULE_CACHE_PATH === undefined) {
		// Workspace supplies the trusted temp roots. Never grant a new path from the environment.
		const tmp = policy.writableDirectories.find((dir) => /^\/private\/var\/folders\/[\w-]+\/[\w-]+\/T$/.test(dir))
			?? policy.writableDirectories.find((dir) => dir === env.TMPDIR || `${dir}/` === env.TMPDIR);
		if (tmp) env.CLANG_MODULE_CACHE_PATH = path.join(tmp, "pi-clang-modules");
	}
	return { file: SANDBOX, args, env };
}

/** Exercise the same compiler and kernel boundary used by real launches. */
export async function probe(): Promise<void> {
	requireBackend();
	const root = fs.mkdtempSync("/private/tmp/pi-seatbelt-");
	try {
		const allowed = path.join(root, "allowed");
		const fixed = path.join(allowed, "fixed");
		const removable = path.join(allowed, "removable");
		const readOnly = path.join(allowed, "protected");
		const protectedFile = path.join(readOnly, "child");
		const exact = path.join(root, "target");
		const sibling = path.join(root, "target-sibling");
		for (const dir of [allowed, fixed, removable, readOnly]) fs.mkdirSync(dir);
		// Establish that the same user can write every target before applying Seatbelt.
		for (const target of [exact, sibling, protectedFile]) fs.writeFileSync(target, "original");
		const { file, args, env } = prepare({ writableDirectories: [allowed], writableFiles: [exact], readOnly: [readOnly], fixed: [fixed] }, {
			file: "/bin/sh",
			args: ["-ec", `
				/bin/ps -p $$ -o pid= > /dev/null
				printf ok > inside
				printf ok > "$1"
				if printf wrong > "$2"; then exit 1; fi
				if printf wrong > "$3"; then exit 2; fi
				if /bin/rmdir removable fixed; then exit 3; fi`, "pi-probe", exact, sibling, protectedFile],
			env: { HOME: root, PATH: "/usr/bin:/bin", TMPDIR: allowed, LC_ALL: "C" },
		});
		await promisify(execFile)(file, args, { cwd: allowed, env, timeout: 5000, maxBuffer: 4096 });
		if (fs.readFileSync(path.join(allowed, "inside"), "utf8") !== "ok" || fs.readFileSync(exact, "utf8") !== "ok"
			|| fs.readFileSync(sibling, "utf8") !== "original" || fs.readFileSync(protectedFile, "utf8") !== "original"
			|| fs.existsSync(removable) || !fs.lstatSync(fixed).isDirectory()) throw new Error("Unexpected sandbox write permissions.");
	} catch (error) {
		throw new Error("macOS sandbox-exec failed its write protection probe.", { cause: error });
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}
