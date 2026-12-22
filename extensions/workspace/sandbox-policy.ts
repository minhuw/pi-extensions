import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { GroupHold, SandboxOperation, SandboxPermit, SandboxPolicy } from "../sandbox-contract.ts";
import {
	containsPath, denyProjectPath, ensureWorkspacesClosure, expandHomeTokens, inspectBashCommand, policyFilePath, readProjectPolicySync,
	resolveLiteralPath, revocationPaths, updateProjectPolicy, workspacesDir,
} from "./policy.ts";
import { registryFilePath, validateWorkspaceName, withRegistryLock, type WorkspaceTouchResult } from "./registry.ts";
import { canonicalDirectoryIdentity, inspectApproval, isCurrentGrant, sameDirectory, type SandboxGrant } from "./sandbox-grants.ts";
import {
	authorizeWorkspaceRoots, commitWorkspaceLaunch, enclosingWorkspaces, withLaunchRegistries, type WorkspaceAccess, type WorkspaceRoots,
} from "./sandbox-registry.ts";

export { isCurrentGrant, type SandboxGrant } from "./sandbox-grants.ts";

interface Session {
	id: string;
	owner: string;
	root?: string;
	grants: Map<string, SandboxGrant>;
}

interface Options {
	ctx: ExtensionContext;
	owner: string;
	sessions(): Session[];
	activeSessionIds: Set<string>;
	/** Revocation only. Other sessions never contribute to the effective policy. */
	projectSessions?(): Iterable<Map<string, SandboxGrant>>;
	interactive(): boolean;
	assertCurrent(): void;
	onTouch?(result: WorkspaceTouchResult): void;
}

const realpath = fs.realpathSync.native;
const sorted = (paths: Iterable<string>) => [...new Set(paths)].sort();
const inside = (dir: string, target: string) => containsPath(dir.toLowerCase(), target.toLowerCase());
const optionalStat = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });

/** TMPDIR is user-controlled. Only trust a temporary folder below a known system temporary root. */
let darwinUserTemp: string | undefined;
function temporaryRoots(): string[] {
	const temp = realpath("/tmp");
	if (temp !== (process.platform === "darwin" ? "/private/tmp" : "/tmp")) throw new Error("Cannot verify /tmp.");
	const roots = [temp];
	if (process.platform === "darwin") {
		darwinUserTemp ??= execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], {
			encoding: "utf8", env: {}, timeout: 3000,
		}).trim();
		const userTemp = realpath(darwinUserTemp);
		if (!/^\/private\/var\/folders\/[^/]+\/[^/]+\/T$/.test(userTemp) || fs.statSync(userTemp).uid !== process.getuid?.()) {
			throw new Error("Cannot verify the macOS user temporary directory.");
		}
		roots.push(userTemp);
	}
	// os.tmpdir() is covered only if it lies within these roots. An environment override
	// must never reopen a read-only child or bypass the static temp-sibling check.
	return roots;
}

function gitPointer(file: string): string {
	const stat = fs.lstatSync(file);
	if (!stat.isFile() || stat.size > 16384) throw new Error(`Invalid Git pointer at "${file}".`);
	const text = fs.readFileSync(file, "utf8").replace(/\r?\n$/, "");
	if (!text || /[\r\n\0]/.test(text)) throw new Error(`Invalid Git pointer at "${file}".`);
	return text;
}

/** The checkout that standalone Git metadata records as its own. Any failure leaves it unverified, never writable. */
function recordedWorktree(git: string): string | undefined {
	try {
		// Read this one file only, without includes, user configuration or repository discovery.
		const worktree = execFileSync("git", ["config", "--file", path.join(git, "config"), "--null", "--get", "core.worktree"], {
			cwd: "/", encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000,
			env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
		});
		return realpath(path.resolve(git, worktree.replace(/\0$/, "")));
	} catch {
		return undefined;
	}
}

