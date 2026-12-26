import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isCurrentGrant, isGrant, type SandboxGrant } from "./sandbox-grants.ts";

export interface ProjectPolicy {
	allowedPaths: string[];
	grants?: SandboxGrant[];
	defaultTtlMs?: number;
}

export interface PathAccessOptions {
	targetPath: string;
	cwd: string;
	/** Take `targetPath` as written, as `resolveLiteralPath` does, without expanding `~` or `$HOME`. */
	literal?: boolean;
	sessionAllowed?: Iterable<string>;
	projectAllowed?: Iterable<string>;
	grants?: Iterable<SandboxGrant>;
	protectParentCheckout?: boolean;
}

export interface PathAccessEvaluation {
	allowed: boolean;
	resolvedPath: string;
	reason?: string;
	/** Only this exact checkout directory can be approved for subsequent writes. */
	requiredCheckout?: string;
}

export function expandHomeTokens(input: string): string {
	const home = os.homedir();
	let expanded = input.trim();
	if ((expanded.startsWith('"') && expanded.endsWith('"')) || (expanded.startsWith("'") && expanded.endsWith("'"))) {
		expanded = expanded.slice(1, -1);
	}
	if (expanded === "~") {
		expanded = home;
	} else if (expanded.startsWith("~/") || expanded.startsWith("~\\")) {
		expanded = path.join(home, expanded.slice(2));
	}
	expanded = expanded.replace(/\$\{HOME\}|\$HOME(?=$|[\\/])/g, home);
	return expanded;
}

/**
 * Resolves symlinks in the absolute `absPath` via the deepest existing ancestor on disk. A link's
 * target is read the way the OS reads it: as written, relative to the link's directory.
 */
function resolveSymlinks(absPath: string, seen: Set<string>): string {
	const trailing: string[] = [];
	let current = absPath;

	while (true) {
		try {
			const real = fs.realpathSync(current);
			return trailing.length > 0 ? path.join(real, ...trailing) : real;
		} catch {
			try {
				const stat = fs.lstatSync(current);
				if (stat.isSymbolicLink() && !seen.has(current)) {
					seen.add(current);
					const linkTarget = fs.readlinkSync(current);
					const linkDir = resolveSymlinks(path.dirname(current), seen);
					const resolvedTarget = resolveSymlinks(path.resolve(linkDir, linkTarget), seen);
					return trailing.length > 0 ? path.join(resolvedTarget, ...trailing) : resolvedTarget;
				}
			} catch {
				// Not an existing broken symlink; keep walking up to the parent directory.
			}
		}

		const parent = path.dirname(current);
		if (parent === current) {
			return absPath;
		}
		trailing.unshift(path.basename(current));
		current = parent;
	}
}

/**
 * Resolves `targetPath` to a canonical absolute path, expanding `~` / `$HOME` and
 * resolving symlinks via the deepest existing ancestor on disk so symlinks inside
 * `<cwd>` pointing outside `<cwd>` (and `/tmp` -> `/private/tmp` on macOS) are caught.
 */
export function resolveCanonicalPath(targetPath: string, baseCwd?: string, seen = new Set<string>()): string {
	const expanded = expandHomeTokens(targetPath);
	const base = baseCwd !== undefined ? resolveCanonicalPath(baseCwd, undefined, seen) : process.cwd();
	return resolveSymlinks(path.resolve(base, expanded), seen);
}

/**
 * Resolves `targetPath` against `baseCwd` like `resolveCanonicalPath`, but takes it as written: no
 * trimming, no quote stripping, and no `~` / `$HOME` expansion. Pi's `write` and `edit` tools read a
 * `path` this way once `normalizeFileToolPath` has run. In `entry` mode, keep the absolute spelling
 * for the state guard to check before following a link that leads out of a protected tree.
 */
