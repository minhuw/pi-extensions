/**
 * worktree.ts — Git worktree isolation for agents.
 *
 * Creates a temporary git worktree so the agent works on an isolated copy of the repo.
 * On completion, if no changes were made, the worktree is cleaned up.
 * If changes exist, a branch is created and returned in the result.
 *
 * Every git call goes through `pi.exec` (async) rather than `execFileSync`: a
 * worktree copy can take seconds, and a session that spawns several isolated
 * agents at once would otherwise serialize them all on the TUI's event loop.
 */

import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export interface WorktreeInfo {
  /** Absolute path to the worktree directory (the copied repo's root). */
  path: string;
  /** Branch name created for this worktree (if changes exist). */
  branch: string;
  /** Commit SHA that the worktree was created from. */
  baseSha: string;
  /** A pinned run also verifies the preserved commit against its baseline. */
  pinned?: true;
  /**
   * Where the agent should work inside the worktree: the equivalent of the
   * cwd the worktree was created from. Equals `path` when that cwd was the
   * repo root; points at the copied subdirectory when it was deeper (e.g. a
   * monorepo package), so the requested scoping survives isolation.
   */
  workPath: string;
}

/**
 * Project-wide switch for worktree isolation (`worktreeIsolation` in
 * subagents.json). Default `true` — unchanged behaviour.
 *
 * The `"off"` isolation value gives a model a legal way to decline a worktree,
 * but it still depends on the model choosing it. This is the deterministic half
 * of the same fix: on a large repo where every worktree costs real time and
 * disk (#184), turning it off means no caller can create one, whatever it
 * passes.
 */
let worktreeIsolationEnabled = true;

export function setWorktreeIsolationEnabled(enabled: boolean): void {
  worktreeIsolationEnabled = enabled;
}

export function isWorktreeIsolationEnabled(): boolean {
  return worktreeIsolationEnabled;
}

export interface WorktreeCleanupResult {
  /**
   * Whether changes were found in the worktree. `true` whenever `error` is set:
   * a failed preservation cannot prove the agent changed nothing.
   */
  hasChanges: boolean;
  /** Branch name if changes were committed. */
  branch?: string;
  /** Verified branch tip for a pinned worktree. */
  commit?: string;
  /** Worktree path; when `error` is set, the worktree is still on disk here. */
  path?: string;
  /**
   * Set when preserving the agent's work failed (a git step threw). The
   * worktree is kept, unremoved, at `path`, and no branch is reported.
   */
  error?: string;
}

/**
 * Run git and return its trimmed stdout, throwing on failure so callers keep
 * the try/catch control flow `execFileSync` gave them.
 *
 * `pi.exec` never rejects — it reports failure in the result — and a command
 * killed by its timeout comes back as `killed` with an exit code of 0, so both
 * have to be checked to reproduce `execFileSync`'s "throws on anything but a
 * clean exit".
 */
async function git(pi: ExtensionAPI, cwd: string, args: string[], timeout: number): Promise<string> {
  const result = await pi.exec("git", args, { cwd, timeout });
  if (result.killed || result.code !== 0) {
    throw new Error(result.stderr.trim() || `git ${args.join(" ")} failed (exit ${result.code})`);
  }
  return result.stdout.trim();
}

/**
 * Create a temporary git worktree for an agent.
 * Ordinary spawns receive undefined on failure. A pinned spawn must start at
 * the exact full HEAD supplied by the caller or fail before the agent runs.
 */
export async function createWorktree(
  pi: ExtensionAPI,
  cwd: string,
  agentId: string,
  pinnedBaseSha?: string,
): Promise<WorktreeInfo | undefined> {
  if (pinnedBaseSha !== undefined && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(pinnedBaseSha)) {
    throw new Error("Foreman Arena requires the full Git HEAD hash as baseSha.");
  }
  // Verify we're in a git repo with at least one commit (HEAD must exist)
  let baseSha: string;
  let subdir: string;
  try {
    await git(pi, cwd, ["rev-parse", "--is-inside-work-tree"], 5000);
    baseSha = await git(pi, cwd, ["rev-parse", "HEAD"], 5000);
    if (pinnedBaseSha !== undefined && baseSha !== pinnedBaseSha) {
      throw new Error("Foreman Arena baseSha no longer matches Git HEAD.");
    }
    // Where cwd sits inside the repo ("" at the root): the agent must work at
    // the same subdirectory inside the copy, or a monorepo-package cwd would
    // silently widen to the whole repo. realpath both sides — git emits
    // resolved paths while cwd may arrive through a symlink (macOS /tmp).
    const topLevel = await git(pi, cwd, ["rev-parse", "--show-toplevel"], 5000);
    subdir = relative(realpathSync(topLevel), realpathSync(cwd));
    if (pinnedBaseSha !== undefined && (isAbsolute(subdir) || subdir === ".." || subdir.startsWith(`..${sep}`))) {
      throw new Error("Foreman Arena requires a working directory inside the pinned repository.");
    }
  } catch (err) {
    if (pinnedBaseSha !== undefined) throw err;
    return undefined;
  }

  const branch = `pi-agent-${agentId}`;
  const suffix = randomUUID().slice(0, 8);
  const worktreePath = join(tmpdir(), `pi-agent-${agentId}-${suffix}`);

  try {
    // HEAD can move while a sibling is starting. Resolve a pin only once.
    const args = ["worktree", "add", "--detach", worktreePath, pinnedBaseSha ?? "HEAD"];
    if (pinnedBaseSha !== undefined) args.unshift("--no-replace-objects");
    await git(pi, cwd, args, 30000);
  } catch (err) {
    if (pinnedBaseSha !== undefined) throw err;
    return undefined;
  }
  const workPath = subdir ? join(worktreePath, subdir) : worktreePath;
  const worktree: WorktreeInfo = { path: worktreePath, branch, baseSha, workPath };
  if (pinnedBaseSha !== undefined) {
    try {
      // A missing package directory or a symlink back out of the checkout
      // must never redirect the child's tools into the original project.
      const root = realpathSync(worktreePath);
      if (relative(root, realpathSync(workPath)) !== subdir
        || realpathSync(await git(pi, workPath, ["rev-parse", "--show-toplevel"], 5000)) !== root
        || await git(pi, workPath, ["rev-parse", "--verify", "HEAD^{commit}"], 5000) !== pinnedBaseSha) {
        throw new Error("Foreman Arena worktree does not match the pinned checkout.");
      }
      worktree.pinned = true;
    } catch (err) {
      await removeWorktree(pi, cwd, worktreePath);
      throw err;
    }
  }
  return worktree;
}

