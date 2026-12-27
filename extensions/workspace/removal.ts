import { execFile } from "node:child_process";
import { lstatSync, statSync, type BigIntStats } from "node:fs";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { devNull } from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { containsPath } from "./policy.ts";
import type { TreeScanResult } from "./removal-worker.mjs";

interface Worktree {
	root: string;
	common: string;
	admin: string;
}

export interface RemovalPlan {
	sizeBytes: number;
	worktrees: Worktree[];
}

const optionalStat = (file: string) => lstatSync(file, { throwIfNoEntry: false });
const execFileAsync = promisify(execFile);
const WORKER_URL = new URL("./removal-worker.mjs", import.meta.url);

export type RemovalWorkerTask =
	| { op: "scan"; base: string; root: string }
	| { op: "rm"; root: string; ids: string[] };

export const abortError = (msg = "Workspace check aborted.") => Object.assign(new Error(msg), { name: "AbortError" });
export const isAbortError = (err: unknown) => err instanceof Error && err.name === "AbortError";
export const throwIfAborted = (signal?: AbortSignal, msg?: string) => { if (signal?.aborted) throw abortError(msg); };

/** Runs bulk filesystem scans and recursive deletions off the main event loop. */
export const removalWorker = {
	run<T>(task: RemovalWorkerTask, signal?: AbortSignal): Promise<T> {
		throwIfAborted(signal);
		return new Promise<T>((resolve, reject) => {
			let done = false;
			const worker = new Worker(WORKER_URL, { workerData: task });
			const end = (fn: () => void) => { if (!done) { done = true; signal?.removeEventListener("abort", onAbort); fn(); } };
			const onAbort = () => end(() => { const fail = () => reject(abortError()); void worker.terminate().then(fail, fail); });
			signal?.addEventListener("abort", onAbort, { once: true });
			worker.once("message", (result: T) => end(() => resolve(result)));
			worker.once("error", (error) => end(() => reject(error)));
			worker.once("exit", (code) => end(() => reject(new Error(`workspace removal worker exited with code ${code}`))));
		});
	},
};

async function workspaceRoot(dir: string): Promise<string> {
	// Canonicalize the parent only. A replacement link must never nominate the path for recursive removal.
	const entry = path.resolve(dir);
	const root = path.join(await realpath(path.dirname(entry)), path.basename(entry));
	if (!(await lstat(root)).isDirectory()) throw new Error(`workspace is not a directory at ${dir}`);
	return root;
}

// Bind mounts can share their parent's st_dev. Check the whole deletion boundary before walking it.
async function assertNoLinuxMounts(root: string): Promise<void> {
	if (process.platform !== "linux") return;
	const mounts = await readFile("/proc/self/mountinfo", "utf8");
	for (const line of mounts.trimEnd().split("\n")) {
		const field = line.split(" ")[4];
		if (!field?.startsWith("/")) throw new Error("cannot identify mount points");
		const mount = field.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
		if (mount === root || mount.startsWith(`${root}/`)) throw new Error(`mount point at ${mount}`);
	}
}

/** Never discover a repository from a checkout or use an inherited Git directory, config, hook or trace destination. */
async function git(location: string, args: string[], signal?: AbortSignal): Promise<string> {
	throwIfAborted(signal);
	const common = args[0] === "worktree" ? location : undefined;
	const cwd = common ?? path.parse(location).root;
	try {
		const { stdout, stderr } = await execFileAsync("git", ["-C", cwd, ...args], {
			encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: 30_000, signal,
			env: {
				PATH: process.env.PATH, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0",
				GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: devNull,
				GIT_CONFIG_KEY_1: "core.fsmonitor", GIT_CONFIG_VALUE_1: "false", GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1",
				...(common && { GIT_DIR: common, GIT_COMMON_DIR: common, GIT_WORK_TREE: common }),
			},
		});
		if (stderr) throw new Error(stderr);
		return stdout;
	} catch (error) {
		if (signal?.aborted || isAbortError(error)) throw abortError();
		throw new Error(`git ${args.slice(0, 2).join(" ")} failed at ${location}`, { cause: error });
	}
}

