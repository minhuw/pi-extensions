import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
	SessionManager,
	type ExtensionContext,
	type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { parseTestScript } from "../../../tests/support/manifest.ts";
import { runWorkspaceGc } from "../gc.ts";
import workspaceExtension, {
	CHILD_SESSION_HOOKS,
	SESSION_LINK_TYPE,
	type ChildSessionHook,
} from "../index.ts";
import {
	agentBrowserExternalPaths,
	agentDesktopExternalPaths,
} from "./support/policy-helpers.ts";
import {
	createWorkspaceSandbox,
	loadToolCallHandler,
	startWorkspaceSession,
	type WorkspaceSandbox,
} from "./support/session-harness.ts";
import {
	allowProjectPath,
	denyProjectPath,
	ensureWorkspacesClosure,
	evaluatePathAccess,
	extractAgentBrowserWriteTargets,
	extractAgentDesktopWriteTargets,
	isSubpath,
	readProjectPolicy,
	resolveCanonicalPath,
	resolveGitCommonDirs,
	workspacesDir,
} from "../policy.ts";
import {
	inspectWorkspaceSafety,
	markSessionWorkspacesClosed,
	pruneProjectsIndex,
	readProjectsIndex,
	readRegistry,
	registerProjectInIndex,
	releaseWorkspace,
	setWorkspacePin,
	syncWorkspaces,
	touchWorkspace,
	WORKSPACE_LIMITS,
} from "../registry.ts";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

function initGitRepo(dir: string): void {
	fs.mkdirSync(dir, { recursive: true });
	git(dir, ["init"]);
	git(dir, ["config", "user.email", "test@example.com"]);
	git(dir, ["config", "user.name", "Test User"]);
}

function commitFile(dir: string, relPath: string, content: string, message = `commit ${relPath}`): void {
	const full = path.join(dir, relPath);
	fs.mkdirSync(path.dirname(full), { recursive: true });
	fs.writeFileSync(full, content, "utf8");
	git(dir, ["add", relPath]);
	git(dir, ["commit", "-m", message]);
}

let sandbox: WorkspaceSandbox;
let sandboxRoot: string;
let projectCwd: string;
let outsideDir: string;
let agentDir: string;
let sessionDir: string;

beforeEach(async () => {
	sandbox = await createWorkspaceSandbox("pi-workspace-test-");
	({ sandboxRoot, projectCwd, outsideDir, agentDir, sessionDir } = sandbox);
});

afterEach(async () => {
	await sandbox.cleanup();
});

describe("policy.ts — path canonicalization and access policy", () => {
	it("creates <cwd>/.pi/workspaces/.gitignore with '*' without touching <cwd>/.gitignore", async () => {
		const wsDir = await ensureWorkspacesClosure(projectCwd);
		expect(wsDir).toBe(workspacesDir(projectCwd));
		const gitignore = await readFile(path.join(wsDir, ".gitignore"), "utf8");
		expect(gitignore).toBe("*\n");
		expect(fs.existsSync(path.join(projectCwd, ".gitignore"))).toBe(false);
	});

	it("expands ~ and $HOME and resolves symlinks (including broken symlinks) escaping <cwd>", async () => {
		expect(resolveCanonicalPath("~/some-test-dir")).toBe(
			path.join(resolveCanonicalPath(os.homedir()), "some-test-dir"),
		);
		expect(resolveCanonicalPath("$HOME/some-test-dir")).toBe(
			path.join(resolveCanonicalPath(os.homedir()), "some-test-dir"),
		);

		const symlinkPath = path.join(projectCwd, "escape-link");
		await symlink(outsideDir, symlinkPath);
		const resolvedViaSymlink = resolveCanonicalPath(path.join(symlinkPath, "nested", "file.txt"), projectCwd);
		expect(resolvedViaSymlink).toBe(path.join(resolveCanonicalPath(outsideDir), "nested", "file.txt"));
		expect(isSubpath(projectCwd, resolvedViaSymlink)).toBe(false);

		const brokenSymlink = path.join(projectCwd, "broken-escape");
		await symlink(path.join(outsideDir, "non-existent-target"), brokenSymlink);
		const resolvedBroken = resolveCanonicalPath(path.join(brokenSymlink, "file.txt"), projectCwd);
		expect(resolvedBroken).toBe(
			path.join(resolveCanonicalPath(outsideDir), "non-existent-target", "file.txt"),
		);
		expect(isSubpath(projectCwd, resolvedBroken)).toBe(false);
	});

	it("evaluates path access for <cwd>, .pi/workspaces, /tmp, symlinks, and allowed paths", async () => {
		expect(evaluatePathAccess({ targetPath: "src/index.ts", cwd: projectCwd }).allowed).toBe(true);
		expect(
			evaluatePathAccess({ targetPath: ".pi/workspaces/exp1/repo/file.ts", cwd: projectCwd }).allowed,
		).toBe(true);
		expect(evaluatePathAccess({ targetPath: "/tmp/ephemeral-artifact.json", cwd: projectCwd }).allowed).toBe(
			true,
		);

		expect(evaluatePathAccess({ targetPath: "/dev/null", cwd: projectCwd }).allowed).toBe(false);

		const deniedSibling = evaluatePathAccess({
			targetPath: path.join(outsideDir, "secret.txt"),
			cwd: projectCwd,
		});
		expect(deniedSibling.allowed).toBe(false);
		expect(deniedSibling.reason).toContain("outside the project working directory");

		const deniedHome = evaluatePathAccess({
			targetPath: "~/projects/leaked-clone",
			cwd: projectCwd,
		});
		expect(deniedHome.allowed).toBe(false);

		const symlinkPath = path.join(projectCwd, "link-out");
		await symlink(outsideDir, symlinkPath);
		expect(
			evaluatePathAccess({
				targetPath: path.join(symlinkPath, "escape.txt"),
				cwd: projectCwd,
			}).allowed,
		).toBe(false);

		// Allow project path persists to policy.json and grants access
		const canonicalOutside = await allowProjectPath(projectCwd, outsideDir);
		const policy = await readProjectPolicy(projectCwd);
		expect(policy.allowedPaths).toContain(canonicalOutside);
		expect(
			evaluatePathAccess({
				targetPath: path.join(outsideDir, "secret.txt"),
				cwd: projectCwd,
				projectAllowed: policy.allowedPaths,
			}).allowed,
		).toBe(true);

		// Deny project path revokes access
		await denyProjectPath(projectCwd, outsideDir);
		const updatedPolicy = await readProjectPolicy(projectCwd);
		expect(updatedPolicy.allowedPaths).not.toContain(canonicalOutside);
	});

	it("validates .git file resolution without ../.. fallback and preserves linked worktree common-dir access", async () => {
		// (a) --separate-git-dir repo: .git file has no commondir; allow only the validated gitdir, never ../..
		const sepWork = path.join(sandboxRoot, "sep-work");
		const sepGitDir = path.join(outsideDir, "nested", "sep-git");
		await mkdir(path.dirname(sepGitDir), { recursive: true });
		git(sandboxRoot, ["init", `--separate-git-dir=${sepGitDir}`, sepWork]);

		const canonicalSepGit = resolveCanonicalPath(sepGitDir);
		expect(resolveGitCommonDirs(sepWork)).toEqual([canonicalSepGit]);
		expect(
			evaluatePathAccess({ targetPath: path.join(sepGitDir, "refs", "heads", "main"), cwd: sepWork }).allowed,
		).toBe(true);
		expect(
			evaluatePathAccess({ targetPath: path.join(outsideDir, "secret.txt"), cwd: sepWork }).allowed,
		).toBe(false);
		expect(
			evaluatePathAccess({ targetPath: path.join(outsideDir, "nested", "sibling.txt"), cwd: sepWork }).allowed,
		).toBe(false);

		// (b) Forged .git file pointing to a non-git directory is rejected (neither target nor ../.. is allowed)
		const forgedWork = path.join(sandboxRoot, "forged-work");
		const nonGitTarget = path.join(outsideDir, "deep", "plain-dir");
		await mkdir(forgedWork, { recursive: true });
		await mkdir(nonGitTarget, { recursive: true });
		await writeFile(path.join(forgedWork, ".git"), `gitdir: ${nonGitTarget}\n`, "utf8");

		expect(resolveGitCommonDirs(forgedWork)).toEqual([]);
		expect(
			evaluatePathAccess({ targetPath: path.join(nonGitTarget, "file.txt"), cwd: forgedWork }).allowed,
		).toBe(false);
		expect(
			evaluatePathAccess({ targetPath: path.join(outsideDir, "secret.txt"), cwd: forgedWork }).allowed,
		).toBe(false);

		// Forged .git file pointing to a dir with HEAD + commondir pointing to a non-git ancestor is also rejected
		const fakeWtMeta = path.join(outsideDir, "fake-meta", "wt");
		await mkdir(fakeWtMeta, { recursive: true });
		await writeFile(path.join(fakeWtMeta, "HEAD"), "ref: refs/heads/main\n", "utf8");
		await writeFile(path.join(fakeWtMeta, "commondir"), "../..\n", "utf8");
		await writeFile(path.join(forgedWork, ".git"), `gitdir: ${fakeWtMeta}\n`, "utf8");

		expect(resolveGitCommonDirs(forgedWork)).toEqual([]);
		expect(
			evaluatePathAccess({ targetPath: path.join(fakeWtMeta, "index"), cwd: forgedWork }).allowed,
		).toBe(false);
		expect(
			evaluatePathAccess({ targetPath: path.join(outsideDir, "secret.txt"), cwd: forgedWork }).allowed,
		).toBe(false);

		// Symlinked .git pointing to a non-git external directory is also rejected
		const symlinkWork = path.join(sandboxRoot, "symlink-git-work");
		await mkdir(symlinkWork, { recursive: true });
		await symlink(nonGitTarget, path.join(symlinkWork, ".git"));
		expect(resolveGitCommonDirs(symlinkWork)).toEqual([]);
		expect(
			evaluatePathAccess({ targetPath: path.join(nonGitTarget, "file.txt"), cwd: symlinkWork }).allowed,
		).toBe(false);

		// (d) Normal linked worktree with valid gitdir + commondir continues to allow git metadata access
		const mainRepo = path.join(outsideDir, "main-repo");
		initGitRepo(mainRepo);
		commitFile(mainRepo, "README.md", "hello\n");
		const linkedWt = path.join(sandboxRoot, "linked-wt");
		git(mainRepo, ["worktree", "add", "-b", "wt-branch", linkedWt, "HEAD"]);
		const linkedSubdir = path.join(linkedWt, "nested", "sub");
		await mkdir(linkedSubdir, { recursive: true });

		const canonicalMainGit = resolveCanonicalPath(path.join(mainRepo, ".git"));
		const canonicalWtGit = resolveCanonicalPath(path.join(mainRepo, ".git", "worktrees", "linked-wt"));
		expect(resolveGitCommonDirs(linkedWt)).toEqual([canonicalWtGit, canonicalMainGit]);
		expect(resolveGitCommonDirs(linkedSubdir)).toEqual([canonicalWtGit, canonicalMainGit]);
		expect(
			evaluatePathAccess({ targetPath: path.join(canonicalWtGit, "index"), cwd: linkedWt }).allowed,
		).toBe(true);
		expect(
			evaluatePathAccess({ targetPath: path.join(canonicalMainGit, "refs", "heads", "wt-branch"), cwd: linkedWt }).allowed,
		).toBe(true);
		expect(
			evaluatePathAccess({ targetPath: path.join(canonicalMainGit, "objects", "pack"), cwd: linkedSubdir }).allowed,
		).toBe(true);
		// Working tree files in the main repo outside .git remain denied
		expect(
			evaluatePathAccess({ targetPath: path.join(mainRepo, "README.md"), cwd: linkedWt }).allowed,
		).toBe(false);
		expect(
			evaluatePathAccess({ targetPath: path.join(outsideDir, "secret.txt"), cwd: linkedWt }).allowed,
		).toBe(false);
	});
});