/**
 * Clean up a worktree after agent completion.
 * - If no changes: remove worktree entirely.
 * - If changes exist: create a branch, commit changes, return branch info.
 * - If any git step fails: keep the worktree and return `error` with its path.
 */
export async function cleanupWorktree(
  pi: ExtensionAPI,
  cwd: string,
  worktree: WorktreeInfo,
  agentDescription: string,
): Promise<WorktreeCleanupResult> {
  if (!existsSync(worktree.path)) {
    if (worktree.pinned) return { hasChanges: true, path: worktree.path, error: "Pinned worktree disappeared." };
    return { hasChanges: false };
  }

  // Any failure below leaves the worktree on disk: removing it before a branch
  // holds its commit would destroy the agent's work.
  try {
    // Check for uncommitted changes in the worktree
    const status = await git(pi, worktree.path, ["status", "--porcelain"], 10000);

    if (status) {
      // Changes exist — stage, commit, and create a branch
      await git(pi, worktree.path, ["add", "-A"], 10000);
      // Truncate description for commit message (no shell sanitization needed — pi.exec uses argv)
      const safeDesc = agentDescription.slice(0, 200);
      const commitMsg = `pi-agent: ${safeDesc}`;
      await git(pi, worktree.path, ["commit", "--no-verify", "--no-gpg-sign", "-m", commitMsg], 10000);
    } else {
      const currentSha = await git(pi, worktree.path, ["rev-parse", "HEAD"], 5000);

      if (currentSha === worktree.baseSha) {
        // No changes — remove worktree
        await removeWorktree(pi, cwd, worktree.path);
        return { hasChanges: false };
      }
    }

    const head = await git(pi, worktree.path, ["rev-parse", "HEAD"], 5000);
    if (worktree.pinned) {
      await git(pi, worktree.path, ["--no-replace-objects", "merge-base", "--is-ancestor", worktree.baseSha, head], 5000);
      // A worker can make an empty commit or revert its own edits.
      const tree = (sha: string) => git(pi, worktree.path, ["--no-replace-objects", "rev-parse", "--verify", `${sha}^{tree}`], 5000);
      if (await tree(worktree.baseSha) === await tree(head)) {
        await removeWorktree(pi, cwd, worktree.path);
        return { hasChanges: false };
      }
    }

    // Create a branch pointing to the worktree's HEAD.
    // If the branch already exists, append a suffix to avoid overwriting previous work.
    let branchName = worktree.branch;
    try {
      await git(pi, worktree.path, ["branch", branchName], 5000);
    } catch {
      // Branch already exists — use a unique suffix
      branchName = `${worktree.branch}-${Date.now()}`;
      await git(pi, worktree.path, ["branch", branchName], 5000);
    }
    const branchSha = await git(pi, worktree.pinned ? cwd : worktree.path, ["rev-parse", "--verify", `refs/heads/${branchName}^{commit}`], 5000);
    if (branchSha !== head) {
      throw new Error(`branch ${branchName} points at ${branchSha}, not the worktree's commit ${head}`);
    }
    // Update branch name in worktree info for the caller
    worktree.branch = branchName;

    // Remove the worktree (branch persists in main repo)
    await removeWorktree(pi, cwd, worktree.path);

    return {
      hasChanges: true,
      branch: worktree.branch,
      ...(worktree.pinned && { commit: branchSha }),
      path: worktree.path,
    };
  } catch (err) {
    return {
      hasChanges: true,
      path: worktree.path,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Force-remove a worktree.
 */
async function removeWorktree(pi: ExtensionAPI, cwd: string, worktreePath: string): Promise<void> {
  try {
    await git(pi, cwd, ["worktree", "remove", "--force", worktreePath], 10000);
  } catch {
    // If git worktree remove fails, try pruning
    try {
      await git(pi, cwd, ["worktree", "prune"], 5000);
    } catch { /* ignore */ }
  }
}

/**
 * Prune any orphaned worktrees (crash recovery).
 */
export async function pruneWorktrees(pi: ExtensionAPI, cwd: string): Promise<void> {
  try {
    await git(pi, cwd, ["worktree", "prune"], 5000);
  } catch { /* ignore */ }
}
