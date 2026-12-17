# Workspace

Workspace keeps agent file writes inside the current project (`<cwd>`), gives side checkouts and scratch directories a predictable home under `<cwd>/.pi/workspaces/<name>`, and guards against unapproved writes to `~/projects` or other directories outside the project.

The collection loads this extension automatically; use `/reload` after installing or updating it.

```text
/workspace                            list project workspaces, safety states, and allowed external paths
/workspace list                       list project workspaces, safety states, and allowed external paths
/workspace gc [--dry-run] [--yes] [--all]   preview or clean up workspaces
/workspace recover                    list local copies and optionally discard a selected copy
/workspace recover <id>               restore local files into a new pinned workspace
/workspace allow <path>               allow writes to an external path for this project
/workspace deny <path>                revoke an allowed external path for this project
/workspace pin <name>                 pin a workspace so garbage collection never removes it
/workspace unpin <name>               unpin a workspace
```

## Project-closure model and `/tmp`

When a session starts or runs a prompt, the extension ensures `<cwd>/.pi/workspaces/` exists with a local `<cwd>/.pi/workspaces/.gitignore` containing `*`. Every side workspace under `<cwd>/.pi/workspaces/<name>` is ignored by Git automatically without creating or modifying `<cwd>/.gitignore`.

At `before_agent_start`, the extension adds a `<workspace>` system prompt section instructing the model to:

- keep project file writes inside `<cwd>`,
- place side git clones, linked worktrees, and isolated experiments under `<cwd>/.pi/workspaces/<name>` (or create them with the `workspace` tool),
- use `/tmp` for ephemeral temporary files, and
- never create or modify directories in `~/projects` or other paths outside `<cwd>` without explicit user approval.