async function pointer(file: string, prefix = ""): Promise<string> {
	try {
		const stat = await lstat(file);
		if (!stat.isFile() || stat.size > 16384) throw new Error("invalid pointer file");
		const text = (await readFile(file, "utf8")).replace(/\r?\n$/, "");
		if (!text.startsWith(prefix) || text === prefix || /[\r\n\0\ufffd]/.test(text)) throw new Error("invalid pointer text");
		const value = text.slice(prefix.length);
		const target = path.resolve(path.dirname(file), value);
		const raw = path.isAbsolute(value) ? value : `${path.dirname(file)}${path.sep}${value}`;
		if (await realpath(raw) !== target || await realpath(target) !== target) throw new Error("indirect pointer");
		return target;
	} catch (error) {
		throw new Error(`cannot verify Git worktree path from ${file}`, { cause: error });
	}
}

function assertRepository(common: string): void {
	if (!optionalStat(common)?.isDirectory() || optionalStat(path.join(common, "commondir")) ||
		!optionalStat(path.join(common, "HEAD"))?.isFile() || !optionalStat(path.join(common, "objects"))?.isDirectory() ||
		!["refs", "reftable"].some((name) => optionalStat(path.join(common, name))?.isDirectory())) {
		throw new Error(`cannot verify Git metadata at ${common}`);
	}
}

async function verifyRegistration({ root, common, admin }: Worktree, signal?: AbortSignal): Promise<void> {
	const marker = path.join(root, ".git");
	if (await pointer(marker, "gitdir: ") !== admin || path.dirname(admin) !== path.join(common, "worktrees") ||
		await pointer(path.join(admin, "commondir")) !== common || await pointer(path.join(admin, "gitdir")) !== marker ||
		!optionalStat(path.join(admin, "HEAD"))?.isFile() || containsPath(root, common) || containsPath(admin, root)) {
		throw new Error(`cannot verify Git worktree path for ${marker}`);
	}
	assertRepository(common);
	if (optionalStat(path.join(admin, "locked"))) throw new Error(`Git worktree is locked at ${root}`);
	const raw = await git(common, ["worktree", "list", "--porcelain", "-z"], signal);
	const records = raw.slice(0, -2).split("\0\0").map((record) => record.split("\0"));
	const matches = records.filter(([field]) => field === `worktree ${root}`);
	if (!raw.endsWith("\0\0") || matches.length !== 1 || matches[0] === records[0] ||
		matches[0].some((field) => /^(locked|prunable)( |$)/.test(field))) {
		throw new Error(`cannot verify Git worktree path or lock at ${root}`);
	}
}

// A submodule has a standalone Git directory. Only trust a direct backlink in its own config.
async function checkRepository(common: string, root: string, admins: Set<string>, checkout?: string, signal?: AbortSignal): Promise<void> {
	throwIfAborted(signal);
	const registrations = path.join(common, "worktrees");
	const entries = optionalStat(registrations);
	if (entries) {
		if (!entries.isDirectory()) throw new Error(`invalid Git worktrees directory at ${registrations}`);
		for (const name of await readdir(registrations)) {
			const admin = path.join(registrations, name);
			if (!admins.has(admin)) throw new Error(`repository owns an external or unverified worktree at ${admin}`);
		}
	}
	let matched = false;
	for (const name of ["config", "config.worktree"]) {
		const file = path.join(common, name);
		const stat = optionalStat(file);
		if (!stat) continue;
		if (!stat.isFile()) throw new Error(`invalid Git config at ${file}`);
		const value = await git(file, ["config", "--file", file, "--no-includes", "--null", "--default", "", "--get", "core.worktree"], signal);
		if (value === "\0") continue;
		const target = path.resolve(common, value.replace(/\0$/, ""));
		if (!containsPath(root, target) || (checkout && target !== checkout) || await realpath(target) !== target) {
			throw new Error(`cannot verify Git worktree path in ${file}`);
		}
		matched = true;
	}
	if (checkout && !matched) throw new Error(`no Git worktree backlink for ${checkout}/.git`);
}