export function resolveLiteralPath(targetPath: string, baseCwd: string, mode?: "entry"): string {
	const entry = path.resolve(resolveCanonicalPath(baseCwd), targetPath);
	return mode === "entry" ? entry : resolveSymlinks(entry, new Set<string>());
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * The spelling Pi's file tools used before 1.11: Unicode spaces become plain spaces, one leading
 * `@` is dropped, `~` is expanded, and a `file://` URL becomes its filesystem path (throwing when
 * the URL names no local file).
 */
export function normalizeFileToolPath(rawPath: string): string {
	let normalized = rawPath.replace(UNICODE_SPACES, " ");
	if (normalized.startsWith("@")) {
		normalized = normalized.slice(1);
	}
	if (normalized === "~") return os.homedir();
	if (normalized.startsWith("~/")) return path.join(os.homedir(), normalized.slice(2));
	return /^file:\/\//.test(normalized) ? fileURLToPath(normalized) : normalized;
}

/**
 * Spellings a `write` / `edit` path can name. Pi 1.11 keeps a leading `@` and Unicode spaces; older
 * versions use `normalizeFileToolPath`. `~` and `file://` are expanded either way. Both are returned
 * when they differ, legacy first, so a guard can cover the path either version writes.
 */
export function fileToolPathSpellings(rawPath: string): string[] {
	const legacy = normalizeFileToolPath(rawPath);
	let current = rawPath;
	if (current === "~") current = os.homedir();
	else if (current.startsWith("~/")) current = path.join(os.homedir(), current.slice(2));
	else if (/^file:\/\//.test(current)) current = fileURLToPath(current);
	return current === legacy ? [legacy] : [legacy, current];
}

/** The first entry Pi's edit lookup finds, varying only the supplied path, before expanding `~`. */
export function editFileToolPath(rawPath: string, cwd: string): string {
	const input = /^file:\/\//.test(rawPath) ? fileURLToPath(rawPath) : rawPath;
	const variants = (value: string) => {
		const nfd = value.normalize("NFD");
		return [value, value.replace(/ (AM|PM)\./gi, "\u202F$1."), nfd, value.replace(/'/g, "’"), nfd.replace(/'/g, "’")];
	};
	const candidates = [...variants(input), ...variants(input.replace(UNICODE_SPACES, " "))];
	const expand = (value: string) => value === "~" ? os.homedir()
		: value.startsWith("~/") ? path.join(os.homedir(), value.slice(2)) : value;
	for (const candidate of candidates) {
		const expanded = expand(candidate);
		try {
			fs.lstatSync(path.resolve(cwd, expanded));
			return expanded;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return expanded;
		}
	}
	return expand(input);
}

export function workspacesDir(cwd: string): string {
	return path.join(resolveCanonicalPath(cwd), ".pi", "workspaces");
}

export function policyFilePath(cwd: string): string {
	return path.join(workspacesDir(cwd), "policy.json");
}

export function workspaceGitFilePath(cwd: string): string {
	return path.join(resolveCanonicalPath(cwd), ".git");
}

/**
 * Ensures `<cwd>/.pi/workspaces` and `<cwd>/.pi/workspaces/.gitignore` (containing `*\n`)
 * exist on disk without ever touching `<cwd>/.gitignore`.
 */
export async function ensureWorkspacesClosure(cwd: string): Promise<string> {
	const dir = workspacesDir(cwd);
	for (const entry of [path.dirname(dir), dir]) {
		const stat = fs.lstatSync(entry, { throwIfNoEntry: false });
		if (stat && !stat.isDirectory()) throw new Error(`Invalid workspace directory: ${entry}`);
	}
	await mkdir(dir, { recursive: true });
	const gitignorePath = path.join(dir, ".gitignore");
	const stat = fs.lstatSync(gitignorePath, { throwIfNoEntry: false });
	if (stat) {
		if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Invalid workspace .gitignore: ${gitignorePath}`);
		const existing = await readFile(gitignorePath, "utf8");
		if (existing.split(/\r?\n/).some((line) => line.trim() === "*")) return dir;
	}
	await writeFile(gitignorePath, "*\n", { flag: fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW });
	return dir;
}

/** Whether the canonical path `candidate` is `parent` or lies under it. */
export function containsPath(parent: string, candidate: string): boolean {
	if (candidate === parent) return true;
	const rel = path.relative(parent, candidate);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !rel.startsWith("../") && !path.isAbsolute(rel);
}

export function isSubpath(parentPath: string, candidatePath: string): boolean {
	return containsPath(resolveCanonicalPath(parentPath), resolveCanonicalPath(candidatePath));
}

export function writeJsonAtomicSync(filePath: string, data: unknown): void {
	const dir = path.dirname(filePath);
	fs.mkdirSync(dir, { recursive: true });
	const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
	try {
		fs.writeFileSync(tempPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
		fs.renameSync(tempPath, filePath);
	} finally {
		try {
			fs.rmSync(tempPath, { force: true });
		} catch {
			// Ignore cleanup error.
		}
	}
}

/** The protected resolver also uses this inside the synchronous, locked launch callback. */
export function readProjectPolicySync(cwd: string): ProjectPolicy {
	const file = policyFilePath(cwd);
	const stat = fs.lstatSync(file, { throwIfNoEntry: false });
	if (!stat) return { allowedPaths: [] };
	if (!stat.isFile() || stat.nlink !== 1 || fs.realpathSync.native(file) !== file) {
		throw new Error(`Invalid Workspace policy file at "${file}".`);
	}
	let raw: { grants?: unknown; allowedPaths?: unknown; defaultTtlMs?: unknown };
	try {
		raw = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		throw new Error(`Cannot read Workspace policy at "${file}".`);
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw) ||
		(raw.grants !== undefined && !Array.isArray(raw.grants)) ||
		(raw.allowedPaths !== undefined && !Array.isArray(raw.allowedPaths))) {
		throw new Error(`Invalid Workspace policy at "${file}".`);
	}
	const entries: unknown[] = raw.allowedPaths ?? [];
	const allowedPaths = [...new Set(entries
		.filter((item): item is string => typeof item === "string" && item.length > 0)
		.map((item) => resolveLiteralPath(item, cwd)))];
	const grants = (raw.grants as unknown[] | undefined)?.filter(isGrant);
	const defaultTtlMs = typeof raw.defaultTtlMs === "number" && Number.isFinite(raw.defaultTtlMs) && raw.defaultTtlMs >= 0
		? raw.defaultTtlMs : undefined;
	return { allowedPaths, defaultTtlMs, ...(grants?.length ? { grants } : {}) };
}

export async function readProjectPolicy(cwd: string): Promise<ProjectPolicy> {
	try {
		return readProjectPolicySync(cwd);
	} catch {
		return { allowedPaths: [] };
	}
}

/** Serialize legacy and typed approvals with each other and with the final launch check. */
export async function updateProjectPolicy(cwd: string, update: (policy: ProjectPolicy) => void): Promise<void> {
	const { withRegistryLock } = await import("./registry.ts");
	await withRegistryLock(cwd, () => {
		const policy = readProjectPolicySync(cwd);
		update(policy);
		writeJsonAtomicSync(policyFilePath(cwd), policy);
	});
}

export async function allowProjectPath(cwd: string, targetPath: string, literal = false): Promise<string> {
	const canonical = literal ? resolveLiteralPath(targetPath, cwd) : resolveCanonicalPath(targetPath, cwd);
	await updateProjectPolicy(cwd, (policy) => {
		if (!policy.allowedPaths.includes(canonical)) policy.allowedPaths.push(canonical);
	});
	return canonical;
}

/** Revoke a stale approval by its original name even after the last component became a link. */
export function revocationPaths(cwd: string, targetPath: string): string[] {
	const entry = path.resolve(resolveCanonicalPath(cwd), expandHomeTokens(targetPath));
	const parent = resolveLiteralPath(path.dirname(entry), cwd);
	return [resolveLiteralPath(entry, cwd), entry, path.join(parent, path.basename(entry))];
}

export async function denyProjectPath(cwd: string, targetPath: string, assertCurrent?: () => void): Promise<string> {
	const paths = revocationPaths(cwd, targetPath);
	await updateProjectPolicy(cwd, (policy) => {
		assertCurrent?.();
		policy.allowedPaths = policy.allowedPaths.filter((file) => !paths.includes(file));
		if (policy.grants) policy.grants = policy.grants.filter((grant) => !paths.includes(grant.path));
	});
	return paths[0]!;
}

function isExistingDirectory(targetPath: string): boolean {
	try {
		return fs.statSync(targetPath).isDirectory();
	} catch {
		return false;
	}
}

function isExistingFile(targetPath: string): boolean {
	try {
		return fs.statSync(targetPath).isFile();
	} catch {
		return false;
	}
}

/**
 * Checks whether `dir` is a valid standalone/common Git metadata directory
 * (repo `.git`, bare repo, `--separate-git-dir`, submodule gitdir, or worktree `commondir`).
 */
function isValidGitCommonDir(dir: string): boolean {
	if (!isExistingDirectory(dir)) return false;
	if (!isExistingFile(path.join(dir, "HEAD"))) return false;
	if (!isExistingDirectory(path.join(dir, "objects"))) return false;
	return isExistingDirectory(path.join(dir, "refs")) || isExistingDirectory(path.join(dir, "reftable"));
}

function readCommondir(gitDir: string): string | undefined {
	const commondirFile = path.join(gitDir, "commondir");
	if (!isExistingFile(commondirFile)) return undefined;
	try {
		const firstLine = fs.readFileSync(commondirFile, "utf8").split(/\r?\n/, 1)[0]?.trim();
		if (!firstLine) return undefined;
		return resolveSymlinks(path.resolve(gitDir, firstLine), new Set<string>());
	} catch {
		return undefined;
	}
}

function resolveValidatedGitDirs(gitDir: string): string[] {
	if (!isExistingDirectory(gitDir)) return [];

	const commonDir = readCommondir(gitDir);
	if (commonDir !== undefined) {
		// Linked worktree (or gitdir with explicit commondir): require HEAD here and a valid common Git dir.
		if (isExistingFile(path.join(gitDir, "HEAD")) && isValidGitCommonDir(commonDir)) {
			return commonDir === gitDir ? [gitDir] : [gitDir, commonDir];
		}
		// Never trust an invalid commondir; allow gitDir itself only if it is a complete standalone Git dir.
		return isValidGitCommonDir(gitDir) ? [gitDir] : [];
	}

	// No commondir file (normal repo, bare repo, --separate-git-dir, submodule):
	// allow only validated gitDir itself, never falling back to ../...
	return isValidGitCommonDir(gitDir) ? [gitDir] : [];
}

function findGitCheckout(canonicalCwd: string): { top: string; dirs: string[] } | undefined {
	let current = canonicalCwd;
	while (true) {
		const dotGit = path.join(current, ".git");
		let stat: fs.Stats;
		try {
			stat = fs.statSync(dotGit);
		} catch {
			try {
				fs.lstatSync(dotGit);
				// Broken symlink at .git: stop rather than walking past it.
				return undefined;
			} catch {
				const parent = path.dirname(current);
				if (parent === current) break;
				current = parent;
				continue;
			}
		}

		if (stat.isDirectory()) {
			return { top: current, dirs: resolveValidatedGitDirs(resolveSymlinks(dotGit, new Set<string>())) };
		}
		if (stat.isFile()) {
			try {
				const content = fs.readFileSync(dotGit, "utf8");
				const firstLine = content.split(/\r?\n/, 1)[0] ?? "";
				const match = /^gitdir:\s*(.+)$/.exec(firstLine);
				const rawGitDir = match?.[1]?.trim();
				if (rawGitDir) {
					const dirs = resolveValidatedGitDirs(resolveSymlinks(path.resolve(current, rawGitDir), new Set<string>()));
					return { top: current, dirs };
				}
			} catch {
				return undefined;
			}
		}
		return undefined;
	}
	return undefined;
}

export function resolveGitCommonDirs(cwd: string): string[] {
	return findGitCheckout(resolveCanonicalPath(cwd))?.dirs ?? [];
}

function isRelativeParentTraversal(rawTarget: string, literal = false): boolean {
	const expanded = literal ? rawTarget : expandHomeTokens(rawTarget);
	return !path.isAbsolute(expanded) && (expanded === ".." || expanded.startsWith("../") || expanded.startsWith("..\\"));
}

export function evaluatePathAccess(options: PathAccessOptions): PathAccessEvaluation {
	const canonicalCwd = resolveCanonicalPath(options.cwd);
	const resolvedPath = options.literal
		? resolveLiteralPath(options.targetPath, canonicalCwd)
		: resolveCanonicalPath(options.targetPath, canonicalCwd);
	// `resolvedPath` and every root checked below are already canonical; `isSubpath` would expand them again.
	const isInside = (root: string): boolean => containsPath(root, resolvedPath);

	// 1. Always allow paths inside <cwd> (including <cwd>/.pi/workspaces).
	if (isInside(canonicalCwd)) {
		return { allowed: true, resolvedPath };
	}

	// 2. Below the checkout root, shared temp and broader grants must not implicitly
	// authorize the parent checkout or its Git directories for protected file tools.
	const checkout = findGitCheckout(canonicalCwd);
	if (options.protectParentCheckout && checkout && checkout.top !== canonicalCwd) {
		const roots = [checkout.top, ...checkout.dirs];
		// As in the command sandbox, fold case for restrictions only, never for approvals.
		if (roots.some((root) => containsPath(root.toLowerCase(), resolvedPath.toLowerCase()))) {
			for (const grant of options.grants ?? []) {
				const matches = grant.kind === "file" ? grant.path === resolvedPath : grant.path === checkout.top && roots.some(isInside);
				if (matches && isCurrentGrant(grant)) return { allowed: true, resolvedPath };
			}
			return { allowed: false, resolvedPath, requiredCheckout: checkout.top };
		}
	}
	if (checkout?.dirs.some(isInside)) return { allowed: true, resolvedPath };

	// 3. Always allow sessionAllowed and projectAllowed roots.
	for (const group of [options.sessionAllowed, options.projectAllowed]) {
		if (!group) continue;
		for (const allowedEntry of group) {
			const canonicalAllowed = resolveLiteralPath(allowedEntry, canonicalCwd);
			if (containsPath(canonicalAllowed, resolvedPath)) {
				return { allowed: true, resolvedPath };
			}
		}
	}

	for (const grant of options.grants ?? []) {
		if (isCurrentGrant(grant) && (grant.kind === "directory" ? isInside(grant.path) : grant.path === resolvedPath)) {
			return { allowed: true, resolvedPath };
		}
	}

	// 4. Allow /tmp and os.tmpdir() unless the path is a sibling of <cwd> inside a test sandbox under tmpdir
	// or a relative "../" traversal escaping <cwd>.
	if (!isRelativeParentTraversal(options.targetPath, options.literal)) {
		const tmpRoots = new Set<string>([
			resolveCanonicalPath(os.tmpdir()),
			resolveCanonicalPath("/tmp"),
		]);
		for (const tmpRoot of tmpRoots) {
			if (!isInside(tmpRoot)) continue;
			if (containsPath(tmpRoot, canonicalCwd)) {
				const relCwd = path.relative(tmpRoot, canonicalCwd);
				const firstSegment = relCwd.split(/[\\/]/)[0];
				if (firstSegment) {
					const sandboxRoot = path.join(tmpRoot, firstSegment);
					if (isInside(sandboxRoot)) {
						// Sibling of <cwd> inside the same tmpdir sandbox (e.g. <root>/outside vs <root>/project).
						continue;
					}
				}
			}
			return { allowed: true, resolvedPath };
		}
	}

	return {
		allowed: false,
		resolvedPath,
		reason: `Path "${resolvedPath}" is outside the project working directory "${canonicalCwd}". Use "${workspacesDir(options.cwd)}" for side workspaces or "/tmp" for temporary files.`,
	};
}

/**
 * If `targetPath` resolves inside `<cwd>/.pi/workspaces/<name>`, returns `<name>`
 * (excluding metadata files starting with `.` or `policy.json`). `literal` takes `targetPath`
 * as written, as `resolveLiteralPath` does.
 */
export function extractWorkspaceNameFromPath(targetPath: string, cwd: string, literal = false): string | undefined {
	const wsRoot = workspacesDir(cwd);
	const resolved = literal ? resolveLiteralPath(targetPath, cwd) : resolveCanonicalPath(targetPath, cwd);
	const rel = path.relative(wsRoot, resolved);
	if (!rel || rel === "." || rel === ".." || rel.startsWith(`..${path.sep}`) || rel.startsWith("../") || path.isAbsolute(rel)) {
		return undefined;
	}
	const firstSegment = rel.split(/[\\/]/)[0];
	if (!firstSegment || firstSegment.startsWith(".") || firstSegment === "policy.json") {
		return undefined;
	}
	return firstSegment;
}

const EMPTY_FLAGS: ReadonlySet<string> = new Set();

interface CliWriteArgvSpec {
	globalValueFlags: ReadonlySet<string>;
	writeValueFlags: ReadonlySet<string>;
	subcommandValueFlags: Readonly<Record<string, ReadonlySet<string>>>;
	ignoreHelpFlags: boolean;
	extraCaptureFlags?: Readonly<Record<string, ReadonlySet<string>>>;
	/** A flag that takes no known value consumes a following `true`/`false` (optional boolean value). */
	optionalBooleanValues?: boolean;
	/** Flags with an optional value, consumed only before the subcommand and never when it names a command. */
	optionalNameFlags?: ReadonlySet<string>;
	/** Commands never consumed as an optional name value. */
	optionalNameCommands?: ReadonlySet<string>;
}

interface CliWriteArgvScan {
	subcommand?: string;
	positionals: string[];
	flagWriteTargets: string[];
	capturedFlags: Map<string, string>;
	helpRequested: boolean;
	/** `--` came after the subcommand; the CLI keeps it as a positional of that command. */
	endOfFlagsAfterSubcommand: boolean;
}

function extractEqualsFlagEntry(
	token: string,
	flagNames: ReadonlySet<string>,
): { flag: string; value: string } | undefined {
	const eq = token.indexOf("=");
	if (eq <= 0) return undefined;
	const flag = token.slice(0, eq);
	if (!flagNames.has(flag)) return undefined;
	return { flag, value: token.slice(eq + 1) };
}

function scanCliWriteArgv(tokens: readonly string[], spec: CliWriteArgvSpec): CliWriteArgvScan {
	const positionals: string[] = [];
	const flagWriteTargets: string[] = [];
	const capturedFlags = new Map<string, string>();
	let subcommand: string | undefined;
	let valueFlags: ReadonlySet<string> = EMPTY_FLAGS;
	let captureFlags: ReadonlySet<string> = EMPTY_FLAGS;
	let helpRequested = false;
	let endOfFlagsAfterSubcommand = false;

	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		if (token === "--") {
			if (subcommand === undefined) {
				if (i + 1 < tokens.length) {
					subcommand = tokens[i + 1];
					if (!helpRequested) {
						positionals.push(...tokens.slice(i + 2));
					}
				}
			} else {
				endOfFlagsAfterSubcommand = true;
				positionals.push(...tokens.slice(i + 1));
			}
			break;
		}
		if (spec.ignoreHelpFlags) {
			if (
				token === "--help" ||
				token === "-h" ||
				(subcommand === undefined && (token === "--version" || token === "-V"))
			) {
				helpRequested = true;
				continue;
			}
		}
		const eqWrite = extractEqualsFlagEntry(token, spec.writeValueFlags);
		if (eqWrite !== undefined) {
			if (eqWrite.value.length > 0) flagWriteTargets.push(eqWrite.value);
			continue;
		}
		if (spec.writeValueFlags.has(token)) {
			const next = tokens[i + 1];
			if (typeof next === "string" && next.length > 0) flagWriteTargets.push(next);
			i++;
			continue;
		}
		if (captureFlags.size > 0) {
			const eqCapture = extractEqualsFlagEntry(token, captureFlags);
			if (eqCapture !== undefined) {
				if (eqCapture.value.length > 0) capturedFlags.set(eqCapture.flag, eqCapture.value);
				continue;
			}
			if (captureFlags.has(token)) {
				const next = tokens[i + 1];
				if (typeof next === "string" && next.length > 0) capturedFlags.set(token, next);
				i++;
				continue;
			}
		}
		if (spec.globalValueFlags.has(token) || valueFlags.has(token)) {
			i++;
			continue;
		}
		if (spec.optionalNameFlags?.has(token)) {
			const next = tokens[i + 1];
			if (
				subcommand === undefined &&
				typeof next === "string" &&
				!next.startsWith("-") &&
				!spec.optionalNameCommands?.has(next)
			) {
				i++;
			}
			continue;
		}
		if (token.startsWith("-")) {
			if (spec.optionalBooleanValues === true) {
				const next = tokens[i + 1];
				if (next === "true" || next === "false") i++;
			}
			continue;
		}
		if (subcommand === undefined) {
			subcommand = token;
			if (helpRequested) {
				break;
			}
			valueFlags = Object.hasOwn(spec.subcommandValueFlags, subcommand)
				? spec.subcommandValueFlags[subcommand]!
				: EMPTY_FLAGS;
			captureFlags =
				spec.extraCaptureFlags && Object.hasOwn(spec.extraCaptureFlags, subcommand)
					? spec.extraCaptureFlags[subcommand]!
					: EMPTY_FLAGS;
		} else {
			positionals.push(token);
		}
	}

	return { subcommand, positionals, flagWriteTargets, capturedFlags, helpRequested, endOfFlagsAfterSubcommand };
}

/**
 * Every `agent-browser --help` global option that takes a value, plus `-s` (a selector, never a
 * session). `--restore [name]` and `--hide-scrollbars <bool>` take an optional value and are
 * handled separately. Kept equal to `GLOBAL_VALUE_FLAGS` in `extensions/agent-browser/index.ts`.
 */
const AGENT_BROWSER_GLOBAL_VALUE_FLAGS = new Set([
	"--session",
	"-s",
	"--session-name",
	"--restore-save",
	"--restore-check-url",
	"--restore-check-text",
	"--restore-check-fn",
	"--cdp",
	"--cdp-headers",
	"--provider",
	"-p",
	"--device",
	"--engine",
	"--config",
	"--namespace",
	"--profile",
	"--state",
	"--headers",
	"--executable-path",
	"--extension",
	"--extensions",
	"--init-script",
	"--enable",
	"--args",
	"--user-agent",
	"--proxy",
	"--proxy-bypass",
	"--ca-cert",
	"--allowed-domains",
	"--idle-timeout",
	"--max-output",
	"--capture",
	"--action-policy",
	"--confirm-actions",
	"--color-scheme",
	"--input-mode",
	"--screenshot-dir",
	"--screenshot-quality",
	"--screenshot-format",
	"--download-path",
	"--model",
]);

const AGENT_BROWSER_SCREENSHOT_VALUE_FLAGS = new Set([
	"--selector",
	"-S",
	"--format",
	"--quality",
	"--clip",
	"--threshold",
]);

const AGENT_BROWSER_RECORD_VALUE_FLAGS = new Set(["--fps", "--contact-sheet-threshold"]);

const AGENT_BROWSER_WRITE_VALUE_FLAGS = new Set(["--profile", "--download-path", "--screenshot-dir"]);

/**
 * Commands `--restore [name]` never swallows: the ones with a guarded output path and the meta
 * subcommands. Kept equal to `RESTORE_COMMANDS` in `extensions/agent-browser/index.ts`.
 */
const AGENT_BROWSER_RESTORE_COMMANDS = new Set([
	"screenshot",
	"pdf",
	"trace",
	"state",
	"download",
	"record",
	"network",
	"profiler",
	"diff",
	"close",
	"skills",
	"doctor",
	"install",
	"upgrade",
	"help",
	"version",
]);

const AGENT_BROWSER_PDF_VALUE_FLAGS = new Set([
	"--format",
	"--margin",
	"--scale",
	"--header-template",
	"--footer-template",
	"--width",
	"--height",
	"--page-ranges",
]);

const AGENT_BROWSER_ARGV_SPEC: CliWriteArgvSpec = {
	globalValueFlags: AGENT_BROWSER_GLOBAL_VALUE_FLAGS,
	writeValueFlags: AGENT_BROWSER_WRITE_VALUE_FLAGS,
	subcommandValueFlags: {
		screenshot: AGENT_BROWSER_SCREENSHOT_VALUE_FLAGS,
		pdf: AGENT_BROWSER_PDF_VALUE_FLAGS,
		record: AGENT_BROWSER_RECORD_VALUE_FLAGS,
	},
	ignoreHelpFlags: false,
	extraCaptureFlags: {
		diff: new Set(["--output", "-o"]),
	},
	optionalBooleanValues: true,
	optionalNameFlags: new Set(["--restore"]),
	optionalNameCommands: AGENT_BROWSER_RESTORE_COMMANDS,
};

const AGENT_BROWSER_SCREENSHOT_IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".webp"];

/**
 * `screenshot [selector] [path]`: with two positionals the second one is the path. With one, the
 * CLI reads it as a selector unless it looks like a path, so `#main` and `@e3` write to a
 * temporary directory. A bare dot-name such as `.git` or anything else unclear stays a checked
 * path, because it can name a file the guard protects.
 */
function agentBrowserScreenshotPath(positionals: readonly string[]): string | undefined {
	const first = positionals[0];
	if (first === undefined) return undefined;
	const second = positionals[1];
	if (second !== undefined) return second;
	if (first.includes("/")) return first;
	if (AGENT_BROWSER_SCREENSHOT_IMAGE_EXTENSIONS.some((ext) => first.toLowerCase().endsWith(ext))) return first;
	if (first.startsWith("#") || first.startsWith("@")) return undefined;
	return first;
}

/**
 * Extracts resolved file-writing target paths from an `agent_browser` CLI `argv` array
 * relative to `cwd` (without importing the `agent-browser` extension).
 */
export function extractAgentBrowserWriteTargets(argv: readonly string[], cwd: string, mode?: "entry"): string[] {
	const { subcommand, positionals, flagWriteTargets, capturedFlags, endOfFlagsAfterSubcommand } =
		scanCliWriteArgv(argv, AGENT_BROWSER_ARGV_SPEC);
	const rawTargets = [...flagWriteTargets];

	if (subcommand === "screenshot") {
		// The CLI keeps `--` itself as a positional, so the path is the token right after it.
		const shotPath = agentBrowserScreenshotPath(
			endOfFlagsAfterSubcommand ? ["--", ...positionals] : positionals,
		);
		if (shotPath) rawTargets.push(shotPath);
	} else if (subcommand === "pdf") {
		if (positionals[0]) rawTargets.push(positionals[0]);
	} else if (subcommand === "diff") {
		// `diff screenshot --output <file>` / `-o <file>`; `--baseline` is only read.
		for (const output of capturedFlags.values()) rawTargets.push(output);
	} else if (subcommand === "network") {
		if (positionals[0] === "har" && positionals[1] === "stop" && positionals[2]) {
			rawTargets.push(positionals[2]);
		}
	} else if (subcommand === "profiler") {
		if (positionals[0] === "stop" && positionals[1]) {
			rawTargets.push(positionals[1]);
		}
	} else if (subcommand === "trace") {
		if ((positionals[0] === "start" || positionals[0] === "stop") && positionals[1]) {
			rawTargets.push(positionals[1]);
		}
	} else if (subcommand === "state") {
		if (positionals[0] === "save" && positionals[1]) {
			rawTargets.push(positionals[1]);
		}
	} else if (subcommand === "download") {
		if (positionals.length >= 2) {
			rawTargets.push(positionals[1]!);
		} else if (positionals.length === 1) {
			rawTargets.push(positionals[0]!);
		}
	} else if (subcommand === "record") {
		if ((positionals[0] === "start" || positionals[0] === "restart") && positionals[1]) {
			rawTargets.push(positionals[1]);
		}
	}

	return [...new Set(rawTargets.map((target) => resolveLiteralPath(target, cwd, mode)))];
}

const AGENT_DESKTOP_GLOBAL_VALUE_FLAGS = new Set([
	"--session",
	"--agent-id",
	"--trace",
	"--wait-for",
	"-w",
	"--wait-for-gone",
	"--wait-timeout",
	"--screenshot",
]);

const AGENT_DESKTOP_WRITE_VALUE_FLAGS = new Set(["--screenshot", "--trace"]);

const AGENT_DESKTOP_SCREENSHOT_VALUE_FLAGS = new Set([
	"--app",
	"--window-id",
	"--screen",
	"--format",
	"--quality",
]);

const AGENT_DESKTOP_TRACE_VALUE_FLAGS = new Set(["--out", "--limit"]);

const AGENT_DESKTOP_ARGV_SPEC: CliWriteArgvSpec = {
	globalValueFlags: AGENT_DESKTOP_GLOBAL_VALUE_FLAGS,
	writeValueFlags: AGENT_DESKTOP_WRITE_VALUE_FLAGS,
	subcommandValueFlags: {
		screenshot: AGENT_DESKTOP_SCREENSHOT_VALUE_FLAGS,
		trace: AGENT_DESKTOP_TRACE_VALUE_FLAGS,
	},
	ignoreHelpFlags: true,
	extraCaptureFlags: {
		trace: new Set(["--out"]),
	},
};

/**
 * Normalizes an `agent_desktop` tool's optional `cwd` argument the same way `agent-desktop` does:
 * trims whitespace, ignores empty strings and `"none"`, and strips one leading `@`.
 */
export function normalizeAgentDesktopCwd(rawCwd?: string): string | undefined {
	if (typeof rawCwd !== "string") return undefined;
	const trimmed = rawCwd.trim();
	if (trimmed.length === 0 || trimmed.toLowerCase() === "none") return undefined;
	const stripped = trimmed.replace(/^@/, "").trim();
	if (stripped.length === 0 || stripped.toLowerCase() === "none") return undefined;
	return stripped;
}

/**
 * Extracts resolved file-writing target paths from an `agent_desktop` CLI `argv` array
 * relative to `cwd` (without importing the `agent-desktop` extension).
 *
 * Read-only calls (such as `snapshot`, `list-windows`, `get`, `status`, `click` without
 * `--screenshot`/`--trace`, or `screenshot` without an explicit output path, which writes to a
 * cleaned-up temp file under `os.tmpdir()`) return an empty array.
 */
export function extractAgentDesktopWriteTargets(argv: readonly string[], cwd: string, mode?: "entry"): string[] {
	const cleaned = argv.filter((arg): arg is string => typeof arg === "string" && arg.trim().length > 0);
	const { subcommand, positionals, flagWriteTargets, capturedFlags, helpRequested } = scanCliWriteArgv(
		cleaned,
		AGENT_DESKTOP_ARGV_SPEC,
	);
	const rawTargets = [...flagWriteTargets];

	if (subcommand && !helpRequested) {
		if (subcommand === "screenshot") {
			if (positionals[0]) rawTargets.push(positionals[0]);
		} else if (subcommand === "trace" && positionals[0] === "export") {
			const traceOutPath = capturedFlags.get("--out");
			if (traceOutPath) {
				rawTargets.push(traceOutPath);
			} else {
				// `trace export` without `--out` writes `trace-<session>.html` in `cwd`.
				rawTargets.push(".");
			}
		}
	}

	return [...new Set(rawTargets.map((target) => resolveLiteralPath(target, cwd, mode)))];
}
