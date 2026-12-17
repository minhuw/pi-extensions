# VCS

Pi uses [Jujutsu](https://docs.jj-vcs.dev/latest/) (jj) **by default in existing jj workspaces**, even those colocated with Git. This includes everyday tasks like checking status, viewing diffs and history, and committing changes.

## Usage

On the first prompt or status check, the top-level Pi session looks up the directory tree for a `.jj` directory. Both automatic discovery and `/vcs jj` check for `.jj` before `.git` at each level. Colocated Git and jj workspaces qualify. A nested plain Git repository or linked worktree stops the search without running `jj`.

Pi validates a discovered workspace with `jj root --ignore-working-copy`. It uses the same executable lookup as [Deps](../deps/README.md) and Pi’s Bash tool, which adds `<agentDir>/bin` to the front of `PATH` unless it’s already listed. Mode defaults to **off** if no workspace is found, `jj` is unavailable or validation fails. Pi caches the automatic result per working directory until reload or resume.

If Pi finds `.jj` but cannot find `jj`, it warns once and repeats the lookup on later prompts and status checks. Once `jj` appears, Pi validates the workspace once and enables guidance if validation succeeds. `/vcs off` disables this retry on the current branch.

| Command | Effect |
| --- | --- |
| `/vcs` or `/vcs status` | Show the current mode and, when enabled, the workspace root. |
| `/vcs off` | Override automatic discovery and disable jj guidance. Existing changes stay in place. |
| `/vcs jj` | Retry discovery and enable jj guidance on success, including after `/vcs off`, installing jj or initializing a workspace. |

Explicit switches follow the current Pi session branch. Use `/tree` to return to a point before a switch and restore the previous mode, including a cached automatic **off**. On reload or resume, `/vcs off` stays off and Pi rechecks an enabled workspace on the first prompt or status check.

Pi sends the workspace guidance as a hidden instruction on the first applicable prompt, updates it on the next prompt after a switch and repeats it if it falls out of context. Explicit user instructions take precedence. No hook enforces the workflow or folds changes automatically.

## Changes across turns

Pi groups edits by purpose. While a change is unfinished, Pi keeps editing the same working-copy change (`@`) across turns. A new message alone never calls for `jj new` or `jj squash`.

For example, if you ask for a `--json` flag, then its tests and docs, all three stay in `@`. An independent bug fix gets its own change.

Pi preserves your work and concurrent edits. It needs explicit authorization to rewrite unrelated history, initialize a repository, push, move bookmarks or bypass history protections.

## A review round

[`/review` and `/verify`](../quality/README.md) stay read-only. You can ask Pi to address review findings or use `/simplify` or `/deslop` to polish an existing patch.

Pi isolates these follow-up edits in a clean `@` at the top of the stack. It reuses an empty `@` or runs `jj new @` if needed.

Pi folds only verified edits that belong in the original patch. That patch must be local, mutable, unpublished and in scope. Mixed, uncertain or unverified edits stay separate. When Pi delegates edits, the parent session coordinates folds after all writers finish.

Only a fold needs an operation ID and a separate report of the increment.

1. Before folding, Pi runs focused checks, inspects `jj diff -r @` and the patch’s descendants, and records the operation ID with `jj op log -n 1`.
2. Pi targets the patch by its stable change ID. `jj squash --into <change-id> -u` keeps the destination description.
3. Pi rechecks `@` and descendants for leftovers and conflicts, then reports how to inspect both the increment and the updated patch.

[`/commit`](../commit/README.md) can finalize the series even when `@` is empty.

Ordinary jj inspection commands can snapshot pending files, even during a read-only review. `jj --ignore-working-copy diff -r @` skips that snapshot and can miss edits made since the last one.

## Inspecting a fold

For example, suppose the pre-fold operation was `4f782038061b` and feedback went into `qmnttovu` below `tkxrtkzx`. Substitute the IDs from your session.

```sh
jj --at-op 4f782038061b diff -r @   # Just this round, while the operation is retained
jj diff -r qmnttovu                 # The full updated patch
jj diff -r 'qmnttovu::tkxrtkzx'     # Both patches together
jj log -r 'qmnttovu::'              # The owner and all its descendants
```

A squash can replace `@` with an empty change and rebase descendants. Their commit IDs can change while their change IDs stay stable. Check the stack even when `jj status` is clean. An earlier patch can still have a conflict.

For recovery, find the **fold operation** in `jj op log` and inspect `jj op show -p <fold-op>`. The pre-fold ID above is for reading the round. If the fold is isolated and no intervening work would be disturbed, `jj op revert <fold-op>` can reverse that operation and restore the separate edits. Recheck the stack and `@` afterward.