/** Inspect everything Git or rm will delete. Ordinary file contents never enter the plan. */
export async function inspectRemoval(dir: string, signal?: AbortSignal): Promise<RemovalPlan> {
	throwIfAborted(signal);
	const root = await workspaceRoot(dir);
	const worktrees: Worktree[] = [];
	const repositories = new Set<string>();
	const standalone = new Map<string, string>();
	let sizeBytes = 0;

	async function scan(base: string): Promise<void> {
		await assertNoLinuxMounts(base);
		const scanned = await removalWorker.run<TreeScanResult>({ op: "scan", base, root }, signal);
		sizeBytes += scanned.sizeBytes;
		for (const repo of scanned.repositories) repositories.add(repo);
		for (const file of scanned.gitMarkers) {
			throwIfAborted(signal);
			const admin = await pointer(file, "gitdir: ");
			if (!optionalStat(admin)?.isDirectory()) throw new Error(`invalid Git pointer at ${file}`);
			const checkout = path.dirname(file);
			if (optionalStat(path.join(admin, "commondir"))) {
				worktrees.push({ root: checkout, admin, common: path.dirname(path.dirname(admin)) });
			} else {
				if (standalone.has(admin)) throw new Error(`duplicate Git pointer at ${file}`);
				standalone.set(admin, checkout);
			}
		}
	}

	await scan(root);
	const admins = new Set(worktrees.map((tree) => tree.admin));
	for (const tree of worktrees) {
		await verifyRegistration(tree, signal);
		// Git also recursively removes its registration, including any submodule repositories.
		if (!containsPath(root, tree.admin)) await scan(tree.admin);
	}
	for (const [admin, checkout] of standalone) {
		if (!repositories.has(admin)) throw new Error(`external or invalid Git pointer at ${checkout}/.git`);
		assertRepository(admin);
	}
	for (const common of repositories) await checkRepository(common, root, admins, standalone.get(common), signal);

	// A checkout can itself contain another checkout or its owning repository. Remove dependents first.
	const ordered: Worktree[] = [];
	while (worktrees.length) {
		const next = worktrees.findIndex((tree) => !worktrees.some((other) => tree !== other &&
			(containsPath(tree.root, other.root) || containsPath(tree.root, other.common) || containsPath(tree.admin, other.common))));
		if (next === -1) throw new Error(`cyclic Git worktree dependencies at ${root}`);
		ordered.push(...worktrees.splice(next, 1));
	}
	return { sizeBytes, worktrees: ordered };
}

/** Called after the registry has rechecked identity, retention and the entire plan under its lock. */
export async function removeWorkspaceDirectory(dir: string, plan: RemovalPlan): Promise<void> {
	// Read in the same turn as the caller's checks. Git and the worker's start leave time to swap a directory on this path.
	const entry = path.resolve(dir);
	const id = ({ dev, ino }: BigIntStats) => `${dev}:${ino}`;
	const ids = [id(lstatSync(entry, { bigint: true })), id(statSync(path.dirname(entry), { bigint: true }))];
	const root = await workspaceRoot(dir);
	for (const tree of plan.worktrees) {
		if (!containsPath(root, tree.root)) throw new Error(`Git worktree outside workspace at ${tree.root}`);
		await verifyRegistration(tree);
		// One --force discards changes but still respects a lock acquired since inspection.
		await git(tree.common, ["worktree", "remove", "--force", "--", tree.root]);
		if (optionalStat(tree.root) || optionalStat(tree.admin)) throw new Error(`git worktree remove incomplete at ${tree.root}`);
	}
	if (!plan.worktrees.some((tree) => tree.root === root)) await removalWorker.run<boolean>({ op: "rm", root, ids });
	if (optionalStat(root)) throw new Error(`directory still exists after removal at ${root}`);
}