describe("registry.ts & gc.ts — workspace lifecycle, safety classification, and garbage collection", () => {
	it("tracks workspaces, classifies PINNED / ACTIVE / SAFE / REVIEW accurately, and runs GC", async () => {
		// 1. Expired tool-created workspace -> SAFE
		const { entry: emptyEntry } = await touchWorkspace(
			projectCwd,
			{ name: "empty-ws", source: "tool", ttlMs: 0, purpose: "empty scratch" },
			agentDir,
		);
		const emptyReport = await inspectWorkspaceSafety(emptyEntry);
		expect(emptyReport.status).toBe("SAFE");
		expect(emptyReport.reasons).toEqual(["retention TTL expired"]);

		// 2. Pinned workspace -> PINNED
		const { entry: pinnedEntry } = await touchWorkspace(
			projectCwd,
			{ name: "pinned-ws", pinned: true },
			agentDir,
		);
		await writeFile(path.join(pinnedEntry.path, "important.txt"), "keep me", "utf8");
		const pinnedReport = await inspectWorkspaceSafety(pinnedEntry);
		expect(pinnedReport.status).toBe("PINNED");
		expect(pinnedReport.reasons).toEqual(["pinned"]);

		// 3. Active workspace by sessionId, PID, and TTL -> ACTIVE
		const { entry: activeSessionEntry } = await touchWorkspace(
			projectCwd,
			{ name: "active-session-ws", source: "tool", sessionId: "sess-live" },
			agentDir,
		);
		expect(
			(await inspectWorkspaceSafety(activeSessionEntry, { activeSessionIds: new Set(["sess-live"]) })).status,
		).toBe("ACTIVE");

		// Another live process (the test runner's parent) owns it.
		const { entry: activePidEntry } = await touchWorkspace(
			projectCwd,
			{ name: "active-pid-ws", pid: process.ppid },
			agentDir,
		);
		const pidReport = await inspectWorkspaceSafety(activePidEntry);
		expect(pidReport.status).toBe("ACTIVE");
		expect(pidReport.reasons[0]).toContain(`owning process (pid ${process.ppid}) is still running`);

		const { entry: ttlEntry } = await touchWorkspace(
			projectCwd,
			{ name: "ttl-ws", ttlMs: 3600_000, now: new Date(1000) },
			agentDir,
		);
		const ttlReport = await inspectWorkspaceSafety(ttlEntry, { now: 2000 });
		expect(ttlReport.status).toBe("ACTIVE");
		expect(ttlReport.reasons).toEqual(["within retention TTL"]);

		// Omitting the caller's session cannot release a live foreign process's workspace.
		await expect(releaseWorkspace(projectCwd, "active-pid-ws", undefined, agentDir)).rejects.toThrow(
			`another running process (pid ${process.ppid})`,
		);
		expect((await readRegistry(projectCwd)).find((entry) => entry.name === activePidEntry.name)).toEqual(activePidEntry);

		const owner = { sessionId: "sess-live", activeSessionIds: new Set(["sess-live"]) };
		const released = await releaseWorkspace(projectCwd, "active-session-ws", undefined, agentDir, owner);
		expect(released?.releasedAt).toBeDefined();
		expect((await inspectWorkspaceSafety(released!, owner)).status).toBe("SAFE");

		// 4. Unmarked files need explicit review regardless of their contents.
		const { entry: nonGitEntry } = await touchWorkspace(projectCwd, { name: "non-git-ws" }, agentDir);
		await writeFile(path.join(nonGitEntry.path, "notes.md"), "# draft\n", "utf8");
		const nonGitReport = await inspectWorkspaceSafety(nonGitEntry);
		expect(nonGitReport.status).toBe("REVIEW");
		expect(nonGitReport.reasons).toEqual(["not marked for automatic deletion"]);

		// 5. An unmarked repository gets the same review reason.
		const { entry: localGitEntry } = await touchWorkspace(projectCwd, { name: "local-git-ws" }, agentDir);
		initGitRepo(localGitEntry.path);
		commitFile(localGitEntry.path, "README.md", "local only\n");
		const localGitReport = await inspectWorkspaceSafety(localGitEntry);
		expect(localGitReport.status).toBe("REVIEW");
		expect(localGitReport.reasons).toEqual(nonGitReport.reasons);

		// 6. Inactive clone workspaces depend on their marker, regardless of Git state.
		const bareRemote = path.join(sandboxRoot, "remote-origin.git");
		git(sandboxRoot, ["init", "--bare", bareRemote]);
		const seedRepo = path.join(sandboxRoot, "seed-repo");
		initGitRepo(seedRepo);
		commitFile(seedRepo, "README.md", "seeded remote\n");
		git(seedRepo, ["remote", "add", "origin", bareRemote]);
		git(seedRepo, ["push", "-u", "origin", "HEAD"]);

		const { entry: cloneEntry } = await touchWorkspace(projectCwd, { name: "clean-clone-ws", source: "tool", ttlMs: 0 }, agentDir);
		git(projectCwd, ["clone", bareRemote, path.join(cloneEntry.path, "repo")]);

		const cleanCloneReport = await inspectWorkspaceSafety(cloneEntry);
		expect(cleanCloneReport.status).toBe("SAFE");
		expect(cleanCloneReport.reasons).toEqual(emptyReport.reasons);

		// An unmarked clone can be removed through manual review.
		const { entry: dirtyCloneEntry } = await touchWorkspace(projectCwd, { name: "dirty-clone-ws" }, agentDir);
		git(projectCwd, ["clone", bareRemote, dirtyCloneEntry.path]);
		await writeFile(path.join(dirtyCloneEntry.path, "untracked.txt"), "dirty\n", "utf8");
		const dirtyCloneReport = await inspectWorkspaceSafety(dirtyCloneEntry);
		expect(dirtyCloneReport.status).toBe("REVIEW");
		expect(dirtyCloneReport.reasons).toEqual(nonGitReport.reasons);

		// A marked clone with an unpushed commit can still be removed automatically.
		const { entry: unpushedEntry } = await touchWorkspace(projectCwd, { name: "unpushed-clone-ws", source: "tool", ttlMs: 0 }, agentDir);
		git(projectCwd, ["clone", bareRemote, unpushedEntry.path]);
		git(unpushedEntry.path, ["config", "user.email", "test@example.com"]);
		git(unpushedEntry.path, ["config", "user.name", "Test User"]);
		commitFile(unpushedEntry.path, "new-feature.ts", "export const x = 1;\n");
		const unpushedReport = await inspectWorkspaceSafety(unpushedEntry);
		expect(unpushedReport.status).toBe("SAFE");
		expect(unpushedReport.reasons).toEqual(emptyReport.reasons);

		// The unmarked clone with a stash remains eligible for review.
		const { entry: stashEntry } = await touchWorkspace(projectCwd, { name: "stash-clone-ws" }, agentDir);
		git(projectCwd, ["clone", bareRemote, stashEntry.path]);
		git(stashEntry.path, ["config", "user.email", "test@example.com"]);
		git(stashEntry.path, ["config", "user.name", "Test User"]);
		await writeFile(path.join(stashEntry.path, "README.md"), "modified for stash\n", "utf8");
		git(stashEntry.path, ["stash", "push", "-m", "wip"]);
		const stashReport = await inspectWorkspaceSafety(stashEntry);
		expect(stashReport.status).toBe("REVIEW");
		expect(stashReport.reasons).toEqual(nonGitReport.reasons);

		// 7. Only the marked linked worktree can be automatically removed.
		initGitRepo(projectCwd);
		commitFile(projectCwd, "main.ts", "console.log('main');\n");

		const { entry: { path: cleanWtPath } } = await touchWorkspace(projectCwd, { name: "clean-wt", source: "tool", ttlMs: 0 }, agentDir);
		git(projectCwd, ["worktree", "add", "-b", "clean-wt-branch", cleanWtPath, "HEAD"]);
		const syncedAfterWt = await syncWorkspaces(projectCwd, undefined, agentDir);
		const cleanWtEntry = syncedAfterWt.find((e) => e.name === "clean-wt")!;
		expect(cleanWtEntry).toBeDefined();
		const cleanWtReport = await inspectWorkspaceSafety(cleanWtEntry);
		expect(cleanWtReport.plan?.worktrees).toMatchObject([{ root: cleanWtPath, common: resolveCanonicalPath(path.join(projectCwd, ".git")) }]);
		expect(cleanWtReport.status).toBe("SAFE");

		const unmergedWtPath = path.join(workspacesDir(projectCwd), "unmerged-wt");
		git(projectCwd, ["worktree", "add", "-b", "unmerged-wt-branch", unmergedWtPath, "HEAD"]);
		git(unmergedWtPath, ["config", "user.email", "test@example.com"]);
		git(unmergedWtPath, ["config", "user.name", "Test User"]);
		commitFile(unmergedWtPath, "wt-only.ts", "export const wt = true;\n");
		const unmergedWtEntry = (await syncWorkspaces(projectCwd, undefined, agentDir)).find(
			(e) => e.name === "unmerged-wt",
		)!;
		const unmergedWtReport = await inspectWorkspaceSafety(unmergedWtEntry);
		expect(unmergedWtReport.status).toBe("REVIEW");
		expect(unmergedWtReport.reasons).toEqual(nonGitReport.reasons);

		// 8. Run GC dry-run first -> nothing deleted on disk
		const dryGc = await runWorkspaceGc({
			cwd: projectCwd,
			agentDir,
			dryRun: true,
			activeSessionIds: new Set(["sess-live"]),
			now: 2000,
		});
		expect(dryGc.dryRun).toBe(true);
		expect(dryGc.removed.map((r) => r.entry.name).sort()).toEqual(
			["active-session-ws", "clean-clone-ws", "clean-wt", "empty-ws", "unpushed-clone-ws"].sort(),
		);
		expect(fs.existsSync(emptyEntry.path)).toBe(true);
		expect(fs.existsSync(cleanWtPath)).toBe(true);

		// 9. Run real GC with confirmReview callback that pins "non-git-ws", removes "dirty-clone-ws", and skips others
		const realGc = await runWorkspaceGc({
			cwd: projectCwd,
			agentDir,
			activeSessionIds: new Set(["sess-live"]),
			now: 2000,
			confirmReview: async (report) => {
				if (report.entry.name === "non-git-ws") return "pin";
				if (report.entry.name === "dirty-clone-ws") return "remove";
				return "skip";
			},
		});

		expect(realGc.removed.map((r) => r.entry.name).sort()).toEqual(
			["active-session-ws", "clean-clone-ws", "clean-wt", "dirty-clone-ws", "empty-ws", "unpushed-clone-ws"].sort(),
		);
		expect(fs.existsSync(activePidEntry.path)).toBe(true);
		expect(realGc.pinned.map((r) => r.entry.name)).toEqual(["non-git-ws"]);
		expect(fs.existsSync(emptyEntry.path)).toBe(false);
		expect(fs.existsSync(cleanWtPath)).toBe(false);
		expect(fs.existsSync(dirtyCloneEntry.path)).toBe(false);
		expect(fs.existsSync(nonGitEntry.path)).toBe(true);
		// Verify git worktree metadata was cleanly removed from main repo
		expect(git(projectCwd, ["worktree", "list"])).not.toContain("clean-wt");
	});

	it("prunes missing project closures from <agentDir>/workspaces-index.json", async () => {
		const ephemeralProject = path.join(sandboxRoot, "ephemeral-project");
		await touchWorkspace(ephemeralProject, { name: "temp-ws" }, agentDir);
		await touchWorkspace(projectCwd, { name: "keep-ws" }, agentDir);

		const beforeIndex = await readProjectsIndex(agentDir);
		expect(beforeIndex).toContain(resolveCanonicalPath(ephemeralProject));
		expect(beforeIndex).toContain(resolveCanonicalPath(projectCwd));

		await rm(ephemeralProject, { recursive: true, force: true });
		const pruned = await pruneProjectsIndex(agentDir);
		expect(pruned.removed).toEqual([resolveCanonicalPath(ephemeralProject)]);
		expect(pruned.kept).toEqual([resolveCanonicalPath(projectCwd)]);

		// Also verify markSessionWorkspacesClosed and setWorkspacePin
		await touchWorkspace(projectCwd, { name: "sess-ws", sessionId: "s-close" }, agentDir);
		await markSessionWorkspacesClosed(projectCwd, "s-close", new Date(5000), agentDir);
		const reg = await readRegistry(projectCwd);
		expect(reg.find((e) => e.name === "sess-ws")?.closedAt).toBe(new Date(5000).toISOString());

		const pinned = await setWorkspacePin(projectCwd, "keep-ws", true, agentDir);
		expect(pinned?.pinned).toBe(true);
		await registerProjectInIndex(projectCwd, agentDir);

		// Rejects invalid workspace names
		await expect(touchWorkspace(projectCwd, { name: "../escape" }, agentDir)).rejects.toThrow(
			/Invalid workspace name/,
		);
		await expect(touchWorkspace(projectCwd, { name: "nested/name" }, agentDir)).rejects.toThrow(
			/Invalid workspace name/,
		);
		await expect(touchWorkspace(projectCwd, { name: ".hidden" }, agentDir)).rejects.toThrow(
			/Invalid workspace name/,
		);

		// Mixed data and nested Git roots require manual review in an unmarked workspace.
		const { entry: mixedWs } = await touchWorkspace(projectCwd, { name: "mixed-ws" }, agentDir);
		const bareOrigin = path.join(sandboxRoot, "mixed-origin.git");
		git(sandboxRoot, ["init", "--bare", bareOrigin]);
		const seed = path.join(sandboxRoot, "mixed-seed");
		initGitRepo(seed);
		commitFile(seed, "index.ts", "export default 1;\n");
		git(seed, ["remote", "add", "origin", bareOrigin]);
		git(seed, ["push", "-u", "origin", "HEAD"]);
		git(projectCwd, ["clone", bareOrigin, path.join(mixedWs.path, "repo")]);
		await writeFile(path.join(mixedWs.path, "stray.txt"), "outside git repo\n", "utf8");
		const mixedReport = await inspectWorkspaceSafety(mixedWs);
		expect(mixedReport.status).toBe("REVIEW");
		expect(mixedReport.reasons).toEqual(["not marked for automatic deletion"]);
	});

	it("removes only marked clones, including ignored or untracked data, while keeping clean unmarked clones", async () => {
		const bareRemote = path.join(sandboxRoot, "ignored-origin.git");
		git(sandboxRoot, ["init", "--bare", bareRemote]);
		const seedRepo = path.join(sandboxRoot, "ignored-seed");
		initGitRepo(seedRepo);
		commitFile(seedRepo, ".gitignore", ".env\noutputs/\n");
		commitFile(seedRepo, "README.md", "tracked\n");
		git(seedRepo, ["remote", "add", "origin", bareRemote]);
		git(seedRepo, ["push", "-u", "origin", "HEAD"]);

		// 1. Unmarked clone with a gitignored file.
		const { entry: ignoredFileWs } = await touchWorkspace(projectCwd, { name: "ignored-file-ws" }, agentDir);
		git(projectCwd, ["clone", bareRemote, ignoredFileWs.path]);
		await writeFile(path.join(ignoredFileWs.path, ".env"), "API_KEY=secret\n", "utf8");
		const ignoredFileReport = await inspectWorkspaceSafety(ignoredFileWs);
		expect(ignoredFileReport.status).toBe("REVIEW");
		expect(ignoredFileReport.reasons).toEqual(["not marked for automatic deletion"]);

		// 2. Unmarked clone with a gitignored directory containing local output.
		const { entry: ignoredDirWs } = await touchWorkspace(projectCwd, { name: "ignored-dir-ws" }, agentDir);
		git(projectCwd, ["clone", bareRemote, ignoredDirWs.path]);
		await mkdir(path.join(ignoredDirWs.path, "outputs"), { recursive: true });
		await writeFile(path.join(ignoredDirWs.path, "outputs", "result.json"), '{"ok":true}\n', "utf8");
		const ignoredDirReport = await inspectWorkspaceSafety(ignoredDirWs);
		expect(ignoredDirReport.status).toBe("REVIEW");
		expect(ignoredDirReport.reasons).toEqual(ignoredFileReport.reasons);

		// 3. Disposable clone with both an untracked file and a gitignored file.
		const { entry: bothWs } = await touchWorkspace(projectCwd, { name: "both-dirty-and-ignored-ws", source: "tool", ttlMs: 0 }, agentDir);
		git(projectCwd, ["clone", bareRemote, bothWs.path]);
		await writeFile(path.join(bothWs.path, ".env"), "API_KEY=secret\n", "utf8");
		await writeFile(path.join(bothWs.path, "scratch.txt"), "untracked\n", "utf8");
		const bothReport = await inspectWorkspaceSafety(bothWs);
		expect(bothReport.status).toBe("SAFE");
		expect(bothReport.reasons).toEqual(["retention TTL expired"]);

		// 4. Unmarked clone with no local changes.
		const { entry: cleanWs } = await touchWorkspace(projectCwd, { name: "truly-clean-ws" }, agentDir);
		git(projectCwd, ["clone", bareRemote, cleanWs.path]);
		const cleanReport = await inspectWorkspaceSafety(cleanWs);
		expect(cleanReport.status).toBe("REVIEW");
		expect(cleanReport.reasons).toEqual(ignoredFileReport.reasons);

		// Non-interactive GC (--yes) leaves all three unmarked clones alone.
		const gcResult = await runWorkspaceGc({
			cwd: projectCwd,
			agentDir,
		});
		expect(gcResult.removed.map((r) => r.entry.name)).toEqual(["both-dirty-and-ignored-ws"]);
		expect(gcResult.kept.map((r) => r.entry.name).sort()).toEqual([
			"ignored-dir-ws",
			"ignored-file-ws",
			"truly-clean-ws",
		]);
		expect(fs.existsSync(bothWs.path)).toBe(false);
		expect(fs.existsSync(cleanWs.path)).toBe(true);
		expect(fs.existsSync(path.join(ignoredFileWs.path, ".env"))).toBe(true);
		expect(fs.existsSync(path.join(ignoredDirWs.path, "outputs", "result.json"))).toBe(true);
	});

	it("permanently removes disposable clone data without recovery and keeps adopted directories through GC", async () => {
		const seedRepo = path.join(sandboxRoot, "deletion-contract-seed");
		initGitRepo(seedRepo);
		commitFile(seedRepo, ".gitignore", ".env\n");
		commitFile(seedRepo, "README.md", "seed\n");

		const { entry: disposable } = await touchWorkspace(
			projectCwd,
			{ name: "disposable-clone", source: "tool", ttlMs: 0 },
			agentDir,
		);
		expect(disposable).toMatchObject({ disposable: true, managedId: expect.any(String) });
		git(projectCwd, ["clone", seedRepo, disposable.path]);
		git(disposable.path, ["config", "user.email", "test@example.com"]);
		git(disposable.path, ["config", "user.name", "Test User"]);
		commitFile(disposable.path, "unpushed.ts", "export const local = true;\n");
		await writeFile(path.join(disposable.path, "README.md"), "uncommitted\n", "utf8");
		await writeFile(path.join(disposable.path, "scratch.txt"), "untracked\n", "utf8");
		await writeFile(path.join(disposable.path, ".env"), "LOCAL=fixture\n", "utf8");

		const adopted = [];
		for (const [name, source] of [["adopted-tool", "tool"], ["adopted-guard", "guard"]] as const) {
			const dir = path.join(workspacesDir(projectCwd), name);
			await mkdir(dir, { recursive: true });
			await writeFile(path.join(dir, "result.txt"), `${name}\n`, "utf8");
			const result = await touchWorkspace(projectCwd, { name, source, ttlMs: 0 }, agentDir);
			expect(result.entry.disposable).toBeUndefined();
			adopted.push(result.entry);
		}

		const result = await runWorkspaceGc({ cwd: projectCwd, agentDir });
		expect(result.removed.map((report) => report.entry.name)).toEqual(["disposable-clone"]);
		expect(result.kept.map((report) => report.entry.name).sort()).toEqual(["adopted-guard", "adopted-tool"]);
		expect(fs.existsSync(disposable.path)).toBe(false);
		expect(fs.existsSync(path.join(workspacesDir(projectCwd), ".recovery"))).toBe(false);
		for (const entry of adopted) {
			expect(fs.existsSync(path.join(entry.path, "result.txt"))).toBe(true);
		}
	});
});