/** A .git file alone is not evidence that an arbitrary external directory belongs to this worktree. */
function gitLayout(root: string, searchParents: boolean) {
	let top = root;
	let entry = path.join(top, ".git");
	while (!optionalStat(entry)) {
		if (!searchParents || path.dirname(top) === top) return undefined;
		top = path.dirname(top);
		entry = path.join(top, ".git");
	}
	const pointer = fs.lstatSync(entry).isFile();
	let git = entry;
	let common = entry;
	if (pointer) {
		const match = /^gitdir: (.+)$/.exec(gitPointer(entry));
		if (!match) throw new Error(`Invalid Git worktree pointer at "${entry}".`);
		git = realpath(path.resolve(top, match[1]!));
		common = git;
		// Only linked worktrees have a commondir. Submodules and --separate-git-dir checkouts do not.
		if (optionalStat(path.join(git, "commondir"))) {
			common = realpath(path.resolve(git, gitPointer(path.join(git, "commondir"))));
			const backlink = path.resolve(git, gitPointer(path.join(git, "gitdir")));
			if (path.dirname(git) !== path.join(common, "worktrees") || realpath(backlink) !== entry ||
				!fs.lstatSync(backlink).isFile() || !fs.lstatSync(path.join(git, "HEAD")).isFile()) {
				throw new Error(`Git worktree registration does not match "${entry}".`);
			}
		}
	}
	const gitId = canonicalDirectoryIdentity(git);
	const commonId = git === common ? gitId : canonicalDirectoryIdentity(common);
	if (path.dirname(common) === common || !fs.lstatSync(path.join(common, "HEAD")).isFile() ||
		!fs.lstatSync(path.join(common, "objects")).isDirectory() ||
		!["refs", "reftable"].some((name) => optionalStat(path.join(common, name))?.isDirectory())) {
		throw new Error(`Cannot verify Git metadata for "${top}".`);
	}
	const herder = path.join(common, "herder");
	if (inside(herder, root)) {
		const parts = path.relative(herder, top).split(path.sep);
		if (git === common || parts.length !== 3 || parts[0] !== "worktrees") {
			throw new Error(`Unverified Herder worktree at "${root}".`);
		}
	} else if (inside(common, root)) {
		throw new Error(`Cannot sandbox a project inside Git metadata at "${root}".`);
	}
	const stat = fs.lstatSync(entry, { bigint: true });
	const identity = [top, canonicalDirectoryIdentity(top), git, gitId, common, commonId, `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`];
	const standalone = pointer && git === common;
	const owned = !standalone || recordedWorktree(git) === top;
	return { top, entry, pointer, standalone, owned, git, common, commonId, herder, identity };
}

/** The caller supplies its verified, caller-first chain. Git metadata alone cannot nominate a policy file. */
function projectApprovals(cwd: string, sessions: readonly { root?: string }[]) {
	const roots = new Set([cwd]);
	const identities: string[][] = [];
	if (sessions[0]?.root === cwd && sessions.some(({ root }) => root && root !== cwd)) {
		// A scratch directory inside a checkout is not another registered worktree. Neither is an
		// unverified pointer, which a copy could share with the real checkout.
		const local = gitLayout(cwd, false);
		if (local) {
			identities.push(local.identity);
			for (const { root } of sessions.slice(1)) {
				if (!root) break;
				if (roots.has(root)) continue;
				const parent = gitLayout(root, false);
				if (!local.owned || !parent?.owned || parent.common !== local.common || parent.commonId !== local.commonId) break;
				roots.add(root);
				identities.push(parent.identity);
			}
		}
	}
	const grants = [...roots].flatMap((root) => readProjectPolicySync(root).grants ?? []).filter(isCurrentGrant);
	return { grants, roots, identity: JSON.stringify(identities) };
}

export function effectiveProjectGrants(cwd: string, sessions: readonly { root?: string }[]): SandboxGrant[] {
	return projectApprovals(realpath(cwd), sessions).grants;
}

