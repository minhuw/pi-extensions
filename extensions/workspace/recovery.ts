import { createHash, randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import * as path from "node:path";
import { workspacesDir } from "./policy.ts";

export interface RecoverySource {
	projectCwd: string;
	workspaceName: string;
	/** Complete inventory of ordinary files to preserve, using slash-separated relative paths. */
	paths: readonly string[];
	head?: string;
}

export interface RecoveryInfo {
	id: string;
	workspaceName: string;
	createdAt: string;
	sizeBytes: number;
}

interface SavedFile {
	path: string;
	size: number;
	mode: number;
	sha256: string;
}

interface Manifest {
	workspaceName: string;
	createdAt: string;
	head?: string;
	files: SavedFile[];
}

const digestPattern = /^[a-f0-9]{64}$/;
// Invalid UTF-8 directory entries can decode to the same replacement character.
const ambiguousName = /[\ud800-\udfff\ufffd]/u;
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const manifestLimit = 32 * 1024 * 1024;
type Entries = Map<string, BigIntStats>;

function checkId(id: string): void {
	if (typeof id !== "string" || !digestPattern.test(id)) throw new Error("Invalid recovery id");
}

function checkSource(workspaceName: string, head?: string): void {
	if (typeof workspaceName !== "string" || !workspaceName || workspaceName.length > 120 || workspaceName !== workspaceName.trim() ||
		workspaceName.startsWith(".") || workspaceName.includes("..") || workspaceName.toLowerCase() === "policy.json" ||
		/[\\/:*?[\]{}\x00-\x1f\x7f]/.test(workspaceName) || ambiguousName.test(workspaceName)) {
		throw new Error("Invalid recovery workspace name");
	}
	if (head !== undefined && (typeof head !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head))) {
		throw new Error("Invalid recovery HEAD");
	}
}

function sortedPaths(paths: readonly string[]): string[] {
	if (!Array.isArray(paths) || !paths.length || new Set(paths).size !== paths.length) throw new Error("Missing or duplicate recovery paths");
	for (const name of paths) {
		if (typeof name !== "string" || ambiguousName.test(name) || /[\\:\0]/.test(name) ||
			name.split("/").some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) {
			throw new Error("Invalid recovery file path");
		}
	}
	return [...paths].sort();
}

function info(manifest: Manifest): RecoveryInfo {
	const { workspaceName, head, createdAt, files } = manifest;
	const sizeBytes = files.reduce((sum, file) => sum + file.size, 0);
	if (!Number.isSafeInteger(sizeBytes)) throw new Error("Invalid recovery size");
	// Identical requests can find their copy without registry state, even after a restart.
	const id = createHash("sha256").update(JSON.stringify({ workspaceName, head, files })).digest("hex");
	return { id, workspaceName, createdAt, sizeBytes };
}