describe("index.ts — Pi session integration, tool_call enforcement, child propagation, tool & /workspace command", () => {
	function startPiSession(options?: {
		cwd?: string;
		mode?: "tui" | "rpc" | "print" | "json";
		bindAsChild?: boolean;
		sessionManager?: SessionManager;
		selectHandler?: (title: string, opts: string[]) => Promise<string | undefined>;
		workspaceFactory?: ExtensionFactory;
	}) {
		return startWorkspaceSession({
			sandbox: false,
			cwd: options?.cwd ?? projectCwd,
			agentDir,
			sessionDir,
			mode: options?.mode,
			bindAsChild: options?.bindAsChild,
			sessionManager: options?.sessionManager,
			selectHandler: options?.selectHandler,
			workspaceFactory: options?.workspaceFactory,
		});
	}

	it("AC-1 initializes .pi/workspaces/.gitignore, injects the workspace system prompt section, and manages child-session hooks across sessions", async () => {
		const h1 = await startPiSession({ mode: "rpc" });
		const h2 = await startPiSession({ mode: "tui" });
		try {
			// .pi/workspaces/.gitignore exists with * and <cwd>/.gitignore is untouched
			const gitignore = await readFile(path.join(workspacesDir(projectCwd), ".gitignore"), "utf8");
			expect(gitignore).toBe("*\n");
			expect(fs.existsSync(path.join(projectCwd, ".gitignore"))).toBe(false);

			// Child session hook is registered (and deduplicated) while sessions are open
			const hooks = [
				...((globalThis as Record<symbol, Set<ChildSessionHook> | undefined>)[CHILD_SESSION_HOOKS] ?? []),
			].filter((hook) => hook.name === "workspace");
			expect(hooks).toHaveLength(1);
			expect(typeof hooks[0]!.extensionFactory).toBe("function");

			await h1.session.prompt("hello rpc");
			await h2.session.prompt("hello tui");
			for (const sys of [h1.capturedSystems[0], h2.capturedSystems[0]]) {
				expect(sys).toContain("<workspace>");
				expect(sys).toContain(`${projectCwd}/.pi/workspaces/<name>`);
				expect(sys).toContain("/tmp");
			}
			expect(h1.errors).toEqual([]);
			expect(h2.errors).toEqual([]);

			// Touch a workspace owned by h1, then shut down h1 while h2 remains active
			await touchWorkspace(
				projectCwd,
				{ name: "s1-ws", sessionId: h1.session.sessionId },
				agentDir,
			);
			await h1.dispose();

			// Hook stays registered because h2 is still open, and s1-ws is marked closed
			const hooksAfterFirstClose = [
				...((globalThis as Record<symbol, Set<ChildSessionHook> | undefined>)[CHILD_SESSION_HOOKS] ?? []),
			];
			expect(hooksAfterFirstClose.some((hook) => hook.name === "workspace")).toBe(true);
			const regAfterFirstClose = await readRegistry(projectCwd);
			expect(regAfterFirstClose.find((e) => e.name === "s1-ws")?.closedAt).toBeDefined();
		} finally {
			await h1.dispose().catch(() => {});
			await h2.dispose().catch(() => {});
		}

		// Hook is removed when the last session shuts down
		const remainingHooks = [
			...((globalThis as Record<symbol, Set<ChildSessionHook> | undefined>)[CHILD_SESSION_HOOKS] ?? []),
		];
		expect(remainingHooks.some((hook) => hook.name === "workspace")).toBe(false);
	});

	it("AC-1 & AC-2 allows write, edit, and bash inside <cwd>, <cwd>/.pi/workspaces/<name>, and /tmp without prompting or touching <cwd>/.gitignore", async () => {
		const tmpScratchDir = await mkdtemp(path.join(resolveCanonicalPath("/tmp"), "pi-ws-allowed-tmp-"));
		const h = await startPiSession();
		try {
			// Remove .pi/workspaces/.gitignore before tool calls to verify touching .pi/workspaces/<name> recreates it
			await rm(path.join(workspacesDir(projectCwd), ".gitignore"), { force: true });

			const cwdFile = path.join(projectCwd, "src", "feature.ts");
			const wsFile = path.join(workspacesDir(projectCwd), "side-exp", "notes.txt");
			const wsBashDir = path.join(workspacesDir(projectCwd), "bash-exp");
			const tmpFile = path.join(tmpScratchDir, "ephemeral.txt");

			h.faux.setResponses([
				fauxAssistantMessage([
					fauxToolCall("write", { path: cwdFile, content: "export const v = 1;\n" }),
					fauxToolCall("write", { path: wsFile, content: "workspace draft v1\n" }),
					fauxToolCall("write", { path: tmpFile, content: "tmp draft v1\n" }),
				]),
				fauxAssistantMessage([
					fauxToolCall("edit", {
						path: cwdFile,
						edits: [{ oldText: "v = 1", newText: "v = 2" }],
					}),
					fauxToolCall("edit", {
						path: wsFile,
						edits: [{ oldText: "draft v1", newText: "draft v2" }],
					}),
					fauxToolCall("edit", {
						path: tmpFile,
						edits: [{ oldText: "tmp draft v1", newText: "tmp draft v2" }],
					}),
				]),
				fauxAssistantMessage([
					fauxToolCall("bash", {
						command: `mkdir -p "${wsBashDir}" && echo "bash-ws" > "${wsBashDir}/out.txt" && echo "// bash" >> "${cwdFile}" && echo "tmp-bash" >> "${tmpFile}"`,
					}),
				]),
				fauxAssistantMessage("all internal and tmp tool calls succeeded"),
			]);

			await h.session.prompt("run write, edit, and bash in cwd, .pi/workspaces, and /tmp");

			expect(h.ui.prompts).toEqual([]);
			expect(await readFile(cwdFile, "utf8")).toBe("export const v = 2;\n// bash\n");
			expect(await readFile(wsFile, "utf8")).toBe("workspace draft v2\n");
			expect(await readFile(path.join(wsBashDir, "out.txt"), "utf8")).toBe("bash-ws\n");
			expect(await readFile(tmpFile, "utf8")).toBe("tmp draft v2\ntmp-bash\n");

			// .pi/workspaces/.gitignore was recreated with * and <cwd>/.gitignore was never created
			expect(await readFile(path.join(workspacesDir(projectCwd), ".gitignore"), "utf8")).toBe("*\n");
			expect(fs.existsSync(path.join(projectCwd, ".gitignore"))).toBe(false);

			// Also verify an existing <cwd>/.gitignore is never modified when touching a workspace
			await writeFile(path.join(projectCwd, ".gitignore"), "dist/\n", "utf8");
			await rm(path.join(workspacesDir(projectCwd), ".gitignore"), { force: true });
			h.faux.setResponses([
				fauxAssistantMessage([
					fauxToolCall("write", {
						path: path.join(workspacesDir(projectCwd), "side-exp-2", "file.txt"),
						content: "ok\n",
					}),
				]),
				fauxAssistantMessage("done"),
			]);
			await h.session.prompt("touch second workspace");
			expect(await readFile(path.join(workspacesDir(projectCwd), ".gitignore"), "utf8")).toBe("*\n");
			expect(await readFile(path.join(projectCwd, ".gitignore"), "utf8")).toBe("dist/\n");

			const reg = await readRegistry(projectCwd);
			// Only the file tools register the workspace they write to.
			expect(reg.map((e) => e.name).sort()).toEqual(["side-exp", "side-exp-2"]);
			expect(h.errors).toEqual([]);
		} finally {
			await h.dispose();
			await rm(tmpScratchDir, { recursive: true, force: true });
		}
	});

	it("AC-2 enforces interactive approval choices (Deny, Allow once, Allow for this session, Allow for this project) and child/non-UI blocking across write, edit, and symlinks", async () => {
		const choicesQueue: string[] = [];
		const parent = await startPiSession({
			selectHandler: async () => choicesQueue.shift() ?? "Deny",
		});
		// `~` in the home target below expands, so the home directory is pinned inside the sandbox.
		const prevHome = process.env.HOME;
		process.env.HOME = path.join(sandboxRoot, "home");

		try {
			const symlinkToOutside = path.join(projectCwd, "escape-symlink");
			await symlink(outsideDir, symlinkToOutside);

			const preExistingExternal = path.join(outsideDir, "existing.txt");
			await writeFile(preExistingExternal, "original line\n", "utf8");

			const homeTarget = `~/projects/pi-workspace-unapproved-${Date.now()}`;
			const resolvedHomeTarget = resolveCanonicalPath(homeTarget, projectCwd);

			// 1. Deny across write (sibling dir), edit (sibling dir), write (~/projects/...), and symlink inside cwd pointing outside
			choicesQueue.push("Deny", "Deny", "Deny", "Deny");
			const deniedWriteFile = path.join(outsideDir, "denied-write.txt");
			const deniedSymlinkFile = path.join(symlinkToOutside, "denied-symlink.txt");

			parent.faux.setResponses([
				fauxAssistantMessage([
					fauxToolCall("write", { path: deniedWriteFile, content: "nope" }),
					fauxToolCall("edit", {
						path: preExistingExternal,
						edits: [{ oldText: "original line", newText: "mutated line" }],
					}),
					fauxToolCall("write", { path: homeTarget, content: "nope" }),
					fauxToolCall("write", { path: deniedSymlinkFile, content: "symlink escape" }),
				]),
				fauxAssistantMessage("all four denied"),
			]);
			await parent.session.prompt("try unapproved external writes");

			expect(parent.ui.prompts).toHaveLength(4);
			for (const prompt of parent.ui.prompts) {
				expect(prompt.options).toEqual([
					"Allow once",
					"Allow for this session",
					"Allow for this project",
					"Deny",
				]);
			}
			expect(fs.existsSync(deniedWriteFile)).toBe(false);
			expect(await readFile(preExistingExternal, "utf8")).toBe("original line\n");
			expect(fs.existsSync(resolvedHomeTarget)).toBe(false);
			expect(fs.existsSync(path.join(outsideDir, "denied-symlink.txt"))).toBe(false);

			const errorTexts = parent.toolResults().filter((r) => r.isError).map((r) => r.text);
			expect(errorTexts.length).toBeGreaterThanOrEqual(4);
			for (const text of errorTexts) {
				expect(text).toContain("Blocked write outside project working directory");
				expect(text).toContain(`${workspacesDir(projectCwd)}/<name>`);
				expect(text).toContain("/tmp");
			}

			// 2. Allow once permits that single tool call, then prompts again on the next call to the same directory
			const onceDir = path.join(sandboxRoot, "once-outside");
			await mkdir(onceDir, { recursive: true });
			const onceFile = path.join(onceDir, "once.txt");
			choicesQueue.push("Allow once", "Deny");

			parent.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("write", { path: onceFile, content: "allowed once\n" })]),
				fauxAssistantMessage([
					fauxToolCall("edit", {
						path: onceFile,
						edits: [{ oldText: "allowed once", newText: "second edit denied" }],
					}),
				]),
				fauxAssistantMessage("allow once verified"),
			]);
			const promptsBeforeOnce = parent.ui.prompts.length;
			await parent.session.prompt("test allow once");
			expect(parent.ui.prompts.length).toBe(promptsBeforeOnce + 2);
			expect(await readFile(onceFile, "utf8")).toBe("allowed once\n");

			// 3. Allow for this session permits the approved path for the session AND child sessions without writing policy.json; sibling files prompt again
			choicesQueue.push("Allow for this session");
			const sessionFile = path.join(outsideDir, "session-allowed.txt");
			const sessionSiblingFile = path.join(outsideDir, "session-sibling.txt");
			const sessionSymlinkFile = path.join(symlinkToOutside, "session-via-link.txt");
			const promptsBeforeSessionAllow = parent.ui.prompts.length;

			parent.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("write", { path: sessionFile, content: "v1\n" })]),
				fauxAssistantMessage([
					fauxToolCall("edit", {
						path: sessionFile,
						edits: [{ oldText: "v1", newText: "v2" }],
					}),
					fauxToolCall("write", { path: sessionSiblingFile, content: "sibling\n" }),
					fauxToolCall("write", { path: sessionSymlinkFile, content: "via symlink\n" }),
				]),
				fauxAssistantMessage("session allow verified"),
			]);
			await parent.session.prompt("write and edit with session allow");
			// Prompted for the first write and not for the edit of the same path; the direct and symlink writes to sibling files in outsideDir each prompted again and were denied
			expect(parent.ui.prompts.length).toBe(promptsBeforeSessionAllow + 3);
			expect(await readFile(sessionFile, "utf8")).toBe("v2\n");
			expect(fs.existsSync(sessionSiblingFile)).toBe(false);
			expect(fs.existsSync(path.join(outsideDir, "session-via-link.txt"))).toBe(false);
			expect((await readProjectPolicy(projectCwd)).allowedPaths).toEqual([]);

			// 4. Child session via bindAsChild AND child session via pi-extensions.session-link entry (even with UI bound)
			// inherit the session allowlist entry for sessionFile and immediately block unapproved external write/edit without prompting
			const hooks = [
				...((globalThis as Record<symbol, Set<ChildSessionHook> | undefined>)[CHILD_SESSION_HOOKS] ?? []),
			];
			const unapprovedChildDir = path.join(sandboxRoot, "unapproved-other");
			await mkdir(unapprovedChildDir, { recursive: true });
			const unapprovedExisting = path.join(unapprovedChildDir, "existing.txt");
			await writeFile(unapprovedExisting, "keep\n", "utf8");

			// 4a. Child session with bindAsChild: true
			const childManager1 = SessionManager.create(projectCwd, sessionDir, {
				parentSession: parent.session.sessionFile,
			});
			childManager1.appendCustomEntry(SESSION_LINK_TYPE, {
				kind: "subagent",
				parentSessionId: parent.session.sessionId,
				parentSessionFile: parent.session.sessionFile,
			});
			const child1 = await startPiSession({
				sessionManager: childManager1,
				bindAsChild: true,
				workspaceFactory: hooks.find((hook) => hook.name === "workspace")!.extensionFactory,
			});
			try {
				const childInheritedFile = sessionFile;
				const childBlockedWrite = path.join(unapprovedChildDir, "blocked-write.txt");

				child1.faux.setResponses([
					fauxAssistantMessage([
						fauxToolCall("write", { path: childInheritedFile, content: "child ok\n" }),
						fauxToolCall("write", { path: childBlockedWrite, content: "child blocked" }),
						fauxToolCall("edit", {
							path: unapprovedExisting,
							edits: [{ oldText: "keep", newText: "mutated" }],
						}),
					]),
					fauxAssistantMessage("done child 1"),
				]);
				await child1.session.prompt("child 1 test");
				expect(child1.ui.prompts).toEqual([]);
				expect(await readFile(childInheritedFile, "utf8")).toBe("child ok\n");
				expect(fs.existsSync(childBlockedWrite)).toBe(false);
				expect(await readFile(unapprovedExisting, "utf8")).toBe("keep\n");
				const child1Errors = child1.toolResults().filter((r) => r.isError);
				expect(child1Errors).toHaveLength(2);
				for (const err of child1Errors) {
					expect(err.text).toContain(workspacesDir(projectCwd));
				}
			} finally {
				await child1.dispose();
			}

			// 4b. Child session identified by pi-extensions.session-link entry (even when bound with rpc UI context)
			const childManager2 = SessionManager.create(projectCwd, sessionDir, {
				parentSession: parent.session.sessionFile,
			});
			childManager2.appendCustomEntry(SESSION_LINK_TYPE, {
				kind: "subagent",
				parentSessionId: parent.session.sessionId,
				parentSessionFile: parent.session.sessionFile,
			});
			const child2 = await startPiSession({
				sessionManager: childManager2,
				mode: "rpc",
				selectHandler: async () => "Allow once",
				workspaceFactory: hooks.find((hook) => hook.name === "workspace")!.extensionFactory,
			});
			try {
				const linkBlockedFile = path.join(unapprovedChildDir, "link-blocked.txt");
				child2.faux.setResponses([
					fauxAssistantMessage([fauxToolCall("write", { path: linkBlockedFile, content: "should block" })]),
					fauxAssistantMessage("done child 2"),
				]);
				await child2.session.prompt("child 2 session-link test");
				expect(child2.ui.prompts).toEqual([]);
				expect(fs.existsSync(linkBlockedFile)).toBe(false);
				expect(child2.toolResults().find((r) => r.isError)?.text).toContain(workspacesDir(projectCwd));
			} finally {
				await child2.dispose();
			}

			// 5. Allow for this project persists the approved path to policy.json and allows it in a brand-new session without prompting; a sibling file prompts again
			const projectAllowedDir = path.join(sandboxRoot, "project-allowed-ext");
			await mkdir(projectAllowedDir, { recursive: true });
			const projectAllowedFile = path.join(projectAllowedDir, "shared.txt");
			choicesQueue.push("Allow for this project");
			const promptsBeforeProjectAllow = parent.ui.prompts.length;

			parent.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("write", { path: projectAllowedFile, content: "project v1\n" })]),
				fauxAssistantMessage("project allow saved"),
			]);
			await parent.session.prompt("allow for this project");
			expect(parent.ui.prompts.length).toBe(promptsBeforeProjectAllow + 1);
			expect((await readProjectPolicy(projectCwd)).allowedPaths).toEqual([
				resolveCanonicalPath(projectAllowedFile),
			]);

			const laterSession = await startPiSession();
			try {
				const laterSiblingFile = path.join(projectAllowedDir, "later-sibling.txt");
				laterSession.faux.setResponses([
					fauxAssistantMessage([
						fauxToolCall("edit", {
							path: projectAllowedFile,
							edits: [{ oldText: "project v1", newText: "project v2" }],
						}),
						fauxToolCall("write", { path: laterSiblingFile, content: "later\n" }),
					]),
					fauxAssistantMessage("later session done"),
				]);
				await laterSession.session.prompt("write to project-allowed dir in new session");
				expect(laterSession.ui.prompts.map((prompt) => prompt.title)).toEqual([
					`Allow write outside workspace (${resolveCanonicalPath(laterSiblingFile)})?`,
				]);
				expect(await readFile(projectAllowedFile, "utf8")).toBe("project v2\n");
				expect(fs.existsSync(laterSiblingFile)).toBe(false);
			} finally {
				await laterSession.dispose();
			}
		} finally {
			await parent.dispose();
			if (prevHome === undefined) {
				delete process.env.HOME;
			} else {
				process.env.HOME = prevHome;
			}
		}
	});

	it("AC-3 & AC-4 supports the workspace tool (create, list, pin, unpin, release) and /workspace commands (list, allow, deny, pin, unpin, gc, gc --dry-run, gc --all, and interactive REVIEW prompts)", async () => {
		const gcChoices: string[] = [];
		const h = await startPiSession({
			selectHandler: async () => gcChoices.shift() ?? "Keep for now",
		});

		try {
			// 1. Use the LLM `workspace` tool to exercise all 5 actions: create, pin, list, unpin, release
			h.faux.setResponses([
				fauxAssistantMessage([
					fauxToolCall("workspace", {
						action: "create",
						name: "exp-alpha",
						purpose: "benchmarking",
						ttlHours: 1,
					}),
				]),
				fauxAssistantMessage([fauxToolCall("workspace", { action: "pin", name: "exp-alpha" })]),
				fauxAssistantMessage([fauxToolCall("workspace", { action: "list" })]),
				fauxAssistantMessage([fauxToolCall("workspace", { action: "unpin", name: "exp-alpha" })]),
				fauxAssistantMessage([fauxToolCall("workspace", { action: "release", name: "exp-alpha" })]),
				fauxAssistantMessage([fauxToolCall("workspace", { action: "list" })]),
				fauxAssistantMessage("workspace tool lifecycle complete"),
			]);
			await h.session.prompt("exercise workspace tool actions");

			const toolOutputs = h.toolResults().map((r) => r.text);
			expect(toolOutputs.some((t) => t.includes('Workspace "exp-alpha" ready'))).toBe(true);
			expect(toolOutputs.some((t) => t.includes('Pinned workspace "exp-alpha"'))).toBe(true);
			expect(toolOutputs.some((t) => t.includes("- exp-alpha [PINNED] (pinned)"))).toBe(true);
			expect(toolOutputs.some((t) => t.includes('Unpinned workspace "exp-alpha"'))).toBe(true);
			// Releasing the empty, now-unpinned workspace removes it.
			expect(toolOutputs.some((t) => t.includes('Released and removed workspace "exp-alpha"'))).toBe(true);
			expect(toolOutputs.some((t) => t.includes("No workspaces in"))).toBe(true);
			expect((await readRegistry(projectCwd)).some((e) => e.name === "exp-alpha")).toBe(false);
			expect(fs.existsSync(path.join(workspacesDir(projectCwd), "exp-alpha"))).toBe(false);

			// Create an eligible disposable directory with no active owner.
			await touchWorkspace(projectCwd, { name: "exp-alpha", source: "tool", ttlMs: 0 }, agentDir);

			// 2. Create two REVIEW workspaces ("exp-dirty-pin" and "exp-dirty-remove") and a linked git worktree ("exp-wt")
			initGitRepo(projectCwd);
			commitFile(projectCwd, "index.ts", "export const main = true;\n");
			const { entry: { path: wtPath } } = await touchWorkspace(projectCwd, { name: "exp-wt", source: "tool", ttlMs: 0 }, agentDir);
			git(projectCwd, ["worktree", "add", "-b", "exp-wt-branch", wtPath, "HEAD"]);

			const { entry: dirtyPinEntry } = await touchWorkspace(
				projectCwd,
				{ name: "exp-dirty-pin", purpose: "keep via pin" },
				agentDir,
			);
			await writeFile(path.join(dirtyPinEntry.path, "draft.txt"), "unfinished work\n", "utf8");

			const { entry: dirtyRemoveEntry } = await touchWorkspace(
				projectCwd,
				{ name: "exp-dirty-remove", purpose: "remove on review" },
				agentDir,
			);
			await writeFile(path.join(dirtyRemoveEntry.path, "scratch.txt"), "throwaway\n", "utf8");

			// 3. Test /workspace list
			await h.session.prompt("/workspace list");
			const listMsg = h.ui.notes.at(-1)?.message ?? "";
			expect(listMsg).toContain("exp-alpha: SAFE");
			expect(listMsg).toContain("exp-wt: SAFE");
			expect(listMsg).toContain("exp-dirty-pin: REVIEW");
			expect(listMsg).toContain("exp-dirty-remove: REVIEW");

			// 4. Test /workspace allow and /workspace deny
			await h.session.prompt(`/workspace allow ${outsideDir}`);
			expect(h.ui.notes.at(-1)?.message).toContain("Allowed external path:");
			expect((await readProjectPolicy(projectCwd)).allowedPaths).toContain(resolveCanonicalPath(outsideDir));

			await h.session.prompt(`/workspace deny ${outsideDir}`);
			expect(h.ui.notes.at(-1)?.message).toContain("Denied external path:");
			expect((await readProjectPolicy(projectCwd)).allowedPaths).not.toContain(resolveCanonicalPath(outsideDir));

			// 5. Test /workspace pin and /workspace unpin
			await h.session.prompt("/workspace pin exp-alpha");
			expect(h.ui.notes.at(-1)?.message).toContain('Pinned workspace "exp-alpha"');
			expect((await readRegistry(projectCwd)).find((e) => e.name === "exp-alpha")?.pinned).toBe(true);

			await h.session.prompt("/workspace unpin exp-alpha");
			expect(h.ui.notes.at(-1)?.message).toContain('Unpinned workspace "exp-alpha"');
			expect((await readRegistry(projectCwd)).find((e) => e.name === "exp-alpha")?.pinned).toBe(false);

			// 6. Test /workspace gc --dry-run
			await h.session.prompt("/workspace gc --dry-run");
			expect(h.ui.notes.at(-1)?.message).toContain("[Dry run] Workspace GC complete");
			expect(fs.existsSync(path.join(workspacesDir(projectCwd), "exp-alpha"))).toBe(true);
			expect(fs.existsSync(wtPath)).toBe(true);

			// 7. Test /workspace gc (interactive prompt pins exp-dirty-pin, removes exp-dirty-remove, and removes SAFE exp-alpha + exp-wt)
			gcChoices.push("Pin permanently", "Remove anyway");
			await h.session.prompt("/workspace gc");
			const gcMsg = h.ui.notes.at(-1)?.message ?? "";
			expect(gcMsg).toContain("exp-alpha");
			expect(gcMsg).toContain("exp-wt");
			expect(gcMsg).toContain("exp-dirty-remove");
			expect(gcMsg).toContain("Newly pinned (1): exp-dirty-pin");
			expect(fs.existsSync(path.join(workspacesDir(projectCwd), "exp-alpha"))).toBe(false);
			expect(fs.existsSync(wtPath)).toBe(false);
			expect(fs.existsSync(dirtyRemoveEntry.path)).toBe(false);
			expect(fs.existsSync(dirtyPinEntry.path)).toBe(true);
			expect(git(projectCwd, ["worktree", "list"])).not.toContain("exp-wt");

			// 8. Test /workspace gc --all across a second project closure and a deleted project closure
			const otherProject = path.join(sandboxRoot, "other-project");
			const { entry: otherSafe } = await touchWorkspace(otherProject, { name: "other-safe", source: "tool", ttlMs: 0 }, agentDir);
			const deletedProject = path.join(sandboxRoot, "deleted-project");
			await touchWorkspace(deletedProject, { name: "gone-ws" }, agentDir);
			await rm(deletedProject, { recursive: true, force: true });

			await h.session.prompt("/workspace gc --all --yes");
			const gcAllMsg = h.ui.notes.at(-1)?.message ?? "";
			expect(gcAllMsg).toContain("other-safe");
			expect(gcAllMsg).toContain("Pruned missing projects (1)");
			expect(fs.existsSync(otherSafe.path)).toBe(false);

			// 9. Auto-records workspace in .registry.json when write touches .pi/workspaces/<name>/...
			const autoFile = path.join(workspacesDir(projectCwd), "auto-tracked", "hello.txt");
			h.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("write", { path: autoFile, content: "auto tracked!" })]),
				fauxAssistantMessage("wrote to auto-tracked"),
			]);
			await h.session.prompt("write into .pi/workspaces/auto-tracked");
			expect(fs.existsSync(autoFile)).toBe(true);
			const regAfterAuto = await readRegistry(projectCwd);
			expect(regAfterAuto.some((e) => e.name === "auto-tracked")).toBe(true);
		} finally {
			await h.dispose();
		}
	});

	it("deduplicates binding to the same pi instance via WeakSet", () => {
		let toolCount = 0;
		let commandCount = 0;
		const fakePi = {
			on: () => () => {},
			registerTool: () => {
				toolCount++;
			},
			registerCommand: () => {
				commandCount++;
			},
		} as any;
		workspaceExtension(fakePi);
		workspaceExtension(fakePi);
		expect(toolCount).toBe(1);
		expect(commandCount).toBe(2);
	});

	it("AC-5 is registered in package.json before pika, wired into npm test, and documented in README.md and AGENTS.md", async () => {
		const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
		const [pkgRaw, wsReadme, rootReadme, agentsMd] = await Promise.all([
			readFile(path.join(repoRoot, "package.json"), "utf8"),
			readFile(path.join(repoRoot, "extensions/workspace/README.md"), "utf8"),
			readFile(path.join(repoRoot, "README.md"), "utf8"),
			readFile(path.join(repoRoot, "AGENTS.md"), "utf8"),
		]);

		const manifest = JSON.parse(pkgRaw) as {
			scripts: Record<string, string>;
			pi: { extensions: string[] };
		};
		expect(manifest.scripts["test:workspace"]).toBe("vitest run extensions/workspace");
		const { vitestTargets } = parseTestScript(manifest.scripts.test);
		expect(vitestTargets).toEqual(expect.arrayContaining(["extensions/molt", "extensions/language", "extensions/workspace"]));
		const exts = manifest.pi.extensions;
		expect(exts).toContain("./extensions/workspace/index.ts");
		expect(exts.at(-1)).toBe("./extensions/pika/index.ts");
		expect(exts.indexOf("./extensions/workspace/index.ts")).toBe(exts.indexOf("./extensions/processes/index.ts") - 1);
		expect(exts.indexOf("./extensions/processes/index.ts")).toBe(exts.indexOf("./extensions/pika/index.ts") - 1);

		for (const expected of [
			".pi/workspaces/<name>",
			".pi/workspaces/.gitignore",
			"/tmp",
			"Allow once",
			"Allow for this session",
			"Allow for this project",
			"Deny",
			"workspace",
			"PINNED",
			"ACTIVE",
			"SAFE",
			"REVIEW",
			"/workspace list",
			"/workspace gc",
			"/workspace allow",
			"/workspace deny",
			"/workspace pin",
			"/workspace unpin",
		]) {
			expect(wsReadme).toContain(expected);
		}

		expect(rootReadme).toContain("[Workspace](extensions/workspace/README.md)");
		expect(agentsMd).toContain("`extensions/workspace/`");
		expect(agentsMd).toContain("`npm run test:workspace`");
	});
});