/** More specific workspace and Herder worktree roots may reopen only their own part of a protected tree. */
function layout(cwd: string, roots: string[], grants: SandboxGrant[], policyRoots: Iterable<string> = []) {
	const projects = [cwd, ...roots];
	const reopen = new Set(projects);
	const temporary = temporaryRoots();
	const directories = new Set(projects);
	const files = new Set<string>();
	const readOnly = new Set<string>();
	const fixed = new Set<string>();
	const secondary = new Map<string, string | undefined>();
	const activeStore = path.join(cwd, ".pi", "workspaces");
	// Bubblewrap can bind only existing paths. Never populate an empty checkout or
	// Git admin directory for it. Keep absent paths in the static guard and record
	// presence and identity so a change before the synchronous launch invalidates the permit.
	function protectSecondary(dir: string, store = false) {
		if (dir === activeStore || secondary.has(dir)) return;
		readOnly.add(dir);
		const pi = path.dirname(dir);
		if (store && optionalStat(pi)) canonicalDirectoryIdentity(pi);
		const identity = optionalStat(dir) && canonicalDirectoryIdentity(dir);
		secondary.set(dir, identity);
		// Mounting workspaces alone leaves its parent free to be renamed.
		if (store && identity) fixed.add(pi);
	}
	const gitEntries = new Set([path.join(cwd, ".git")]);
	const repositories: string[][] = [];
	const unverified = new Set<string>();
	let restricted: ReturnType<typeof gitLayout>;
	const protectAncestors = (dir: string) => {
		for (let item = dir; path.dirname(item) !== item; item = path.dirname(item)) {
			fixed.add(item);
			if (path.basename(item) === "workspaces" && path.basename(path.dirname(item)) === ".pi") {
				readOnly.add(item);
				const name = path.relative(item, dir).split(path.sep)[0];
				if (name && (validateWorkspaceName(name) !== name || name.toLowerCase() === "policy.json")) {
					throw new Error(`Unsafe workspace root "${dir}".`);
				}
			}
		}
	};
	for (const root of policyRoots) {
		if (root === cwd) continue;
		protectAncestors(root);
		protectSecondary(path.join(root, ".pi", "workspaces"), true);
	}
	for (const root of projects) {
		protectAncestors(root);
		if (root === cwd) protectAncestors(activeStore);
		else protectSecondary(path.join(root, ".pi", "workspaces"), true);
		const git = gitLayout(root, root === cwd);
		if (!git) continue;
		repositories.push(git.identity);
		gitEntries.add(git.entry);
		fixed.add(git.entry);
		if (git.pointer) readOnly.add(git.entry);
		if (git.top !== root) {
			protectSecondary(path.join(git.top, ".pi", "workspaces"), true);
			if (grants.some((grant) => grant.kind === "directory" && grant.path === git.top)) {
				reopen.add(git.top);
			} else {
				// A reset from a subdirectory can move HEAD for the entire checkout. Even a
				// shared temporary directory or a broader approval must not reopen it.
				restricted = git;
				readOnly.add(git.top);
				readOnly.add(git.common);
				readOnly.add(git.git);
			}
		}
		// Standalone metadata kept in a side workspace follows that workspace's ownership, unless the checkout is in there too.
		const holder = git.standalone ? /^.+\/\.pi\/workspaces\/[^/]+(?=\/|$)/.exec(git.common)?.[0] : undefined;
		for (const dir of [git.git, git.common]) {
			if (!git.owned) unverified.add(dir);
			else if (git.common !== restricted?.common && (!holder || containsPath(holder, root))) directories.add(dir);
			protectAncestors(dir);
		}
		// A linked checkout nested inside its own main checkout may need to reopen
		// that checkout's metadata under an enclosing workspace store, never its peers.
		// A submodule's own metadata lies within its superproject's, which can be read-only too.
		if (git.pointer && directories.has(git.common) &&
			(git.standalone ? git.owned : containsPath(path.dirname(git.common), root))) reopen.add(git.common);
		if (path.basename(git.common) === ".git") protectSecondary(path.join(path.dirname(git.common), ".pi", "workspaces"), true);
		protectSecondary(git.herder);
		// Only the superproject can verify the Herder worktree around a submodule.
		let outer: ReturnType<typeof gitLayout> = git;
		while (outer?.standalone && outer.top.includes(`${path.sep}.git${path.sep}herder${path.sep}`)) {
			outer = gitLayout(path.dirname(outer.top), true);
			if (outer) protectSecondary(outer.herder);
		}
	}
	// Another project root may still verify the same metadata.
	for (const dir of unverified) if (!directories.has(dir)) readOnly.add(dir);
	for (const dir of fixed) {
		if (dir.endsWith(`${path.sep}.git${path.sep}herder`) && !readOnly.has(dir)) {
			throw new Error(`Cannot verify the active Herder worktree under "${dir}".`);
		}
	}
	const protectedPath = (file: string) => [...readOnly].some((boundary) => inside(boundary, file) &&
		![...reopen].some((root) => root !== boundary && containsPath(boundary, root) && containsPath(root, file)));
	// An ordinary directory approval for another checkout covers its files only.
	// Its pointer and unrelated metadata can otherwise be writable through shared temp.
	for (const grant of grants) {
		if (grant.kind !== "directory" || gitEntries.has(path.join(grant.path, ".git")) || protectedPath(grant.path)) continue;
		const git = gitLayout(grant.path, false);
		if (!git) continue;
		repositories.push(git.identity);
		gitEntries.add(git.entry);
		fixed.add(git.top);
		fixed.add(git.entry);
		if (git.pointer) readOnly.add(git.entry);
		if (!directories.has(git.common)) readOnly.add(git.common);
	}
	for (const dir of [...directories, ...temporary]) {
		if (path.dirname(dir) === dir || protectedPath(dir)) throw new Error(`Unsafe sandbox root "${dir}".`);
	}
	for (const grant of grants) {
		if (protectedPath(grant.path)) continue;
		(grant.kind === "directory" ? directories : files).add(grant.path);
	}
	const staticReadOnly = sorted(readOnly);
	const policy: SandboxPolicy = {
		writableDirectories: sorted([...directories, ...temporary]), writableFiles: sorted(files),
		readOnly: process.platform === "linux" ? staticReadOnly.filter((dir) =>
			fixed.has(dir) || !secondary.has(dir) || secondary.get(dir) !== undefined) : staticReadOnly,
		fixed: sorted(fixed),
	};
	// The wire-format policy contains paths only. Keep their identities private to this invocation.
	const identities = policy.writableDirectories.map(canonicalDirectoryIdentity);
	const exactFiles = policy.writableFiles.map((file) => inspectApproval(file));
	const key = JSON.stringify([policy, identities, exactFiles, repositories, [...secondary]]);
	return { policy, key, directories, temporary, gitEntries, protectedPath, restricted, staticReadOnly, secondary };
}