async function optionalStat(file: string): Promise<BigIntStats | undefined> {
	try {
		return await fs.lstat(file, { bigint: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

async function directory(dir: string, dev: bigint, privateOnly = false): Promise<BigIntStats> {
	const stat = await fs.lstat(dir, { bigint: true });
	if (!stat.isDirectory()) throw new Error("Recovery requires real directories without symlinks");
	if (stat.dev !== dev) throw new Error("Recovery cannot cross filesystems");
	if (privateOnly && ((stat.mode & 0o077n) !== 0n || (process.getuid && stat.uid !== BigInt(process.getuid())))) {
		throw new Error("Recovery directory must be private to its owner");
	}
	return stat;
}

async function locations(projectCwd: string) {
	const root = workspacesDir(projectCwd);
	const project = await fs.realpath(projectCwd);
	if (path.dirname(path.dirname(root)) !== project) throw new Error("Ambiguous recovery project path");
	const stat = await fs.lstat(project, { bigint: true });
	const { dev } = stat;
	const parents: Entries = new Map([[project, stat]]);
	parents.set(path.dirname(root), await directory(path.dirname(root), dev));
	parents.set(root, await directory(root, dev));
	return { root, store: path.join(root, ".recovery"), dev, parents };
}

type Locations = Awaited<ReturnType<typeof locations>>;

function checkIdentity(before: BigIntStats, after: BigIntStats): void {
	if (before.dev !== after.dev || before.ino !== after.ino || before.mode !== after.mode || (before.isFile() &&
		(before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs))) {
		throw new Error("File or directory changed during the operation");
	}
}

async function checkEntries(entries: Entries, exact = false): Promise<void> {
	for (const [file, stat] of entries) {
		checkIdentity(stat, await fs.lstat(file, { bigint: true }));
		if (exact && stat.isDirectory()) {
			for (const child of await fs.readdir(file)) {
				if (!entries.has(path.join(file, child))) throw new Error("Unexpected entry in recovery data");
			}
		}
	}
}

/** Never sweep a directory. Only unlink names and identities we created or verified. */
async function removeEntries(entries: Entries, parents: Entries): Promise<void> {
	if (!entries.size) return;
	await checkEntries(parents);
	await checkEntries(entries);
	for (const [file, stat] of [...entries].reverse()) {
		checkIdentity(stat, await fs.lstat(file, { bigint: true }));
		if (stat.isDirectory()) await fs.rmdir(file);
		else await fs.unlink(file);
	}
}

async function checkParent(file: string, created: Entries): Promise<void> {
	const parent = path.dirname(file);
	const expected = created.get(parent);
	if (expected) checkIdentity(expected, await fs.lstat(parent, { bigint: true }));
}

async function makeDirectory(dir: string, dev: bigint, created: Entries): Promise<void> {
	await checkParent(dir, created);
	await fs.mkdir(dir, { mode: 0o700 });
	created.set(dir, await directory(dir, dev, true));
}

async function writeNew<T>(file: string, created: Entries, write: (out: FileHandle) => Promise<T>): Promise<T> {
	await checkParent(file, created);
	const out = await fs.open(file, "wx", 0o600);
	try {
		const result = await write(out);
		await out.sync();
		return result;
	} finally {
		try {
			created.set(file, await out.stat({ bigint: true }));
		} finally {
			await out.close();
		}
	}
}

async function readRegular<T>(file: string, dev: bigint, entries: Entries, read: (input: FileHandle, stat: BigIntStats) => Promise<T>): Promise<T> {
	const stat = await fs.lstat(file, { bigint: true });
	if (!stat.isFile() || stat.dev !== dev || stat.nlink !== 1n || (stat.mode & 0o7000n) !== 0n || !Number.isSafeInteger(Number(stat.size))) {
		throw new Error("Recovery requires ordinary files on the same filesystem");
	}
	const result = await readCheckedFile(file, stat, read);
	entries.set(file, stat);
	return result;
}

async function readCheckedFile<T>(file: string, stat: BigIntStats, read: (input: FileHandle, stat: BigIntStats) => Promise<T>): Promise<T> {
	const input = await fs.open(file, readFlags);
	try {
		checkIdentity(stat, await input.stat({ bigint: true }));
		const result = await read(input, stat);
		checkIdentity(stat, await input.stat({ bigint: true }));
		return result;
	} finally {
		await input.close();
	}
}

async function digest(input: FileHandle, size: number, out?: FileHandle): Promise<string> {
	const hash = createHash("sha256");
	let remaining = size;
	for await (const chunk of input.createReadStream({ autoClose: false })) {
		remaining -= chunk.length;
		if (remaining < 0) throw new Error("File grew while reading");
		hash.update(chunk);
		if (out) await out.writeFile(chunk);
	}
	if (remaining !== 0) throw new Error("Incomplete file read");
	return hash.digest("hex");
}

/** Review can include hard-linked files (e.g. a local clone) which recovery must not copy. */
export async function hashReviewedFile(file: string, stat: BigIntStats): Promise<string> {
	if (!stat.isFile() || !Number.isSafeInteger(Number(stat.size))) throw new Error("Cannot verify workspace file");
	return readCheckedFile(file, stat, async (input) => {
		// O_NOFOLLOW protects the final component. Reject redirected ancestors before reading any bytes.
		if (await fs.realpath(file) !== file) throw new Error("Workspace file path changed");
		const hash = await digest(input, Number(stat.size));
		checkIdentity(stat, await fs.lstat(file, { bigint: true }));
		return hash;
	});
}

/** Operations share the same component checks when hashing, copying and reading back a copy. */
async function scanFiles(
	base: string, dev: bigint, paths: readonly string[], entries: Entries,
	destination?: { base: string; created: Entries },
): Promise<SavedFile[]> {
	entries.set(base, await directory(base, dev));
	const files: SavedFile[] = [];
	for (const name of paths) {
		let parent = base;
		for (const part of name.split("/").slice(0, -1)) {
			parent = path.join(parent, part);
			const stat = await directory(parent, dev);
			if (entries.has(parent)) checkIdentity(entries.get(parent)!, stat);
			else {
				if (await optionalStat(path.join(parent, ".git"))) throw new Error("Nested repositories cannot be recovered");
				entries.set(parent, stat);
				if (destination) await makeDirectory(path.join(destination.base, path.relative(base, parent)), dev, destination.created);
			}
		}
		const file = await readRegular(path.join(base, name), dev, entries, async (input, stat) => {
			const mode = Number(stat.mode & 0o777n);
			const size = Number(stat.size);
			const sha256 = destination ? await writeNew(path.join(destination.base, name), destination.created, async (out) => {
				const hash = await digest(input, size, out);
				await out.chmod(mode);
				return hash;
			}) : await digest(input, size);
			return { path: name, size, mode, sha256 };
		});
		files.push(file);
	}
	return files;
}

function parseManifest(raw: string, id: string): Manifest {
	try {
		const { workspaceName, head, createdAt, files } = JSON.parse(raw) as Manifest;
		checkSource(workspaceName, head);
		if (new Date(createdAt).toISOString() !== createdAt || !Array.isArray(files)) throw new Error();
		const paths = sortedPaths(files.map((file) => file.path));
		const manifest: Manifest = { workspaceName, createdAt, head, files: [] };
		for (const [index, { path, size, mode, sha256 }] of files.entries()) {
			if (path !== paths[index] || !Number.isSafeInteger(size) || size < 0 || !Number.isInteger(mode) || mode < 0 ||
				mode > 0o777 || typeof sha256 !== "string" || !digestPattern.test(sha256)) throw new Error();
			manifest.files.push({ path, size, mode, sha256 });
		}
		if (JSON.stringify(manifest) !== raw || info(manifest).id !== id) throw new Error();
		return manifest;
	} catch {
		// A JSON parse error can include a sample of the corrupt file.
		throw new Error(`Invalid recovery manifest for ${id}`);
	}
}

async function readSnapshot({ store, dev, parents }: Locations, id: string, options?: { stage?: string; metadataOnly?: boolean }) {
	checkId(id);
	const dir = options?.stage ?? path.join(store, id);
	await checkEntries(parents);
	parents.set(store, await directory(store, dev, true));
	const entries: Entries = new Map([[dir, await directory(dir, dev, true)]]);
	const manifest = await readRegular(path.join(dir, "manifest.json"), dev, entries, async (input, stat) => {
		if (stat.size > manifestLimit || (stat.mode & 0o077n) !== 0n) throw new Error("Unsafe recovery manifest");
		return parseManifest(await input.readFile("utf8"), id);
	});
	const base = path.join(dir, "files");
	await directory(base, dev, true);
	if (!options?.metadataOnly) {
		const files = await scanFiles(base, dev, manifest.files.map((file) => file.path), entries);
		if (info({ ...manifest, files }).id !== id) throw new Error("Recovery file integrity check failed");
		await checkEntries(entries, true);
	}
	await checkEntries(parents);
	return { manifest, entries, base };
}

async function readSource({ root, dev }: Locations, { workspaceName, head, paths }: RecoverySource) {
	checkSource(workspaceName, head);
	const base = path.join(root, workspaceName);
	const entries: Entries = new Map();
	const files = await scanFiles(base, dev, sortedPaths(paths), entries);
	const manifest = { workspaceName, createdAt: new Date().toISOString(), head, files };
	return { base, entries, manifest };
}

/** Save only the selected files. A retry reuses a copy only after verifying its contents. */
export async function saveRecovery(source: RecoverySource): Promise<RecoveryInfo> {
	const loc = await locations(source.projectCwd);
	const { store, dev } = loc;
	const { base, entries, manifest } = await readSource(loc, source);
	const summary = info(manifest);
	const { id } = summary;
	const raw = JSON.stringify(manifest);
	if (Buffer.byteLength(raw) > manifestLimit) throw new Error("Recovery manifest too large");
	await checkEntries(loc.parents);
	try {
		await fs.mkdir(store, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	loc.parents.set(store, await directory(store, dev, true));
	const published = path.join(store, id);
	if (await optionalStat(published)) {
		const existing = await readSnapshot(loc, id);
		await checkEntries(entries);
		return info(existing.manifest);
	}

	const stage = path.join(store, `.tmp-${randomUUID()}`);
	const created: Entries = new Map();
	try {
		await makeDirectory(stage, dev, created);
		const target = path.join(stage, "files");
		await makeDirectory(target, dev, created);
		await scanFiles(base, dev, manifest.files.map((file) => file.path), new Map(), { base: target, created });
		await writeNew(path.join(stage, "manifest.json"), created, (out) => out.writeFile(raw));
		await checkEntries(created);
		await readSnapshot(loc, id, { stage });
		await checkEntries(entries);
		await checkEntries(loc.parents);
		try {
			await fs.rename(stage, published);
		} catch (error) {
			// Another writer may have published the same nonempty tree first.
			if (!["ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
			const existing = await readSnapshot(loc, id);
			await checkEntries(entries);
			return info(existing.manifest);
		}
		created.clear();
		return summary;
	} finally {
		await removeEntries(created, loc.parents);
	}
}

/**
 * Throws unless both copies still match. Before deleting, the caller must supply a freshly
 * classified inventory and HEAD, check workspace identity and eligibility, and coordinate
 * deletion with discard under its lock. These reads cannot freeze external writers.
 */
export async function verifyRecovery(id: string, source: RecoverySource): Promise<void> {
	const loc = await locations(source.projectCwd);
	const saved = await readSnapshot(loc, id);
	const current = await readSource(loc, source);
	if (info(current.manifest).id !== id) throw new Error("Workspace changed since recovery was saved");
	await checkEntries(saved.entries, true);
	await checkEntries(current.entries);
	await checkEntries(loc.parents);
}

/** Metadata only. Integrity of the payload is checked before reuse, restore or discard. */
export async function listRecoveries(projectCwd: string): Promise<RecoveryInfo[]> {
	const loc = await locations(projectCwd);
	if (!await optionalStat(loc.store)) return [];
	await directory(loc.store, loc.dev, true);
	const summaries: RecoveryInfo[] = [];
	for (const id of await fs.readdir(loc.store)) {
		if (!digestPattern.test(id)) continue;
		const { manifest } = await readSnapshot(loc, id, { metadataOnly: true });
		summaries.push(info(manifest));
	}
	return summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

type ReserveWorkspace = (create: (name: string) => Promise<string>) => Promise<void>;

/**
 * Exclusively creates a workspace. A command can reserve it by calling create(name) and
 * pinning the returned path under its registry lock. File copying starts after reservation.
 * The saved copy survives both success and failure.
 */
export async function restoreRecovery(projectCwd: string, id: string, reserve: string | ReserveWorkspace): Promise<string> {
	if (typeof reserve === "string") checkSource(reserve);
	const loc = await locations(projectCwd);
	const { manifest, base } = await readSnapshot(loc, id);
	const paths = manifest.files.map((file) => file.path);
	const created: Entries = new Map();
	let destination: string | undefined;
	async function create(name: string): Promise<string> {
		if (destination) throw new Error("Recovery destination already reserved");
		checkSource(name);
		await checkEntries(loc.parents);
		const dir = path.join(loc.root, name);
		await makeDirectory(dir, loc.dev, created);
		destination = dir;
		return dir;
	}
	try {
		if (typeof reserve === "string") await create(reserve);
		else await reserve(create);
		if (!destination) throw new Error("Recovery destination was not reserved");
		await checkEntries(created, true);
		await scanFiles(base, loc.dev, paths, new Map(), { base: destination, created });
		const files = await scanFiles(destination, loc.dev, paths, new Map());
		if (info({ ...manifest, files }).id !== id) throw new Error("Restored file integrity check failed");
		await checkEntries(created, true);
		await checkEntries(loc.parents);
		return destination;
	} catch (error) {
		await removeEntries(created, loc.parents);
		throw error;
	}
}

/** Caller confirms the id. Hash outside the lock, then recheck identities and remove under it. */
export async function discardRecovery(
	projectCwd: string, selected: string | RecoveryInfo, withLock?: (remove: () => Promise<void>) => Promise<void>,
): Promise<void> {
	const loc = await locations(projectCwd);
	const { entries, manifest } = await readSnapshot(loc, typeof selected === "string" ? selected : selected.id);
	if (typeof selected !== "string" && selected.createdAt !== manifest.createdAt) throw new Error("Recovery selection changed");
	const remove = () => removeEntries(entries, loc.parents);
	return withLock ? withLock(remove) : remove();
}