describe("AC-10: agent_browser and agent_desktop external-path guards", () => {
	function makeCtx(options: {
		hasUI: boolean;
		child?: boolean;
		prompts: string[];
		choice?: string | ((title: string) => string);
	}): ExtensionContext {
		return {
			cwd: projectCwd,
			mode: options.hasUI ? "rpc" : "print",
			hasUI: options.hasUI,
			ui: {
				select: options.hasUI
					? async (title: string) => {
							options.prompts.push(title);
							if (typeof options.choice === "function") return options.choice(title);
							return options.choice ?? "Deny";
						}
					: undefined,
			},
			sessionManager: {
				getSessionId: () => "ac10-session",
				getEntries: () =>
					options.child ? [{ type: "custom", customType: SESSION_LINK_TYPE, data: {} }] : [],
			},
		} as unknown as ExtensionContext;
	}

	it("extracts and guards agent_browser external cwd and file-writing targets while allowing safe calls", async () => {
		const canonicalOutside = resolveCanonicalPath(outsideDir);

		const canonicalProject = resolveCanonicalPath(projectCwd);

		// Pure helper checks
		expect(extractAgentBrowserWriteTargets(["screenshot", `${outsideDir}/shot.png`], projectCwd)).toEqual([
			path.join(canonicalOutside, "shot.png"),
		]);
		expect(
			extractAgentBrowserWriteTargets(
				["--session", "s1", "--headed", "--json", "--profile", "p1", "pdf", `${outsideDir}/out.pdf`],
				projectCwd,
			),
		).toEqual([path.join(canonicalProject, "p1"), path.join(canonicalOutside, "out.pdf")]);
		expect(
			extractAgentBrowserWriteTargets(["--session=s1", "state", "save", `${outsideDir}/state.json`], projectCwd),
		).toEqual([path.join(canonicalOutside, "state.json")]);
		expect(
			extractAgentBrowserWriteTargets(["trace", "start", "--screenshots", `${outsideDir}/trace.zip`], projectCwd),
		).toEqual([path.join(canonicalOutside, "trace.zip")]);
		expect(extractAgentBrowserWriteTargets(["trace", "stop", `${outsideDir}/trace2.zip`], projectCwd)).toEqual([
			path.join(canonicalOutside, "trace2.zip"),
		]);
		expect(
			extractAgentBrowserWriteTargets(["download", "@e3", `${outsideDir}/report.csv`], projectCwd),
		).toEqual([path.join(canonicalOutside, "report.csv")]);
		expect(extractAgentBrowserWriteTargets(["download", `${outsideDir}/direct.csv`], projectCwd)).toEqual([
			path.join(canonicalOutside, "direct.csv"),
		]);
		expect(extractAgentBrowserWriteTargets(["screenshot"], projectCwd)).toEqual([]);
		expect(extractAgentBrowserWriteTargets(["screenshot", "--base64"], projectCwd)).toEqual([]);
		expect(extractAgentBrowserWriteTargets(["open", "https://example.com"], projectCwd)).toEqual([]);
		expect(extractAgentBrowserWriteTargets(["state", "load", `${outsideDir}/state.json`], projectCwd)).toEqual([]);
		expect(agentBrowserExternalPaths(["open", "https://example.com"], projectCwd, outsideDir)).toEqual([
			canonicalOutside,
		]);

		// tool_call guard checks
		const toolCall = loadToolCallHandler();
		const externalCases: [input: { argv: string[]; cwd?: string }, expectedPath: string][] = [
			[{ argv: ["open", "https://example.com"], cwd: outsideDir }, canonicalOutside],
			[{ argv: ["screenshot", `${outsideDir}/shot.png`] }, path.join(canonicalOutside, "shot.png")],
			[{ argv: ["--session", "s1", "pdf", `${outsideDir}/out.pdf`] }, path.join(canonicalOutside, "out.pdf")],
			[{ argv: ["state", "save", `${outsideDir}/state.json`] }, path.join(canonicalOutside, "state.json")],
			[{ argv: ["trace", "start", `${outsideDir}/trace.zip`] }, path.join(canonicalOutside, "trace.zip")],
			[{ argv: ["trace", "stop", `${outsideDir}/trace.zip`] }, path.join(canonicalOutside, "trace.zip")],
			[{ argv: ["download", "@e1", `${outsideDir}/dl.bin`] }, path.join(canonicalOutside, "dl.bin")],
			[{ argv: ["screenshot", "--selector", "#main", `${outsideDir}/sel.png`] }, path.join(canonicalOutside, "sel.png")],
		];

		for (const [input, expectedPath] of externalCases) {
			const headlessPrompts: string[] = [];
			const blocked = await toolCall(
				{ toolName: "agent_browser", input },
				makeCtx({ hasUI: false, prompts: headlessPrompts }),
			);
			expect(blocked, JSON.stringify(input)).toMatchObject({ block: true });
			expect(blocked?.reason, JSON.stringify(input)).toContain(expectedPath);
			expect(headlessPrompts).toEqual([]);

			const uiPrompts: string[] = [];
			const denied = await toolCall(
				{ toolName: "agent_browser", input },
				makeCtx({ hasUI: true, prompts: uiPrompts, choice: "Deny" }),
			);
			expect(denied, JSON.stringify(input)).toMatchObject({ block: true });
			expect(uiPrompts).toEqual([`Allow write outside workspace (${expectedPath})?`]);
		}

		// Safe agent_browser calls stay allowed without prompting
		for (const input of [
			{ argv: ["screenshot"] },
			{ argv: ["screenshot", "--base64"] },
			{ argv: ["open", "https://example.com"] },
			{ argv: ["screenshot", "/tmp/shot.png"] },
			{ argv: ["screenshot", "artifacts/shot.png"] },
			{ argv: ["--session", "s1", "pdf", "artifacts/out.pdf"] },
			{ argv: ["state", "load", `${outsideDir}/state.json`] },
			{ argv: ["open", "https://example.com"], cwd: "/tmp" },
		]) {
			const prompts: string[] = [];
			const res = await toolCall(
				{ toolName: "agent_browser", input },
				makeCtx({ hasUI: true, prompts, choice: "Deny" }),
			);
			expect(res, JSON.stringify(input)).toBeUndefined();
			expect(prompts, JSON.stringify(input)).toEqual([]);
		}
	});

	it("extracts and guards agent_browser record restart identically to record start", async () => {
		const canonicalProject = resolveCanonicalPath(projectCwd);
		const canonicalOutside = resolveCanonicalPath(outsideDir);

		// Pure helper checks: record start and record restart (including intervening flags)
		expect(extractAgentBrowserWriteTargets(["record", "start", `${outsideDir}/start.webm`], projectCwd)).toEqual([
			path.join(canonicalOutside, "start.webm"),
		]);
		expect(extractAgentBrowserWriteTargets(["record", "restart", `${outsideDir}/restart.webm`], projectCwd)).toEqual([
			path.join(canonicalOutside, "restart.webm"),
		]);
		expect(
			extractAgentBrowserWriteTargets(
				["--session", "s1", "record", "restart", "--headed", `${outsideDir}/flagged.webm`],
				projectCwd,
			),
		).toEqual([path.join(canonicalOutside, "flagged.webm")]);
		expect(
			extractAgentBrowserWriteTargets(
				["record", "--session=s1", "restart", "--json", `${outsideDir}/mid-flags.webm`],
				projectCwd,
			),
		).toEqual([path.join(canonicalOutside, "mid-flags.webm")]);
		expect(
			extractAgentBrowserWriteTargets(["record", "restart", "--", `${outsideDir}/after-dd.webm`], projectCwd),
		).toEqual([path.join(canonicalOutside, "after-dd.webm")]);
		expect(extractAgentBrowserWriteTargets(["record", "restart", "artifacts/local.webm"], projectCwd)).toEqual([
			path.join(canonicalProject, "artifacts/local.webm"),
		]);
		expect(extractAgentBrowserWriteTargets(["record", "restart"], projectCwd)).toEqual([]);
		expect(extractAgentBrowserWriteTargets(["record", "stop"], projectCwd)).toEqual([]);

		// tool_call guard: external record start / restart targets are blocked in headless and prompted in UI
		const toolCall = loadToolCallHandler();
		const externalCases: [input: { argv: string[]; cwd?: string }, expectedPath: string][] = [
			[{ argv: ["record", "start", `${outsideDir}/start.webm`] }, path.join(canonicalOutside, "start.webm")],
			[{ argv: ["record", "restart", `${outsideDir}/restart.webm`] }, path.join(canonicalOutside, "restart.webm")],
			[
				{ argv: ["--session", "s1", "record", "restart", "--headed", `${outsideDir}/flagged.webm`] },
				path.join(canonicalOutside, "flagged.webm"),
			],
			[
				{ argv: ["record", "--session", "s1", "restart", "--", `${outsideDir}/after-dd.webm`] },
				path.join(canonicalOutside, "after-dd.webm"),
			],
		];

		for (const [input, expectedPath] of externalCases) {
			const headlessPrompts: string[] = [];
			const blocked = await toolCall(
				{ toolName: "agent_browser", input },
				makeCtx({ hasUI: false, prompts: headlessPrompts }),
			);
			expect(blocked, JSON.stringify(input)).toMatchObject({ block: true });
			expect(blocked?.reason, JSON.stringify(input)).toContain(expectedPath);
			expect(headlessPrompts).toEqual([]);

			const uiPrompts: string[] = [];
			const denied = await toolCall(
				{ toolName: "agent_browser", input },
				makeCtx({ hasUI: true, prompts: uiPrompts, choice: "Deny" }),
			);
			expect(denied, JSON.stringify(input)).toMatchObject({ block: true });
			expect(uiPrompts).toEqual([`Allow write outside workspace (${expectedPath})?`]);

			const allowPrompts: string[] = [];
			const allowed = await toolCall(
				{ toolName: "agent_browser", input },
				makeCtx({ hasUI: true, prompts: allowPrompts, choice: "Allow once" }),
			);
			expect(allowed, JSON.stringify(input)).toBeUndefined();
			expect(allowPrompts).toEqual([`Allow write outside workspace (${expectedPath})?`]);
		}

		// Workspace-local and /tmp record restart targets (and record stop) stay allowed without prompting
		for (const input of [
			{ argv: ["record", "restart", "artifacts/local.webm"] },
			{ argv: ["--session", "s1", "record", "restart", "--headed", "artifacts/local.webm"] },
			{ argv: ["record", "restart", "/tmp/demo.webm"] },
			{ argv: ["record", "stop"] },
		]) {
			const prompts: string[] = [];
			const res = await toolCall(
				{ toolName: "agent_browser", input },
				makeCtx({ hasUI: true, prompts, choice: "Deny" }),
			);
			expect(res, JSON.stringify(input)).toBeUndefined();
			expect(prompts, JSON.stringify(input)).toEqual([]);
		}
	});

	it("extracts and guards agent_browser --profile and --download-path flags (separate and = forms)", async () => {
		const canonicalProject = resolveCanonicalPath(projectCwd);
		const canonicalOutside = resolveCanonicalPath(outsideDir);

		// Pure helper checks: before and after subcommand, separate and = forms
		expect(
			extractAgentBrowserWriteTargets(["--profile", `${outsideDir}/prof`, "open", "https://example.com"], projectCwd),
		).toEqual([path.join(canonicalOutside, "prof")]);
		expect(
			extractAgentBrowserWriteTargets([`--profile=${outsideDir}/prof`, "open", "https://example.com"], projectCwd),
		).toEqual([path.join(canonicalOutside, "prof")]);
		expect(
			extractAgentBrowserWriteTargets(["open", "https://example.com", "--profile", `${outsideDir}/prof`], projectCwd),
		).toEqual([path.join(canonicalOutside, "prof")]);
		expect(
			extractAgentBrowserWriteTargets(["open", "https://example.com", `--profile=${outsideDir}/prof`], projectCwd),
		).toEqual([path.join(canonicalOutside, "prof")]);
		expect(
			extractAgentBrowserWriteTargets(
				["--download-path", `${outsideDir}/dl`, "open", "https://example.com"],
				projectCwd,
			),
		).toEqual([path.join(canonicalOutside, "dl")]);
		expect(
			extractAgentBrowserWriteTargets(
				[`--download-path=${outsideDir}/dl`, "open", "https://example.com"],
				projectCwd,
			),
		).toEqual([path.join(canonicalOutside, "dl")]);
		expect(
			extractAgentBrowserWriteTargets(
				["open", "https://example.com", "--download-path", `${outsideDir}/dl`],
				projectCwd,
			),
		).toEqual([path.join(canonicalOutside, "dl")]);
		expect(
			extractAgentBrowserWriteTargets(
				["open", "https://example.com", `--download-path=${outsideDir}/dl`],
				projectCwd,
			),
		).toEqual([path.join(canonicalOutside, "dl")]);
		// Relative paths resolve against effective cwd
		expect(
			extractAgentBrowserWriteTargets(
				["--profile", "my-profile", "--download-path=my-dl", "open", "https://example.com"],
				projectCwd,
			),
		).toEqual([path.join(canonicalProject, "my-profile"), path.join(canonicalProject, "my-dl")]);
		expect(
			agentBrowserExternalPaths(
				["--profile", "my-profile", "open", "https://example.com"],
				projectCwd,
				outsideDir,
			),
		).toEqual([canonicalOutside, path.join(canonicalOutside, "my-profile")]);
		// Value of another global flag or tokens after `--` are not treated as write flags
		expect(
			extractAgentBrowserWriteTargets(["--session", "--profile", "open", "https://example.com"], projectCwd),
		).toEqual([]);
		expect(
			extractAgentBrowserWriteTargets(["open", "--", "--download-path", `${outsideDir}/dl`], projectCwd),
		).toEqual([]);
		expect(
			extractAgentBrowserWriteTargets(["--profile=", "--download-path=", "open", "https://example.com"], projectCwd),
		).toEqual([]);

		// tool_call guard: external --profile and --download-path are blocked / prompted
		const toolCall = loadToolCallHandler();
		const externalCases: [input: { argv: string[]; cwd?: string }, expectedPath: string][] = [
			[{ argv: ["--profile", `${outsideDir}/prof`, "open", "https://example.com"] }, path.join(canonicalOutside, "prof")],
			[{ argv: [`--profile=${outsideDir}/prof`, "open", "https://example.com"] }, path.join(canonicalOutside, "prof")],
			[{ argv: ["open", "https://example.com", "--profile", `${outsideDir}/prof`] }, path.join(canonicalOutside, "prof")],
			[{ argv: ["open", "https://example.com", `--profile=${outsideDir}/prof`] }, path.join(canonicalOutside, "prof")],
			[
				{ argv: ["--download-path", `${outsideDir}/dl`, "open", "https://example.com"] },
				path.join(canonicalOutside, "dl"),
			],
			[
				{ argv: [`--download-path=${outsideDir}/dl`, "open", "https://example.com"] },
				path.join(canonicalOutside, "dl"),
			],
			[
				{ argv: ["open", "https://example.com", "--download-path", `${outsideDir}/dl`] },
				path.join(canonicalOutside, "dl"),
			],
			[
				{ argv: ["open", "https://example.com", `--download-path=${outsideDir}/dl`] },
				path.join(canonicalOutside, "dl"),
			],
		];

		for (const [input, expectedPath] of externalCases) {
			const headlessPrompts: string[] = [];
			const blocked = await toolCall(
				{ toolName: "agent_browser", input },
				makeCtx({ hasUI: false, prompts: headlessPrompts }),
			);
			expect(blocked, JSON.stringify(input)).toMatchObject({ block: true });
			expect(blocked?.reason, JSON.stringify(input)).toContain(expectedPath);
			expect(headlessPrompts).toEqual([]);

			const uiPrompts: string[] = [];
			const denied = await toolCall(
				{ toolName: "agent_browser", input },
				makeCtx({ hasUI: true, prompts: uiPrompts, choice: "Deny" }),
			);
			expect(denied, JSON.stringify(input)).toMatchObject({ block: true });
			expect(uiPrompts).toEqual([`Allow write outside workspace (${expectedPath})?`]);
		}

		// Inside workspace or /tmp stays allowed without prompting
		for (const input of [
			{ argv: ["--profile", "profiles/p1", "open", "https://example.com"] },
			{ argv: ["--profile=profiles/p2", "open", "https://example.com"] },
			{ argv: ["--download-path", "artifacts/dl", "open", "https://example.com"] },
			{ argv: ["--download-path=artifacts/dl2", "open", "https://example.com"] },
			{ argv: ["--profile", "/tmp/ab-profile", "open", "https://example.com"] },
			{ argv: ["--download-path=/tmp/ab-dl", "open", "https://example.com"] },
		]) {
			const prompts: string[] = [];
			const res = await toolCall(
				{ toolName: "agent_browser", input },
				makeCtx({ hasUI: true, prompts, choice: "Deny" }),
			);
			expect(res, JSON.stringify(input)).toBeUndefined();
			expect(prompts, JSON.stringify(input)).toEqual([]);
		}

		// Workspace auto-registration & quota enforcement through --profile / --download-path
		const browserQuotaCtx = makeCtx({ hasUI: false, prompts: [] });
		for (let i = 0; i < WORKSPACE_LIMITS.maxHeldPerSession; i++) {
			const res = await toolCall(
				{
					toolName: "agent_browser",
					input: { argv: ["--profile", `.pi/workspaces/browser-prof-${i}/data`, "open", "https://example.com"] },
				},
				browserQuotaCtx,
			);
			expect(res).toBeUndefined();
		}
		const reg = await readRegistry(projectCwd);
		expect(reg.some((e) => e.name === "browser-prof-0")).toBe(true);

		const overQuotaBrowser = await toolCall(
			{
				toolName: "agent_browser",
				input: { argv: ["--download-path=.pi/workspaces/browser-over/dl", "open", "https://example.com"] },
			},
			browserQuotaCtx,
		);
		expect(overQuotaBrowser).toMatchObject({ block: true });
		expect(overQuotaBrowser?.reason).toContain("browser-over");
	});

	it("checks every agent_browser output path form alone, in its = form, and after a value-taking global flag", async () => {
		const canonicalOutside = resolveCanonicalPath(outsideDir);
		const canonicalProject = resolveCanonicalPath(projectCwd);
		const toolCall = loadToolCallHandler();
		const outsideTarget = path.join(canonicalOutside, "shot.png");

		const forms: ReadonlyArray<readonly [label: string, build: (target: string) => string[]]> = [
			["network har stop <path>", (target) => ["network", "har", "stop", target]],
			["profiler stop <path>", (target) => ["profiler", "stop", target]],
			[
				"diff screenshot --output <file>",
				(target) => ["diff", "screenshot", "--baseline", "base.png", "--output", target],
			],
			["diff screenshot -o <file>", (target) => ["diff", "screenshot", "-b", "base.png", "-o", target]],
			[
				"diff screenshot --output=<file>",
				(target) => ["diff", "screenshot", "--baseline=base.png", `--output=${target}`],
			],
			["diff screenshot -o=<file>", (target) => ["diff", "screenshot", "-b", "base.png", `-o=${target}`]],
			["--screenshot-dir <dir>", (target) => ["--screenshot-dir", target, "screenshot"]],
			["--screenshot-dir=<dir>", (target) => [`--screenshot-dir=${target}`, "screenshot"]],
			["screenshot --screenshot-dir <dir>", (target) => ["screenshot", "--screenshot-dir", target]],
			["screenshot <path>", (target) => ["screenshot", target]],
			["screenshot <selector> <path>", (target) => ["screenshot", "#main", target]],
		];

		for (const [label, build] of forms) {
			for (const prefix of [[], ["--color-scheme", "dark"]]) {
				const name = `${label} ${JSON.stringify(prefix)}`;
				const outsideArgv = [...prefix, ...build(`${outsideDir}/shot.png`)];
				expect(extractAgentBrowserWriteTargets(outsideArgv, projectCwd), name).toContain(outsideTarget);
				expect(agentBrowserExternalPaths(outsideArgv, projectCwd), name).toEqual([outsideTarget]);

				const headlessPrompts: string[] = [];
				const blocked = await toolCall(
					{ toolName: "agent_browser", input: { argv: outsideArgv } },
					makeCtx({ hasUI: false, prompts: headlessPrompts }),
				);
				expect(blocked, name).toMatchObject({ block: true });
				expect(blocked?.reason, name).toContain(outsideTarget);
				expect(headlessPrompts, name).toEqual([]);

				const uiPrompts: string[] = [];
				const denied = await toolCall(
					{ toolName: "agent_browser", input: { argv: outsideArgv } },
					makeCtx({ hasUI: true, prompts: uiPrompts, choice: "Deny" }),
				);
				expect(denied, name).toMatchObject({ block: true });
				expect(uiPrompts, name).toEqual([`Allow write outside workspace (${outsideTarget})?`]);

				const insideArgv = [...prefix, ...build("artifacts/shot.png")];
				expect(agentBrowserExternalPaths(insideArgv, projectCwd), name).toEqual([]);
				const insidePrompts: string[] = [];
				const allowed = await toolCall(
					{ toolName: "agent_browser", input: { argv: insideArgv } },
					makeCtx({ hasUI: true, prompts: insidePrompts, choice: "Deny" }),
				);
				expect(allowed, name).toBeUndefined();
				expect(insidePrompts, name).toEqual([]);
			}
		}

		// A selector-only screenshot writes to a temporary directory: nothing to check, no prompt.
		for (const argv of [
			["screenshot", "#main"],
			["screenshot", "@e3"],
			["screenshot", "--full", "#main"],
			["--color-scheme", "dark", "screenshot", "#main"],
			["--restore", "my-key", "screenshot", "#main"],
		]) {
			expect(extractAgentBrowserWriteTargets(argv, projectCwd), JSON.stringify(argv)).toEqual([]);
			const prompts: string[] = [];
			const res = await toolCall(
				{ toolName: "agent_browser", input: { argv } },
				makeCtx({ hasUI: true, prompts, choice: "Deny" }),
			);
			expect(res, JSON.stringify(argv)).toBeUndefined();
			expect(prompts, JSON.stringify(argv)).toEqual([]);
		}

		// A bare dot-name is unclear, so it stays a checked path; inside the project it prompts for nothing.
		expect(extractAgentBrowserWriteTargets(["screenshot", ".card"], projectCwd)).toEqual([
			path.join(canonicalProject, ".card"),
		]);
		const dotPrompts: string[] = [];
		expect(
			await toolCall(
				{ toolName: "agent_browser", input: { argv: ["screenshot", ".card"] } },
				makeCtx({ hasUI: true, prompts: dotPrompts, choice: "Deny" }),
			),
		).toBeUndefined();
		expect(dotPrompts).toEqual([]);

		// `--restore [name]`: the optional name never swallows a command, and a later `--restore` takes none.
		for (const argv of [
			["--restore", "screenshot", `${outsideDir}/shot.png`],
			["--restore", "my-key", "screenshot", `${outsideDir}/shot.png`],
			["--restore=my-key", "screenshot", `${outsideDir}/shot.png`],
			["--restore", "network", "har", "stop", `${outsideDir}/shot.png`],
			["--restore", "--color-scheme", "dark", "screenshot", `${outsideDir}/shot.png`],
			["screenshot", "#main", `${outsideDir}/shot.png`, "--restore", "my-key"],
		]) {
			expect(extractAgentBrowserWriteTargets(argv, projectCwd), JSON.stringify(argv)).toContain(outsideTarget);
		}
		expect(extractAgentBrowserWriteTargets(["--restore", "open", "https://example.com"], projectCwd)).toEqual([]);
		expect(extractAgentBrowserWriteTargets(["--restore"], projectCwd)).toEqual([]);

		// Boolean flags take an optional `true`/`false` value that is never the command.
		for (const flag of ["--hide-scrollbars", "--headed", "--json", "-q"]) {
			for (const argv of [
				[flag, "false", "screenshot", `${outsideDir}/shot.png`],
				[flag, "screenshot", `${outsideDir}/shot.png`],
				["screenshot", flag, `${outsideDir}/shot.png`],
			]) {
				expect(extractAgentBrowserWriteTargets(argv, projectCwd), JSON.stringify(argv)).toEqual([outsideTarget]);
			}
		}

		// Every `agent-browser --help` global option that takes a value, plus `-s` (a selector):
		// its value never becomes the command, so a later path stays checked.
		const globalValueFlags = [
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
		];
		for (const flag of globalValueFlags) {
			for (const argv of [
				[flag, "value", "screenshot", `${outsideDir}/shot.png`],
				[`${flag}=value`, "screenshot", `${outsideDir}/shot.png`],
				[flag, "value", "network", "har", "stop", `${outsideDir}/shot.png`],
				["screenshot", flag, "value", `${outsideDir}/shot.png`],
			]) {
				expect(extractAgentBrowserWriteTargets(argv, projectCwd), `${flag} ${JSON.stringify(argv)}`).toContain(
					outsideTarget,
				);
			}
		}
	});

	it("extracts and guards agent_desktop file-writing options while leaving read-only calls unaffected", async () => {
		const canonicalProject = resolveCanonicalPath(projectCwd);
		const canonicalOutside = resolveCanonicalPath(outsideDir);
		const symlinkOut = path.join(projectCwd, "escape-link");
		await symlink(outsideDir, symlinkOut);

		// Pure helper checks: file-writing options
		expect(extractAgentDesktopWriteTargets(["screenshot", `${outsideDir}/shot.png`], projectCwd)).toEqual([
			path.join(canonicalOutside, "shot.png"),
		]);
		expect(
			extractAgentDesktopWriteTargets(["screenshot", "--app", "Finder", "shots/finder.png"], projectCwd),
		).toEqual([path.join(canonicalProject, "shots", "finder.png")]);
		expect(
			extractAgentDesktopWriteTargets(["screenshot", "shots/win.png", "--window-id", "42"], projectCwd),
		).toEqual([path.join(canonicalProject, "shots", "win.png")]);
		expect(
			extractAgentDesktopWriteTargets(["--screenshot", `${outsideDir}/debug.html`, "snapshot"], projectCwd),
		).toEqual([path.join(canonicalOutside, "debug.html")]);
		expect(
			extractAgentDesktopWriteTargets([`--screenshot=${outsideDir}/debug.html`, "click", "@s1:e1"], projectCwd),
		).toEqual([path.join(canonicalOutside, "debug.html")]);
		expect(
			extractAgentDesktopWriteTargets(["click", "@s1:e1", "--screenshot", `${outsideDir}/after.html`], projectCwd),
		).toEqual([path.join(canonicalOutside, "after.html")]);
		expect(
			extractAgentDesktopWriteTargets(["--trace", `${outsideDir}/trace.jsonl`, "snapshot"], projectCwd),
		).toEqual([path.join(canonicalOutside, "trace.jsonl")]);
		expect(
			extractAgentDesktopWriteTargets([`--trace=${outsideDir}/trace.jsonl`, "click", "@s1:e1"], projectCwd),
		).toEqual([path.join(canonicalOutside, "trace.jsonl")]);
		expect(
			extractAgentDesktopWriteTargets(["click", "@s1:e1", "--trace", `${outsideDir}/trace.jsonl`], projectCwd),
		).toEqual([path.join(canonicalOutside, "trace.jsonl")]);
		expect(
			extractAgentDesktopWriteTargets(["click", "@s1:e1", `--trace=${outsideDir}/trace.jsonl`], projectCwd),
		).toEqual([path.join(canonicalOutside, "trace.jsonl")]);
		expect(
			extractAgentDesktopWriteTargets(["trace", "export", "--out", `${outsideDir}/viewer.html`], projectCwd),
		).toEqual([path.join(canonicalOutside, "viewer.html")]);
		expect(
			agentDesktopExternalPaths(["trace", "export"], projectCwd, outsideDir),
		).toEqual([canonicalOutside]);

		// Relative write targets resolve against cwd (including @-prefixed cwd)
		expect(
			agentDesktopExternalPaths(["screenshot", "shot.png"], projectCwd, outsideDir),
		).toEqual([path.join(canonicalOutside, "shot.png")]);
		expect(
			agentDesktopExternalPaths(["screenshot", "shot.png"], projectCwd, `@${outsideDir}`),
		).toEqual([path.join(canonicalOutside, "shot.png")]);
		expect(
			agentDesktopExternalPaths(["--trace", "t.jsonl", "click", "@s1:e1"], projectCwd, outsideDir),
		).toEqual([path.join(canonicalOutside, "t.jsonl")]);
		expect(
			agentDesktopExternalPaths(["--screenshot=dbg.html", "snapshot"], projectCwd, outsideDir),
		).toEqual([path.join(canonicalOutside, "dbg.html")]);

		// Read-only calls & temp-only screenshot (without positional path) produce no write targets, even with external cwd
		for (const argv of [
			["snapshot", "-i", "--app", "Notes"],
			["list-windows"],
			["get", "text", "@s1:e1"],
			["status"],
			["click", "@s1:e1"],
			["screenshot"],
			["screenshot", "--app", "Notes", "--window-id", "42"],
			["trace", "show"],
			["trace", "export", "--help"],
			["--wait-for", "--trace", "click", "@s1:e1"],
			["type", "@s1:e1", "--", "--trace", `${outsideDir}/not-a-flag.jsonl`],
		]) {
			expect(extractAgentDesktopWriteTargets(argv, projectCwd), JSON.stringify(argv)).toEqual([]);
			expect(agentDesktopExternalPaths(argv, projectCwd, outsideDir), JSON.stringify(argv)).toEqual([]);
		}

		// tool_call guard: external write targets are blocked / prompted
		const toolCall = loadToolCallHandler();
		const externalCases: [input: { argv: string[]; cwd?: string }, expectedPath: string][] = [
			[{ argv: ["screenshot", `${outsideDir}/shot.png`] }, path.join(canonicalOutside, "shot.png")],
			[{ argv: ["screenshot", "shot.png"], cwd: outsideDir }, path.join(canonicalOutside, "shot.png")],
			[{ argv: ["screenshot", "shot.png"], cwd: `@${outsideDir}` }, path.join(canonicalOutside, "shot.png")],
			[{ argv: ["screenshot", "escape-link/shot.png"] }, path.join(canonicalOutside, "shot.png")],
			[{ argv: ["screenshot", "shot.png"], cwd: "escape-link" }, path.join(canonicalOutside, "shot.png")],
			[{ argv: ["--screenshot", `${outsideDir}/dbg.html`, "snapshot"] }, path.join(canonicalOutside, "dbg.html")],
			[{ argv: [`--screenshot=${outsideDir}/dbg.html`, "click", "@s1:e1"] }, path.join(canonicalOutside, "dbg.html")],
			[{ argv: ["click", "@s1:e1", "--screenshot", "dbg.html"], cwd: outsideDir }, path.join(canonicalOutside, "dbg.html")],
			[{ argv: ["--trace", `${outsideDir}/trace.jsonl`, "click", "@s1:e1"] }, path.join(canonicalOutside, "trace.jsonl")],
			[{ argv: [`--trace=${outsideDir}/trace.jsonl`, "snapshot"] }, path.join(canonicalOutside, "trace.jsonl")],
			[{ argv: ["snapshot", "--trace=trace.jsonl"], cwd: outsideDir }, path.join(canonicalOutside, "trace.jsonl")],
			[{ argv: ["trace", "export", "--out", `${outsideDir}/viewer.html`] }, path.join(canonicalOutside, "viewer.html")],
			[{ argv: ["trace", "export"], cwd: outsideDir }, canonicalOutside],
		];

		for (const [input, expectedPath] of externalCases) {
			const headlessPrompts: string[] = [];
			const blocked = await toolCall(
				{ toolName: "agent_desktop", input },
				makeCtx({ hasUI: false, prompts: headlessPrompts }),
			);
			expect(blocked, JSON.stringify(input)).toMatchObject({ block: true });
			expect(blocked?.reason, JSON.stringify(input)).toContain(expectedPath);
			expect(headlessPrompts).toEqual([]);

			const uiPrompts: string[] = [];
			const denied = await toolCall(
				{ toolName: "agent_desktop", input },
				makeCtx({ hasUI: true, prompts: uiPrompts, choice: "Deny" }),
			);
			expect(denied, JSON.stringify(input)).toMatchObject({ block: true });
			expect(uiPrompts).toEqual([`Allow write outside workspace (${expectedPath})?`]);
		}

		// Safe file-writing calls inside workspace / /tmp AND read-only calls (even with external cwd) stay allowed without prompting
		for (const input of [
			{ argv: ["screenshot", "artifacts/shot.png"] },
			{ argv: ["screenshot", "/tmp/desktop-shot.png"] },
			{ argv: ["screenshot", "shot.png"], cwd: "/tmp" },
			{ argv: ["screenshot", "/tmp/desktop-shot.png"], cwd: outsideDir },
			{ argv: ["--screenshot", "artifacts/dbg.html", "snapshot"] },
			{ argv: ["--screenshot=/tmp/dbg.html", "click", "@s1:e1"] },
			{ argv: ["--trace", "artifacts/trace.jsonl", "click", "@s1:e1"] },
			{ argv: ["--trace=/tmp/trace.jsonl", "snapshot"] },
			{ argv: ["screenshot", "artifacts/shot.png"], cwd: "none" },
			// Read-only calls without write flags (both default cwd and external cwd)
			{ argv: ["snapshot", "-i", "--app", "Notes"] },
			{ argv: ["snapshot", "-i"], cwd: outsideDir },
			{ argv: ["list-windows"], cwd: outsideDir },
			{ argv: ["get", "text", "@s1:e1"], cwd: outsideDir },
			{ argv: ["status"], cwd: outsideDir },
			{ argv: ["click", "@s1:e1"], cwd: outsideDir },
			{ argv: ["screenshot"], cwd: outsideDir },
			{ argv: ["screenshot", "--app", "Notes"], cwd: outsideDir },
			{ argv: ["trace", "show"], cwd: outsideDir },
		]) {
			const prompts: string[] = [];
			const res = await toolCall(
				{ toolName: "agent_desktop", input },
				makeCtx({ hasUI: true, prompts, choice: "Deny" }),
			);
			expect(res, JSON.stringify(input)).toBeUndefined();
			expect(prompts, JSON.stringify(input)).toEqual([]);
		}

		// Workspace auto-registration & per-session quota enforcement for agent_desktop
		const quotaCtx = makeCtx({ hasUI: false, prompts: [] });
		for (let i = 0; i < WORKSPACE_LIMITS.maxHeldPerSession; i++) {
			const res = await toolCall(
				{
					toolName: "agent_desktop",
					input: { argv: ["--trace", `.pi/workspaces/desktop-ws-${i}/trace.jsonl`, "snapshot"] },
				},
				quotaCtx,
			);
			expect(res).toBeUndefined();
		}
		const reg = await readRegistry(projectCwd);
		expect(reg.some((e) => e.name === "desktop-ws-0")).toBe(true);

		const overQuota = await toolCall(
			{
				toolName: "agent_desktop",
				input: { argv: ["screenshot", ".pi/workspaces/desktop-ws-over/shot.png"] },
			},
			quotaCtx,
		);
		expect(overQuota).toMatchObject({ block: true });
		expect(overQuota?.reason).toContain("desktop-ws-over");
	});

	it('prompts only once on "Allow once" when a relative ../ cwd matches a write target in agent_browser', async () => {
		const toolCall = loadToolCallHandler();
		const canonicalOutside = resolveCanonicalPath(outsideDir);
		const canonicalTmpdir = resolveCanonicalPath(os.tmpdir());

		for (const [cwd, expectedPath] of [["../outside", canonicalOutside], ["../..", canonicalTmpdir]]) {
			const prompts: string[] = [];
			const res = await toolCall(
				{ toolName: "agent_browser", input: { argv: ["--profile", ".", "open", "https://example.com"], cwd } },
				makeCtx({ hasUI: true, prompts, choice: "Allow once" }),
			);
			expect(res, cwd).toBeUndefined();
			expect(prompts, cwd).toEqual([`Allow write outside workspace (${expectedPath})?`]);
		}
	});
});