Touching any path under `<cwd>/.pi/workspaces/<name>` through `write`, `edit`, or `bash` (other than deleting it with `rm` or `rmdir`) automatically ensures `<cwd>/.pi/workspaces/.gitignore` (`*`) exists and registers `<name>` in `<cwd>/.pi/workspaces/.registry.json` for the calling session, subject to the [per-session quota](#lifecycle-quota-release-sweep-and-telemetry). A first path segment that is not a valid workspace name (such as an unexpanded glob) registers nothing.

## External path confirmation

The extension inspects `write`, `edit`, mutating `bash` tool calls (`mkdir`, `touch`, `rm`, `rmdir`, `cp`, `mv`, `ln`, `install`, `tee`, `dd of=`, `tar -C`/`-cf`, `unzip -d`, `git clone`, `git init`, `git worktree add`, `cargo new`/`init`, `npm`/`pnpm`/`yarn` `--prefix`/`-C`/`--dir`/`--cwd`, `cd <dir> && ...`, and shell output redirections `>`, `>>`, `>|`, `&>`, `&>>`, and `<>`), `process_start` shell commands and optional `cwd`, `agent_browser` optional `cwd`, write flags (`--profile <path>`/`--profile=<path>`, `--download-path <path>`/`--download-path=<path>`), and file-writing subcommands (`screenshot <path>`, `pdf <path>`, `trace start`/`stop <path>`, `state save <path>`, `download [ref] <path>`, `record start <path>`), and `agent_desktop` write flags (`--screenshot <path>`/`--screenshot=<path>`, `--trace <path>`/`--trace=<path>`) and file-writing subcommands (`screenshot <path>`, `trace export [--out <path>|--out=<path>]`, resolving relative targets and omitted `--out` against optional `cwd`; read-only `agent_desktop` calls and bare `screenshot` without an output path are not blocked even with an external `cwd`).

All candidate paths are canonicalized before evaluation:

- A leading `~` is expanded in a `write` or `edit` `path`; `$HOME` and `${HOME}` are not.
- A word of a `bash` command is read the way bash reads it, and the result is final: it is resolved as written and never expanded again.
  - `$HOME` and `${HOME}` become the home directory, bare or inside double quotes: `$HOME/f`, `"${HOME}/f"`.
  - `~` becomes the home directory when it starts the word, nothing quotes it, and `/` or the end of the word follows: `~`, `~/f`. The same holds right after the first `=` of a word whose text before that `=` is a variable name: `dd of=~/f`, but not `--out=~/f`.
  - A quoted or escaped `~`, `$HOME`, or space is literal, and nothing is trimmed: `'~/f'`, `"~/f"`, and `\~/f` name a file in a directory named `~` under `<cwd>`, `'$HOME/f'` and `\$HOME/f` a file in a directory named `$HOME`, and `' f'` a file whose name starts with a space. Quote characters inside quotes stay: `"'q'"` is `'q'`.
  - Every other expansion keeps its source text; see [Limits](#limits).
- A `write` or `edit` `path` is first normalized the way Pi's file tools resolve it: Unicode spaces become plain spaces, one leading `@` is dropped, and a `file://` URL becomes its filesystem path, so `@/x/f` and `file:///x/f` are judged as `/x/f`. A `file://` URL that names no local file is blocked. After that normalization the path is taken literally, with no trimming, quote stripping, or `$HOME` expansion, as in Pi: `$HOME/f` is a file in a directory named `$HOME` under `<cwd>`, and ` f` is a file whose name starts with a space. Words in `bash` commands keep `@` and `file:` literal.
- Symlinks are resolved through the deepest existing ancestor on disk, so a symlink inside `<cwd>` that points outside `<cwd>` is evaluated by its real external target. A link's target text is read literally, as the OS reads it.
- Writes inside `<cwd>` (including `<cwd>/.pi/workspaces/<name>`), the repository's git common directory, `/tmp` (and `os.tmpdir()`), and paths in the session or project allowlist succeed without prompting, subject to the [guard state protections](#guard-state-files).

When a tool call targets an unapproved path outside `<cwd>` and `/tmp`:

- **Interactive top-level sessions (`hasUI: true`):** Pi prompts with `ctx.ui.select`:
  - `Allow once` — permits this single tool call only.
  - `Allow for this session` — permits exactly the path the prompt shows for the rest of the current session and any child sessions it spawns.
  - `Allow for this project` — records exactly the path the prompt shows in `<cwd>/.pi/workspaces/policy.json` (`allowedPaths`) and permits it across sessions for this project.
  - `Deny` — blocks the tool call and directs the model to `<cwd>/.pi/workspaces/<name>` or `/tmp`.

  The prompt title, `Allow write outside workspace (<path>)?`, names the canonical path, and `Allow for this session` and `Allow for this project` cover that path only, never its parent directory: after `~/notes/a.txt` is allowed, a later write to `~/notes/a.txt` does not prompt and a write to `~/notes/b.txt` prompts again. When the path shown is a directory (for example the target of `mkdir` or `cp`), allowing it allows everything under it. To allow a directory when the prompt shows a file, run `/workspace allow <dir>`. The approval is stored and matched as the exact path the prompt shows, with no trimming, quote stripping, or `~` / `$HOME` expansion, and `allowedPaths` entries in `policy.json` are absolute paths taken as written (a hand-written `~/x` or `$HOME/x` entry is not expanded; use `/workspace allow <path>` to expand `~` or `$HOME` before saving).
- **Child sessions and non-interactive sessions (`print`, `json`):** While any top-level session is open, the extension registers itself in `globalThis[Symbol.for("pi-extensions.child-session-hooks")]` and removes the hook when all sessions shut down. Child sessions (including sessions carrying a `pi-extensions.session-link` entry) inherit the active session and project allowlists, and immediately block unapproved external writes without prompting.

### Guard state files

The extension manages `policy.json` (project policy), `.registry.json` (workspace registry), and the entire `.recovery/` tree under `<cwd>/.pi/workspaces/`. The guard blocks writes to these paths through `write`, `edit`, `bash`, `process_start`, `agent_browser`, and `agent_desktop` without prompting, including in child and non-interactive sessions. It compares canonical paths without regard to case, including paths reached through `..` or symlinks. Session and project allowlists cannot override the block.

For `bash` and `process_start`, the guard also blocks recognized destructive operations on ancestors, including `rm`, `rmdir`, and `mv` that would remove or move a parent directory (`rm -rf .pi/workspaces`, `mv .pi .pi-old`). It checks write targets and redirections even on read-only commands (`cat a > .pi/workspaces/policy.json`). Two further rules apply to commands outside the read-only list below.

1. **Block commands that name a protected path.** Examples include `sed -i s/a/b/ .pi/workspaces/policy.json`, `truncate -s 0 .pi/workspaces/.registry.json`, and `python3 tool.py --out=.pi/workspaces/.recovery/copy`.
2. **Block a same-named entry dropped into the directory.** One word resolves to `<cwd>/.pi/workspaces` itself and another has the basename `policy.json`, `.registry.json`, or `.recovery`, as in `cp /tmp/policy.json .pi/workspaces/` or `install -t .pi/workspaces /tmp/.registry.json`.

The read-only list is exactly `cat`, `head`, `tail`, `wc`, `ls`, `stat`, `test`, `[`, `diff`, `cmp`, `jq`, and `grep`. The verb is the command name after leading `KEY=VALUE` assignments and `sudo`, `env`, `command`, `nohup`, `nice`, and `timeout` wrappers (including their option flags and `env -C`/`--chdir` or `sudo -D`/`--chdir` directory shifts). The guard tracks `cd` and `pushd` into `.recovery/` as directory changes. Other unlisted verbs that name a protected path are blocked, even when they would only read the file or pass its name to another machine (`ssh host rm .pi/workspaces/policy.json`), so `echo .pi/workspaces/policy.json | xargs truncate -s 0` is blocked at `echo`. A word resolves the way a write target does: read as bash reads it, against the working directory after `cd` and `pushd`, with symlinks followed, ignoring letter case. It resolves as itself and, when it contains `=`, also as the text after its first `=` (`--file=PATH`, `of=PATH`). For these two rules only, that text is also read with a leading `~` or `~/` as the home directory whatever precedes the `=`: bash passes `--out=~/f` on unchanged, and the program may expand the `~` itself. Either reading blocks. The rules apply to the same commands the write guard walks: subshells, pipelines, command substitutions, and heredocs read by a local shell.

Reading with a listed verb (`cat .pi/workspaces/policy.json > policy-copy.json`, `jq . .pi/workspaces/policy.json`, `ls -la .pi/workspaces`), work inside a workspace (`cp /tmp/policy.json .pi/workspaces/side/`, `rm -rf .pi/workspaces/side`), and a same-named file elsewhere (`sed -i s/a/b/ policy.json` in the project root) stay allowed without a prompt.

### Shell output

For `bash` and `process_start`, output redirections, `tee`, and `dd of=` skip the external write prompt for these exact shell words only.

- `/dev/stdout`, `/dev/stderr`, `/dev/fd/1`, and `/dev/fd/2` name standard output or error.
- `/dev/null`, `/dev/zero`, and `/dev/tty` qualify only when verified as the corresponding character device on Linux or macOS.

Each destination is checked separately. In `tee /dev/stderr ../outside/result.txt`, the file still needs approval if outside the allowed paths. Protected paths take precedence. Other descriptors and devices, unverified device nodes, ordinary `write` and `edit` calls, and operations such as deleting, replacing, renaming, or creating directories still use normal path checks. No `/dev` permission is saved for stream output.

Read-only input, descriptor duplication or closure (`2>&1`, `>&-`), and Bash network redirections (`/dev/tcp/...`, `/dev/udp/...`) do not count as file writes. The OS may still refuse to reopen a pipe or provide a terminal. Use `>&2` to send output directly to standard error.

### Limits

The `write` and `edit` guards check every call against its canonicalized `path`. The shell guard for `bash` and `process_start` uses best-effort static checks and provides no sandbox. It parses the command with [`unbash`](https://github.com/webpro-nl/unbash) and inspects every simple command, including those in `if`/`for`/`while`/`case` bodies, subshells, and command and process substitutions. It tracks `cd` (scoped to subshells and pipeline stages), unwraps leading `KEY=VALUE` assignments and `sudo`, `env`, `command`, `nohup`, `nice`, and `timeout` wrappers (including their option flags and `env -C`/`--chdir` or `sudo -D`/`--chdir` directory shifts), and expands only `~`, `$HOME`, and `${HOME}` where bash does. Remote commands are not local writes: `ssh host mkdir /x`, quoted or escaped `>` (`ssh host echo hi \> /x`), and heredoc bodies (`ssh host <<EOF`, `cat > run.sh <<EOF`) are skipped; only the local side, such as `ssh host cmd > /x/log`, is checked. A heredoc or here-string is inspected as commands only when a local shell (`sh`, `bash`, `zsh`, `dash`, `ksh`) in the same pipeline reads it (`bash <<EOF`, `cat <<EOF | sh`); in a heredoc body with an unquoted delimiter, `$HOME` and `${HOME}` are expanded first, whatever quotes surround them there, as bash does. It does not run or evaluate the shell, so writes like these are not caught:

- interpreters and nested shells: `python -c "open('/x/f','w')"`, `node -e ...`, `bash -c "touch /x/f"`;
- in-place editors and unlisted writers: `sed -i`, `perl -i`, `rsync`, `curl -o`, `wget -O`, `find -delete`, `chmod`, `npm install -g`;
- shell expansion the guard does not model, which keeps its source text: variables other than `HOME` (`D=/x; touch $D/f`), `${HOME...}` forms with an operator, prefix, or index (`touch ${HOME:-/x}/f`), `~user` (`touch ~root/f`), `~+` and `~-`, a `~` after `+=` or a `:` (`X+=~/b`, `X=/a:~/b`), globs, brace lists (`touch {/x,a}/f`), quoted command substitution (`touch "$(dirname /x/a)/f"`), and backtick verbs;
- `\u` and `\U` escapes in `$'...'` on a bash older than 4.2, such as the macOS `/bin/bash`: the guard decodes them, and that bash keeps them as written (`touch $'a\u002fb/../../x/f'`);
- indirection and unlisted wrappers: `echo /x/f | xargs rm`, `eval "touch /x/f"`, or other command wrappers outside the unwrapped set above;
- indirect changes to [protected paths](#guard-state-files) that static checks miss, including globs (`rm .pi/workspaces/*.json`), variables (`f=.pi/workspaces/policy.json; rm $f`), or paths computed inside an interpreter.

Other tools are not inspected.

## The `workspace` tool

The model can manage side workspaces directly with the `workspace` tool:

```ts
workspace({
  action: "create",
  name: "exp-parser",
  purpose: "test parser refactor on a clean worktree",
  ttlHours: 24
})
```

| Parameter | Accepts |
| --- | --- |
| `action` | `"create"`, `"list"`, `"pin"`, `"unpin"`, or `"release"`. |
| `name` | Required for `"create"`, `"pin"`, `"unpin"`, and `"release"`. Single directory name (1–120 characters, not starting with `.`, not `policy.json`, no path separators, `..`, or glob characters `* ? [ ] { }`). |
| `purpose` | Optional short description (up to 500 characters) recorded with `"create"`. |
| `ttlHours` | Optional retention window in hours (`>= 0`) after the owning session closes or the workspace is last accessed. |

The `workspace` tool marks a workspace for [managed cleanup](#managed-cleanup-and-recovery) only when `"create"` makes a **new directory**. The retention window for that directory defaults to 24 hours. An explicit `ttlHours` takes precedence over the project's `defaultTtlMs` in `policy.json`, and either setting accepts `0` for no waiting period. Automatic registration and `"create"` on an existing directory never upgrade it to managed cleanup. A replacement directory cannot inherit eligibility by name. Older records keep their retention settings.

`"release"` ends the caller's lease and skips its waiting period. It applies the same automatic cleanup rules as GC and reports the outcome. It cannot override a pin, another active owner, a Git worktree lock, or a failed safety check.

Metadata for each workspace is stored in `<cwd>/.pi/workspaces/.registry.json` (which also holds `lastSweepAt`), and projects that create workspaces are indexed in `<agentDir>/workspaces-index.json` so `/workspace gc --all` can find them across repositories.

## Lifecycle: quota, release, sweep, and telemetry

The limits are `WORKSPACE_LIMITS` in `registry.ts`: `maxHeldPerSession` 3, `sweepIntervalMs` 6 hours, and `reviewNoticeThreshold` 10.

- **Lease.** Every registration (the `workspace` tool's `"create"` and the guard's automatic registration) records the session id and `process.pid`. A workspace is `ACTIVE` while its session is open in this process, or while its `pid` is another live process. This process's own pid counts only through its open sessions. `/reload` keeps the session open: its workspaces are neither closed nor collected.
- **Ownership.** Touching a workspace that another live session holds (open in this process, or recorded with another live process's pid) updates only its `lastAccessedAt`: the owner stays, and the toucher's quota is unaffected. Ownership moves to the toucher only when the workspace is released or its owner is gone.
- **Quota.** A session holds a workspace it owns that is neither released nor pinned. A call that would make a session hold more than `maxHeldPerSession` fails: `"create"` throws, and the guard blocks the `write`, `edit`, or `bash` call before any approval prompt. The error lists the held workspaces and asks to release or pin one first. Touching a workspace the session already holds never counts; child sessions have their own quota.
- **Removal is not a touch.** A target only `rm` or `rmdir` names neither registers a workspace nor counts toward the quota, so a session at its limit can still `rm -rf .pi/workspaces/<name>`. The external-path checks and [guard state protections](#guard-state-files) still apply to it.
- **Sweep.** At `session_start` of a top-level `tui` or `rpc` session (not a child session or a `print`/`json` run), the extension runs `/workspace gc --yes` for the project in the background, at most once per `sweepIntervalMs` per project and once at a time per project in the process. It removes `SAFE` workspaces only. A failure is shown with an error notification. When `reviewNoticeThreshold` or more `REVIEW` workspaces remain, one notification gives their count and size and suggests `/workspace gc`. The system prompt never changes.
- **Telemetry.** Bound sessions append `pi-extensions.workspace` custom entries with `data.event`:

| `event` | Fields |
| --- | --- |
| `create` | `name`, `source` (`"tool"` or `"guard"`), `held` (count after), `projectTotal`; only when the session starts holding the workspace. |
| `quota_refused` | `name`, `held` (names), `limit`. |
| `release` | `name`, `status`, `removed`, `reasons`, `sizeBytes`, `ageMs`. |
| `sweep` | `trigger` (`"session_start"` or `"manual"` for a non-dry-run `/workspace gc`), `removed` (names), `bytesFreed`, `counts` (`PINNED`, `ACTIVE`, `SAFE`, `REVIEW`), `durationMs`. |
| `session_end` | `reason` (the `session_shutdown` reason), `held` (names the session still holds). |

## Safety states and garbage collection

Workspace inspection classifies each `<cwd>/.pi/workspaces/<name>` directory into one of four states before garbage collection:

| State | Meaning | GC behavior |
| --- | --- | --- |
| `PINNED` | Pinned via `/workspace pin <name>`, the `workspace` tool, interactive GC review, or recovery. | Always kept. |
| `ACTIVE` | Owned by a currently active session, another running pi process (`pid`), or still within its configured `ttlMs` retention window (and not explicitly `release`d). | Always kept. |
| `SAFE` | Empty directory, clean clone with all commits pushed, clean linked worktree with commits reachable from other refs, or a workspace eligible for [managed cleanup](#managed-cleanup-and-recovery). | Removed automatically after saving any files marked for recovery. |
| `REVIEW` | Tracked changes, conflicts, stashes, a clone without a remote, unpushed or unmerged commits, other local files outside managed cleanup, or a blocked safety check. | Kept by default. For known content risks, interactive GC offers `Keep for now`, `Pin permanently`, or `Remove anyway`. |

GC rechecks ownership, pins, retention, directory identity, contents, and Git state before removal. A Git worktree lock, a corrupt registry, an incomplete inspection, or a change during review or copying stops removal. Neither `Remove anyway` nor `--yes` overrides these checks. The registry lock cannot prevent external programs from writing.

Only Git removes a linked worktree, via `git worktree remove`. A failure is reported and the registration is kept. GC never falls back to recursive deletion or runs `git worktree prune`.

A symbolic link under `<cwd>/.pi/workspaces/` is not a workspace, whether it points outside the project, elsewhere inside it, or at another workspace. `/workspace list` and `/workspace gc` skip it, a registry entry for it is dropped, and garbage collection removes neither the link nor its target. Garbage collection removes only an entry directly under `<cwd>/.pi/workspaces/` that is not a symbolic link: a `path` in `.registry.json` cannot redirect it anywhere else, and `/workspace gc` fails with an error when a workspace turns into a link while its review prompt is open.

### Managed cleanup and recovery

The `workspace` tool's `"release"` action, manual GC, and the startup sweep use the same rules. Older and automatically registered directories still need review for untracked, ignored, or ordinary non-Git files. Two rules apply to local files in a [managed workspace](#the-workspace-tool) that passes the Git and safety checks.

- **Permanently discard** only eligible artifact directories at the Git root. `node_modules/` requires a tracked `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, or `bun.lockb`. `target/` requires a tracked `Cargo.toml`. Git must ignore the entire directory. It must be a real directory with no tracked files, nested repositories, or mount points. Cleanup does not follow links inside it. **Files you put there by hand are also lost.**
- **Save for recovery** all other untracked or ignored regular files, including `.env`, databases, and files under `outputs/` or `dist/`. This also covers ordinary files in a non-Git scratch workspace. Unsupported links or special files, submodules, nested repositories, and uncertain layouts require review.

Cleanup verifies the saved files before removing the source and reports a recovery ID. If copying or verification fails, the source stays in place. If removal fails, the verified copy and source registration remain. The preview separates permanent discards from files to save. GC reports the estimated logical size of removed workspaces separately from bytes retained in recovery. Saving all the files from a scratch workspace may free no disk space.

Each project keeps copies in a private, Git-ignored `<cwd>/.pi/workspaces/.recovery/<id>/` directory. Copies contain local files only and can include sensitive data. They provide neither a Git backup nor secure secret storage. They do not count against the workspace quota or expire automatically.

## `/workspace` subcommands

- `/workspace` or `/workspace list` — synchronize `<cwd>/.pi/workspaces/` with `.registry.json` and display each workspace's safety state (`PINNED`, `ACTIVE`, `SAFE`, `REVIEW`), reasons, byte size, purpose, and path, along with any allowed external paths.
- `/workspace gc [--dry-run | --yes | --all]` — garbage-collect workspaces:
  - `--dry-run` previews actions, reasons, and estimated bytes to discard or save without removing workspaces.
  - `--yes` skips interactive review prompts and keeps `REVIEW`, `ACTIVE`, and `PINNED` workspaces.
  - `--all` runs garbage collection across every project listed in `<agentDir>/workspaces-index.json`, keeping recovery data in each project and pruning index entries for missing projects.
- `/workspace recover` — list copies by ID, source workspace, time, and size. In an interactive session, select a copy and confirm to permanently discard it.
- `/workspace recover <id>` — restore the saved files into a new, pinned workspace without overwriting an existing directory. The saved copy remains available.
- `/workspace allow <path>` — canonicalize `<path>` and add it to `<cwd>/.pi/workspaces/policy.json` and the current session allowlist. A directory allows everything under it.
- `/workspace deny <path>` — remove `<path>` from `<cwd>/.pi/workspaces/policy.json` and active session allowlists.
- `/workspace pin <name>` — mark workspace `<name>` as `PINNED`.
- `/workspace unpin <name>` — clear the `PINNED` flag on workspace `<name>`.

## Development

```sh
npm run test:workspace
npm run typecheck
```

The offline Vitest suite covers path canonicalization, symlink escape detection, bash write target extraction, `.pi/workspaces` closure and registry persistence, `PINNED` / `ACTIVE` / `SAFE` / `REVIEW` safety classification, pid leases, ownership, the per-session quota, deletions that never register, release removal, sweep gating, telemetry entries, linked `git worktree` cleanup, symlinked `.pi/workspaces/<name>` entries that garbage collection must not follow, and real Pi session runs on the faux provider.