type Layout = ReturnType<typeof layout>;
type Kind = SandboxGrant["kind"];
interface Target {
	path: string;
	kind?: Kind;
	traversal: boolean;
	deletes: boolean;
}

function shellTargets(op: SandboxOperation, cwd: string, spec: Layout) {
	const actual = realpath(path.resolve(cwd, op.cwd));
	const directory = canonicalDirectoryIdentity(actual);
	if (op.kind === "bash" ? actual !== cwd :
		!containsPath(cwd, actual) && !spec.temporary.some((dir) => containsPath(dir, actual))) {
		throw new Error(`Sandbox cwd "${actual}" is outside the permitted working directories.`);
	}
	const store = workspacesDir(cwd);
	const state = [policyFilePath(cwd), registryFilePath(cwd), path.join(store, ".registry.lock"),
		{ tree: path.join(store, ".recovery") }, ...spec.gitEntries];
	const hints = new Map<string, { kind?: Kind; traversal: boolean }>();
	const inspection = inspectBashCommand(op.command, actual, cwd, state, {
		target(file, verb, args, effectiveCwd) {
			const kind = verb === "mkdir" ? "directory" : ["touch", ">", "tee", "dd"].includes(verb) ? "file" : undefined;
			const prior = hints.get(file);
			const traversal = !!prior?.traversal || args.some((arg) => {
				const word = arg.replace(/^(?:of|--[\w-]+)=/, "");
				return /^\.\.(?:\/|$)/.test(word) && resolveLiteralPath(word, effectiveCwd) === file;
			});
			hints.set(file, { kind: prior && prior.kind !== kind ? undefined : kind, traversal });
		},
		removing(target, argument) {
			const suffix = argument && !path.isAbsolute(argument) ? path.normalize(argument).replace(/\/$/, "") : undefined;
			const removesRoot = spec.staticReadOnly.some((dir) => {
				if (!dir.endsWith(`${path.sep}.pi${path.sep}workspaces`)) return false;
				if (inside(target, dir) || path.dirname(target).toLowerCase() === dir.toLowerCase()) return true;
				if (!suffix) return false;
				const candidate = path.join(dir, path.basename(suffix));
				return candidate.toLowerCase().endsWith(`/${suffix.toLowerCase()}`) && !!optionalStat(candidate);
			});
			const removesCheckout = suffix && [...spec.gitEntries].some((entry) =>
				path.dirname(entry).toLowerCase().endsWith(`/${suffix.toLowerCase()}`));
			if (removesRoot || removesCheckout) {
				throw new Error(`Cannot remove or rename a workspace root "${argument ?? target}". Use workspace release or /workspace gc.`);
			}
		},
	});
	if (inspection.namedStateFile) throw new Error(`Blocked change to protected Workspace state "${inspection.namedStateFile}".`);
	const targets: Target[] = inspection.writeTargets.map((target) => ({ traversal: false, ...target, ...hints.get(target.path) }));
	if (actual !== cwd) targets.unshift({ path: actual, traversal: /^\.\.(?:\/|$)/.test(op.cwd), deletes: false });
	const names = new Set<string>();
	for (const target of targets) {
		if (!inside(store, target.path)) continue;
		const name = path.relative(store, target.path).split(path.sep)[0]!;
		if (!name || name.toLowerCase() === "policy.json" || validateWorkspaceName(name) !== name) {
			throw new Error(`Blocked write to protected workspace path "${target.path}".`);
		}
		if (inside(path.join(store, name, ".pi", "workspaces"), target.path)) {
			throw new Error(`Blocked write to a nested workspace store at "${target.path}".`);
		}
		if (!target.deletes) names.add(name);
	}
	return { targets, names: [...names], key: JSON.stringify([op.kind, op.command, op.cwd, actual, directory, targets]) };
}

