import fs from "node:fs/promises";
import * as path from "node:path";

export interface GitStatusEntry {
	kind: "tracked" | "conflict" | "untracked" | "ignored";
	code: string;
	path: string;
	originalPath?: string;
}

const conflicts = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

/** Parse untrimmed `git status --porcelain=v1 -z`. A malformed stream is an inspection failure. */
export function parsePorcelainV1Z(raw: string): GitStatusEntry[] {
	const fields = raw.split("\0");
	if (fields.pop() !== "") throw new Error("Truncated Git status");
	const entries: GitStatusEntry[] = [];
	for (let i = 0; i < fields.length; i++) {
		const field = fields[i]!;
		const code = field.slice(0, 2);
		const name = field.slice(3);
		if (field[2] !== " " || !name) throw new Error("Malformed Git status record");
		let kind: GitStatusEntry["kind"];
		if (code === "??") kind = "untracked";
		else if (code === "!!") kind = "ignored";
		else if (conflicts.has(code)) kind = "conflict";
		else if (/^(?: [MTADRC]|[MTARC][ MTD]|D )$/.test(code)) kind = "tracked";
		else throw new Error("Unknown Git status code");

		const entry: GitStatusEntry = { kind, code, path: name };
		// With -z the destination comes first. The source can itself look like an XY record.
		if (/[RC]/.test(code)) {
			const source = fields[++i];
			if (!source) throw new Error("Missing Git rename or copy source");
			entry.originalPath = source;
		}
		entries.push(entry);
	}
	return entries;
}

export type ManagedInventory =
	| { eligible: true; files: string[]; artifacts: string[]; preserveBytes: number; discardBytes: number }
	| { eligible: false; reason: string };

const artifactMarkers = {
	node_modules: ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"],
	target: ["Cargo.toml"],
};

class InventoryBlock extends Error {}

// Linux bind mounts can share their parent's st_dev. Check the mount namespace before either walk.
export async function assertNoLinuxMounts(root: string): Promise<void> {
	if (process.platform !== "linux") return;
	const base = await fs.realpath(root);
	const mounts = await fs.readFile("/proc/self/mountinfo", "utf8");
	for (const line of mounts.trimEnd().split("\n")) {
		const field = line.split(" ")[4];
		if (!field?.startsWith("/")) throw new InventoryBlock("cannot identify mount points");
		const mount = field.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
		if (mount === base || mount.startsWith(`${base}/`)) throw new InventoryBlock("workspace contains a mount point");
	}
}

/**
 * Inspect one managed root. Supply complete parsed status (--ignored=matching --untracked-files=all)
 * and the paths from `git ls-files -z` for Git, or omit both for scratch. Paths use Git's `/` separator.
 * Eligibility covers content only. Reinspect and verify the full recovery manifest before removal.
 */
export async function inspectManagedInventory(
	root: string,
	git?: { status: readonly GitStatusEntry[]; tracked: Iterable<string> },
): Promise<ManagedInventory> {
	try {
		const tracked = new Set(git?.tracked);
		const pending = new Set(tracked);
		const ignoredDirs = new Set<string>();
		for (const entry of git?.status ?? []) {
			if (entry.kind === "tracked" || entry.kind === "conflict") throw new InventoryBlock("tracked changes or conflicts");
			const directory = entry.path.endsWith("/");
			const name = directory ? entry.path.slice(0, -1) : entry.path;
			if (pending.has(name)) throw new InventoryBlock("inconsistent Git paths");
			if (directory && entry.kind !== "ignored") throw new InventoryBlock("unclassified directory or nested repository");
			if (directory) ignoredDirs.add(name);
			pending.add(name);
		}

		root = path.resolve(root);
		const base = await fs.lstat(root);
		if (!base.isDirectory()) throw new InventoryBlock("workspace root is not a directory");
		if ((await fs.lstat(path.dirname(root))).dev !== base.dev) throw new InventoryBlock("workspace is a mount point");
		await assertNoLinuxMounts(root);
		const artifacts = new Set<string>();
		for (const [dir, markers] of Object.entries(artifactMarkers)) {
			// Require Git to ignore the entire root, with no tracked or separately reported children.
			if (!ignoredDirs.has(dir) || [...pending].some((name) => name.startsWith(`${dir}/`))) continue;
			for (const marker of markers) {
				if (tracked.has(marker) && (await fs.lstat(path.join(root, marker))).isFile()) {
					artifacts.add(dir);
					break;
				}
			}
		}

		const files: string[] = [];
		let preserveBytes = 0;
		let discardBytes = 0;
		async function walk(dir: string, ignored: boolean, discard: boolean): Promise<void> {
			const names = await fs.readdir(path.join(root, dir));
			if (git && !dir && !names.includes(".git")) throw new InventoryBlock("missing root Git metadata");
			if (names.includes("HEAD") && names.includes("objects") && names.includes("refs")) {
				throw new InventoryBlock("possible bare repository");
			}
			for (const name of names) {
				const rel = dir ? `${dir}/${name}` : name;
				if (name.includes("\uFFFD")) throw new InventoryBlock("unsupported file name encoding");
				const stat = await fs.lstat(path.join(root, rel));
				if (stat.dev !== base.dev) throw new InventoryBlock("workspace contains a mount point");
				if (git && rel === ".git" && (stat.isDirectory() || stat.isFile())) continue;
				if (/^\.(git|gitmodules|hg|svn|bzr)$/i.test(name)) throw new InventoryBlock("nested repository or submodule");

				const reported = pending.delete(rel);
				if (stat.isDirectory()) {
					if (reported && !ignoredDirs.has(rel)) throw new InventoryBlock("submodule or unexpected directory");
					await walk(rel, ignored || ignoredDirs.has(rel), discard || artifacts.has(rel));
					continue;
				}
				if (ignoredDirs.has(rel)) throw new InventoryBlock("ignored directory changed type");
				// Package links and clean tracked links are never traversed or copied.
				if (stat.isSymbolicLink() && (discard || tracked.has(rel))) continue;
				if (!stat.isFile()) throw new InventoryBlock("unsupported link or special file");
				if (tracked.has(rel)) continue;
				if (git && !reported && !ignored) throw new InventoryBlock("file absent from Git inventory");
				if (discard) discardBytes += stat.size;
				else {
					if (/[\\:]/.test(rel)) throw new InventoryBlock("unsupported recovery path");
					if (stat.nlink !== 1) throw new InventoryBlock("hard link in recovery files");
					files.push(rel);
					preserveBytes += stat.size;
				}
			}
		}
		await walk("", false, false);
		if (pending.size) throw new InventoryBlock("Git paths missing from workspace");
		return { eligible: true, files: files.sort(), artifacts: [...artifacts].sort(), preserveBytes, discardBytes };
	} catch (error) {
		if (error instanceof InventoryBlock) return { eligible: false, reason: error.message };
		const code = (error as NodeJS.ErrnoException).code;
		if (!code) throw error;
		return { eligible: false, reason: `workspace inspection failed (${code})` };
	}
}
