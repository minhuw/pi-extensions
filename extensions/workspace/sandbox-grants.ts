import * as fs from "node:fs";
import * as path from "node:path";

/** A directory is bound to its own identity. A regular file is bound to its name in a particular parent. */
export interface SandboxGrant {
	path: string;
	kind: "file" | "directory";
	identity: string;
}

export function canonicalDirectoryIdentity(dir: string): string {
	const stat = fs.lstatSync(dir, { bigint: true });
	if (!stat.isDirectory() || fs.realpathSync.native(dir) !== dir) {
		throw new Error(`Expected a real directory at "${dir}".`);
	}
	return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

/**
 * Whether a directory's `current` identity still matches the `recorded` one. On macOS, a copy that preserves times
 * (`rsync -a`) can move the birthtime of its target back. A replacement is created later, even on a reused inode.
 * The order matters, so never compare two records. Either one may date from before the move.
 */
export function sameDirectory(recorded: string | undefined, current: string | undefined): boolean {
	const [before, now] = [recorded, current].map((id) => /^(.+):(-?\d+)$/.exec(id ?? ""));
	return !!before && !!now && before[1] === now[1] && BigInt(now[2]) <= BigInt(before[2]);
}

export function isGrant(value: unknown): value is SandboxGrant {
	if (!value || typeof value !== "object") return false;
	const { path: file, kind, identity } = value as Partial<SandboxGrant>;
	return (kind === "directory" || kind === "file") && typeof identity === "string" &&
		typeof file === "string" && path.isAbsolute(file) && path.resolve(file) === file && path.dirname(file) !== file &&
		!/^\/dev(?:\/|$)/.test(file);
}

export function isCurrentGrant(value: unknown): value is SandboxGrant {
	if (!isGrant(value)) return false;
	try {
		if (value.kind === "directory") return sameDirectory(value.identity, canonicalDirectoryIdentity(value.path));
		if (!sameDirectory(value.identity, canonicalDirectoryIdentity(path.dirname(value.path)))) return false;
		const stat = fs.lstatSync(value.path, { throwIfNoEntry: false });
		return stat ? stat.isFile() && stat.nlink === 1 && fs.realpathSync.native(value.path) === value.path : process.platform === "darwin";
	} catch {
		// Stale approvals never confer access. In particular, do not follow a replacement link.
		return false;
	}
}

/** Resolve through an existing parent only. Never infer a directory grant from a missing name. */
export function inspectApproval(file: string): SandboxGrant | { path: string; kind: "missing"; identity: string } {
	if (!path.isAbsolute(file) || path.dirname(file) === file) throw new Error(`Cannot approve "${file}".`);
	const parent = fs.realpathSync.native(path.dirname(file));
	const identity = canonicalDirectoryIdentity(parent);
	const entry = path.join(parent, path.basename(file));
	if (/^\/dev(?:\/|$)/.test(entry)) throw new Error(`Cannot approve a device path "${entry}".`);
	const stat = fs.lstatSync(entry, { throwIfNoEntry: false });
	if (!stat) return { path: entry, kind: "missing", identity };
	if (stat.isSymbolicLink()) throw new Error(`Approve the real path instead of the symbolic link "${entry}".`);
	const canonical = fs.realpathSync.native(entry);
	if (stat.isDirectory()) return { path: canonical, kind: "directory", identity: canonicalDirectoryIdentity(canonical) };
	if (stat.isFile() && stat.nlink === 1) return { path: canonical, kind: "file", identity };
	throw new Error(`Only a regular file or a directory can be approved at "${entry}".`);
}