/** Retain the static sibling and ../ checks even though the native policy also covers shared temp. */
function needsApproval(cwd: string, target: Target, spec: Layout, names: string[]) {
	const file = target.path;
	if (spec.protectedPath(file)) {
		if (names.some((name) => {
			const proposed = path.join(workspacesDir(cwd), name);
			return !optionalStat(proposed) && containsPath(proposed, file);
		})) return false;
		if (spec.restricted && (inside(spec.restricted.top, file) || inside(spec.restricted.common, file))) {
			throw new Error(`Blocked write to protected Git checkout at "${file}". To allow the entire checkout, ask the user to run /workspace allow ${spec.restricted.top}.`);
		}
		throw new Error(`Blocked write to protected path "${file}". Use workspace create to claim a workspace.`);
	}
	if ([...spec.directories].some((dir) => containsPath(dir, file))) return false;
	if (spec.policy.writableFiles.includes(file)) {
		if (target.kind === "directory") throw new Error(`A file approval cannot create a directory at "${file}".`);
		return false;
	}
	if (target.traversal) return true;
	return !spec.temporary.some((temp) => {
		if (!containsPath(temp, file)) return false;
		if (!containsPath(temp, cwd)) return true;
		const first = path.relative(temp, cwd).split(path.sep)[0];
		return !first || !containsPath(path.join(temp, first), file);
	});
}

function denied(file: string) {
	return new Error(`Blocked write outside the project at "${file}". Ask the user to run /workspace allow ${file}, or use write or edit for a single write.`);
}

function changed(): never {
	throw new Error("Sandbox authorization, input or path identity changed before launch. Request a new launch.");
}

export function createSandboxPolicy(options: Options) {
	const { ctx, owner, activeSessionIds, onTouch } = options;
	const cwd = realpath(ctx.cwd);
	const store = workspacesDir(cwd);
	const ignore = path.join(store, ".gitignore");
	const projectIdentity = canonicalDirectoryIdentity(cwd);
	if (path.dirname(cwd) === cwd) throw new Error("Cannot sandbox the filesystem root.");

	function sessions() {
		options.assertCurrent();
		const chain = options.sessions();
		if (realpath(ctx.cwd) !== cwd || !sameDirectory(projectIdentity, canonicalDirectoryIdentity(cwd)) ||
			!owner || chain[0]?.owner !== owner || chain.some((session) => !activeSessionIds.has(session.id))) changed();
		return chain;
	}

	function grants(chain: Session[], project: SandboxGrant[]) {
		return [...project, ...chain.flatMap((session) => [...session.grants.values()].filter(isCurrentGrant))];
	}

	async function save(
		observed: ReturnType<typeof inspectApproval>, kind: Kind, scope: "project" | "session", assertInput: () => void,
	) {
		function confirmGrant() {
			assertInput();
			const current = inspectApproval(observed.path);
			if (current.kind !== observed.kind || !sameDirectory(observed.identity, current.identity) || current.path !== observed.path) changed();
			const spec = layout(cwd, [], current.kind === "directory" ? [current] : []);
			if (spec.protectedPath(current.path)) throw new Error(`Cannot approve protected path "${current.path}".`);
			if (current.kind !== "missing") return current;
			if (kind === "file") {
				if (process.platform !== "darwin") throw new Error("The sandbox cannot create an exact regular file on this system.");
				return { ...current, kind };
			}
			fs.mkdirSync(current.path);
			const created = inspectApproval(current.path);
			if (created.kind !== "directory" || created.path !== current.path ||
				!sameDirectory(current.identity, canonicalDirectoryIdentity(path.dirname(current.path)))) changed();
			return created;
		}
		if (scope === "project") {
			await updateProjectPolicy(cwd, (policy) => {
				const grant = confirmGrant();
				policy.allowedPaths = policy.allowedPaths.filter((file) => file !== grant.path);
				policy.grants = [...(policy.grants ?? []).filter((saved) => saved.path !== grant.path), grant];
			});
		} else {
			const grant = confirmGrant();
			sessions()[0]!.grants.set(grant.path, grant);
		}
	}

	async function allow(
		raw: string, scope: "project" | "session",
		tool?: { literal: true; kind?: "file"; observed?: ReturnType<typeof inspectApproval> },
	) {
		sessions();
		const file = path.resolve(cwd, tool?.literal ? raw : expandHomeTokens(raw));
		const observed = tool?.observed ?? inspectApproval(file);
		if (tool?.observed && inspectApproval(file).path !== observed.path) changed();
		let kind: Kind;
		if (tool?.kind === "file") {
			if (observed.kind === "directory") throw new Error(`Expected a regular file at "${observed.path}".`);
			kind = "file";
		} else if (observed.kind === "missing") {
			if (!options.interactive()) throw new Error(`Confirm whether "${file}" will be a file or a directory.`);
			const directory = "Create and allow this directory and its contents";
			const regular = "Allow only this regular file";
			const choice = await ctx.ui.select(`What should Workspace allow at "${observed.path}"?`,
				[...(process.platform === "darwin" ? [regular] : []), directory, "Deny"]);
			if (choice !== directory && choice !== regular) throw denied(file);
			kind = choice === directory ? "directory" : "file";
		} else kind = observed.kind;
		await save(observed, kind, scope, sessions);
	}

	async function deny(raw: string) {
		sessions();
		const paths = revocationPaths(cwd, raw);
		await denyProjectPath(cwd, raw, sessions);
		for (const map of options.projectSessions?.() ?? [sessions()[0]!.grants]) {
			for (const [key, grant] of map) {
				if (paths.some((dir) => containsPath(dir, grant.path))) map.delete(key);
			}
		}
	}

	async function paths() {
		const chain = sessions();
		return sorted(grants(chain, effectiveProjectGrants(cwd, chain)).map((grant) => grant.path));
	}

	async function preflight(op: SandboxOperation) {
		const chain = sessions().map(({ id, owner, root, grants }) => ({ id, owner, root, grants }));
		const access: WorkspaceAccess = { sessions: chain, activeSessionIds, onTouch };
		const { identity, roots: policyRoots } = projectApprovals(cwd, chain);
		const original = [op.kind, op.command, op.cwd];
		function assertInput() {
			const current = sessions();
			ancestors.assertCurrent();
			if (op.kind !== original[0] || op.command !== original[1] || op.cwd !== original[2] ||
				current.length !== chain.length || current.some(({ id, owner, root, grants }, i) =>
					id !== chain[i]!.id || owner !== chain[i]!.owner || root !== chain[i]!.root || grants !== chain[i]!.grants)) changed();
		}
		// First check the entire target batch and its quota. No registry changes or approvals here.
		const base = layout(cwd, [], [], policyRoots);
		const initial = shellTargets(op, cwd, base);
		const ancestors = await enclosingWorkspaces(cwd, access);
		const { roots: proposed } = await authorizeWorkspaceRoots(cwd, initial.names, access, "check");
		function resolve(roots: string[], requireApproval: boolean) {
			assertInput();
			const project = projectApprovals(cwd, chain);
			if (project.identity !== identity) changed();
			const spec = layout(cwd, roots, grants(chain, project.grants), policyRoots);
			for (const [dir, id] of base.secondary) {
				if (!spec.secondary.has(dir) || spec.secondary.get(dir) !== id) changed();
			}
			const inspected = shellTargets(op, cwd, spec);
			if (inspected.key !== initial.key) changed();
			const pending = inspected.targets.filter((target) => needsApproval(cwd, target, spec, inspected.names));
			if (requireApproval && pending.length) throw denied(pending[0]!.path);
			return { spec, pending };
		}
		const checked = resolve(proposed, false);
		for (const [dir, id] of checked.spec.secondary) base.secondary.set(dir, id);
		let { pending } = checked;
		while (pending.length) {
			const target = pending[0]!;
			if (!options.interactive() || !ctx.ui?.select) throw denied(target.path);
			const observed = inspectApproval(target.path);
			const kind = observed.kind === "missing" ? target.kind : observed.kind;
			if (!kind) throw new Error(`Cannot infer the type of "${target.path}". Ask the user to run /workspace allow ${target.path}.`);
			const description = kind === "directory"
				? `${observed.kind === "missing" ? "Create and allow" : "Allow"} directory "${observed.path}" and its contents?`
				: `Allow writes to the regular file "${observed.path}" only?`;
			const choice = await ctx.ui.select(description, ["Allow for this session", "Allow for this project", "Deny"]);
			if (choice !== "Allow for this session" && choice !== "Allow for this project") throw denied(target.path);
			await save(observed, kind, choice === "Allow for this session" ? "session" : "project", () => {
				assertInput();
				if (shellTargets(op, cwd, layout(cwd, proposed, [])).key !== initial.key) changed();
			});
			pending = resolve(proposed, false).pending;
			if (pending.some((other) => other.path === target.path)) changed();
		}
		return { proposed, names: initial.names, access, ancestors: ancestors.scopes, resolve, assertInput };
	}

	function storeIdentity() {
		const id = canonicalDirectoryIdentity(store);
		const stat = optionalStat(ignore);
		if (!stat?.isFile() || stat.nlink !== 1) throw new Error(`Invalid workspace .gitignore: ${ignore}`);
		return id;
	}

	async function authorize(op: SandboxOperation): Promise<SandboxPermit> {
		const { proposed, names, access, ancestors, resolve, assertInput } = await preflight(op);
		function permit(prepared?: WorkspaceRoots): SandboxPermit {
			const roots = prepared?.roots ?? [];
			const storeId = storeIdentity();
			const { spec } = resolve(roots, true);
			const serialized = JSON.stringify(spec.policy);
			let consumed = false;
			return {
				policy: spec.policy,
				async commit(spawn) {
					if (consumed) throw new Error("This sandbox launch permit was already consumed.");
					consumed = true;
					assertInput();
					const launch = (hold?: GroupHold) => {
						// The final read and the caller's spawn must be synchronous, after any hold lock wait.
						if (storeIdentity() !== storeId || resolve(roots, true).spec.key !== spec.key || JSON.stringify(spec.policy) !== serialized) changed();
						return spawn(hold);
					};
					return prepared || ancestors.length ? commitWorkspaceLaunch(cwd, prepared, access, launch, ancestors) : launch();
				},
			};
		}
		return withLaunchRegistries(ancestors, access, async () => {
			// Protect the containing directory even while initializing the child's store.
			assertInput();
			if (!proposed.length && !names.length) {
				// A read-only local store needs no lock or hold, even if new roots appear later.
				if (!optionalStat(ignore)) await ensureWorkspacesClosure(cwd);
				return permit();
			}
			return withRegistryLock(cwd, async () => {
				resolve(proposed, true);
				return permit(await authorizeWorkspaceRoots(cwd, names, access, "register"));
			});
		});
	}

	return {
		async check(op: SandboxOperation): Promise<void> { await preflight(op); },
		authorize, allow, deny, paths,
	};
}
