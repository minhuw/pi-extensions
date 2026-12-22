# Workspace

Workspace checks agent writes, manages side checkouts and scratch directories under `<cwd>/.pi/workspaces/<name>`, and controls the local command sandbox. The collection loads it with [Processes](../processes/README.md#command-write-protection).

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

## `/sandbox`

Command write protection is **on by default on macOS** and **opt-in on Linux** with [Bubblewrap](#linux-bubblewrap). Other platforms default to off and have no backend. Only interactive top-level sessions (TUI or RPC) accept these commands.

| Command | Effect |
| --- | --- |
| `/sandbox status` or `/sandbox` | Show the setting and its source, project root, backend, probe result, and running managed commands with their owners. |
| `/sandbox on` | Require protection for this session. If the backend is unavailable or the probe fails, Pi blocks launches and reports why. It never retries outside the sandbox. |
| `/sandbox off` | Disable OS enforcement for this session. Workspace still checks tool arguments and asks about recognized external writes. |

To change the global default, put `{"enabled":true}` or `{"enabled":false}` in `<agentDir>/sandbox.json` (normally `~/.pi/agent/sandbox.json`). Top-level sessions without a saved setting record this choice, including in print and JSON modes. An absent file selects the platform default. An invalid or unreadable file blocks launches in those sessions until you fix it and run `/reload` or choose `/sandbox on` or `/sandbox off`.

`/sandbox` leaves the global file unchanged. Saved settings survive reload and resume, even if the default changes. A fork starts with the current setting, even from an older turn, without copying session approvals. Children inherit the setting and session approvals from their active parent chain. A missing or ambiguous parent blocks launches.

Protection covers the agent's `bash` and `process_start` tools, restarts via `process_restart` or `/ps`, and their ordinary descendants. This includes other tools that call `bash` and foreground Bash in subagents and Herder steps. Running commands retain their launch permissions after a switch or revocation. Restart them to apply changes. With Workspace alone, protected Bash is blocked until you load Processes or explicitly turn protection off.

Manual shell commands (including Pi's `!`) and programs launched directly by extensions run outside this sandbox. Examples include Herder checks and Git delivery, Subagents workflow gates, and Selfdrive's host commands. `write`, `edit`, `agent_browser`, and `agent_desktop` have separate [argument checks](#tool-argument-checks).

### Where protected commands can write

- The directory where Pi started (`<cwd>`). Starting at a Git checkout root also allows writes to verified Git metadata, including shared refs, configuration and hooks. Linked worktree `.git` pointer files stay read-only. Within Git's `herder/` directory only the current verified worktree is writable.
- Side workspaces owned by this session or its active ancestors in this project's `.pi/workspaces/`. The rest of that directory stays read-only, including the registry, policy, and recovery copies. Pinning a workspace grants no access.
- `/tmp` and, on macOS, the verified user temp directory. These are **shared**. Scripts can reach neighboring files there even when a direct `../` write would prompt. Changing `TMPDIR` adds no permission.
- [Approved external paths](#external-path-confirmation). Changing directories grants no write access. For an external build cache, approve just that directory (for example, `/workspace allow ~/.cache/pika-target`) or put it inside the project.

**Starting below a Git root.** Protected commands can write in the starting directory, but the rest of the checkout and its Git metadata stay read-only, even under `/tmp`. Commands such as `git commit` can fail on `index.lock`.

For checkout-wide writes, start Pi at the checkout root or approve that exact directory with protection on. For example, if Pi starts in `/src/app/web`, run `/workspace allow /src/app` to open the `/src/app` checkout and its Git metadata. Approving `/src`, a sibling, or `.git` alone cannot lift this restriction. Workspace state and linked worktree pointers stay protected. Approving a separate checkout directory covers its files and leaves unrelated Git metadata read-only.

**Submodules and separate Git directories.** A submodule's own Git metadata is writable from its root because `core.worktree` in that metadata names the checkout; this opens nothing else in the superproject's `.git`. Metadata that does not name the checkout, as after `git init --separate-git-dir`, stays read-only, so `git commit` fails there until you run `git config core.worktree <checkout>` in your own terminal.

### Linux Bubblewrap

Run `/sandbox status` to test Bubblewrap before opting in with `/sandbox on`. Pi requires a regular executable at `/usr/bin/bwrap` without setuid or setgid. The probe fails if the host or container blocks unprivileged user namespaces, PID namespaces or bind mounts. Pi never raises privileges or changes host settings.

Bubblewrap mounts the host filesystem read-only and reopens writable paths at launch. It supplies a minimal `/dev` instead of the host device tree. Do not assume GPU or CUDA access. Each launch has its own PID namespace but shares the host network. See [process signals and shutdown](../processes/README.md#lifecycle).

Bubblewrap can mount only existing paths. An exact file approval permits in-place writes. It cannot create a missing file or replace the file with a temporary one. If a nested `.pi/workspaces/` or `<git-common-dir>/herder/` is absent at launch, it gets no separate read-only mount. Workspace still blocks recognized writes there, but scripts can create the directory under a writable parent. Restart running commands after these directories are initialized.

### Limits of protection

The sandbox limits accidental writes. Commands can still read secrets and use the network. Host services and inherited writable file descriptors can allow writes elsewhere. Run only trusted code.

On macOS, Processes uses `/usr/bin/sandbox-exec` and sets `CLANG_MODULE_CACHE_PATH` to a temporary cache only when unset. The write profile leaves normal process visibility and signal permissions in place. Nested macOS sandboxes are unsupported, so tools that start their own sandbox can fail.

For macOS compatibility, only the verified setuid system binary at `/bin/ps` runs outside the profile. Its caller, shell redirections and other pipeline commands stay protected. Pseudo-terminal data writes are allowed on `/dev/ptmx` and `/dev/ttys` followed by exactly three digits, which can include other terminals.

## External path confirmation

Use `/workspace allow <path>` to approve a path for this project and `/workspace deny <path>` to revoke it. `/workspace list` shows allowed paths. These commands are separate from `/sandbox`.

In an interactive root session, recognized external writes offer `Allow for this session`, `Allow for this project`, or `Deny`. Session approvals last until reload or session close. Project approvals persist in `.pi/workspaces/policy.json`. **Protected shell commands and restarts have no `Allow once`.** Use `write` or `edit` for a single approved write.

Child and non-interactive sessions block unapproved writes without prompting. A script that computes its own path can also hit a permission error without a prompt. Approve the path before retrying.

With the sandbox on, approve the real path. A file approval such as `/workspace allow ~/notes/a.txt` covers only a regular file with that name in its original directory. Hard links and symbolic links are excluded. Programs that save via a neighboring temporary file may fail. Approving `~/notes` covers the whole directory tree. Replacing the directory invalidates its approval.

If only the last component is missing, `/workspace allow` offers to create and approve a directory. On macOS you can also approve a future regular file. On Linux, use `write` with `Allow once` to create the file before approving it for in-place updates.

With protection on, a worker or Herder step in a linked worktree inherits the active parent's project approvals for files and directories. Workspace verifies that both sessions started at checkout roots sharing the same Git common directory. Inheritance stops at a different repository or a subdirectory. Approvals stay in the parent project. Run `/workspace deny <path>` in the parent to revoke one for subsequent child launches.

Older `allowedPaths` entries and approvals made while protection is off are ignored while it is on. Check `/sandbox status` and confirm any needed project paths again with `/workspace allow <path>`.

### Tool argument checks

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
- The guard normally allows the project, verified Git directories, temporary files and approved paths, subject to [workspace ownership](#lifecycle-quota-release-sweep-and-telemetry) and [guard state protections](#guard-state-files). With the sandbox off, the shell uses these checks alone and the prompt also offers `Allow once`.

### Guard state files

The extension manages `policy.json` (project policy), `.registry.json` (workspace registry), and the entire `.recovery/` tree under `<cwd>/.pi/workspaces/`. The guard blocks writes to these paths through `write`, `edit`, `bash`, `process_start`, `agent_browser`, and `agent_desktop` without prompting, including in child and non-interactive sessions. It compares canonical paths without regard to case, including paths reached through `..` or symlinks. Session and project allowlists cannot override the block.

For `bash` and `process_start`, the guard also blocks recognized destructive operations on ancestors, including `rm`, `rmdir`, and `mv` that would remove or move a parent directory (`rm -rf .pi/workspaces`, `mv .pi .pi-old`). It checks write targets and redirections even on read-only commands (`cat a > .pi/workspaces/policy.json`). Two further rules apply to commands outside the read-only list below.

1. **Block commands that name a protected path.** Examples include `sed -i s/a/b/ .pi/workspaces/policy.json`, `truncate -s 0 .pi/workspaces/.registry.json`, and `python3 tool.py --out=.pi/workspaces/.recovery/copy`.
2. **Block a same-named entry dropped into the directory.** One word resolves to `<cwd>/.pi/workspaces` itself and another has the basename `policy.json`, `.registry.json`, or `.recovery`, as in `cp /tmp/policy.json .pi/workspaces/` or `install -t .pi/workspaces /tmp/.registry.json`.

The read-only list is exactly `cat`, `head`, `tail`, `wc`, `ls`, `stat`, `test`, `[`, `diff`, `cmp`, `jq`, and `grep`. The verb is the command name after leading `KEY=VALUE` assignments and `sudo`, `env`, `command`, `nohup`, `nice`, and `timeout` wrappers (including their option flags and `env -C`/`--chdir` or `sudo -D`/`--chdir` directory shifts). The guard tracks `cd` and `pushd` into `.recovery/` as directory changes. Other unlisted verbs that name a protected path are blocked, even when they would only read the file or pass its name to another machine (`ssh host rm .pi/workspaces/policy.json`), so `echo .pi/workspaces/policy.json | xargs truncate -s 0` is blocked at `echo`. A word resolves the way a write target does: read as bash reads it, against the working directory after `cd` and `pushd`, with symlinks followed, ignoring letter case. It resolves as itself and, when it contains `=`, also as the text after its first `=` (`--file=PATH`, `of=PATH`). For these two rules only, that text is also read with a leading `~` or `~/` as the home directory whatever precedes the `=`: bash passes `--out=~/f` on unchanged, and the program may expand the `~` itself. Either reading blocks. The rules apply to the same commands the write guard walks: subshells, pipelines, command substitutions, and heredocs read by a local shell.

Reading with a listed verb (`jq . .pi/workspaces/policy.json`), writing inside an authorized workspace (`cp /tmp/policy.json .pi/workspaces/side/`), and editing a same-named file in the project root stay allowed.

### Shell output

For `bash` and `process_start`, output redirections, `tee`, and `dd of=` skip the external write prompt for these exact shell words only.

- `/dev/stdout`, `/dev/stderr`, `/dev/fd/1`, and `/dev/fd/2` name standard output or error.
- `/dev/null`, `/dev/zero`, and `/dev/tty` qualify only when verified as the corresponding character device on Linux or macOS.

Each destination is checked separately. In `tee /dev/stderr ../outside/result.txt`, the file still needs approval if outside the allowed paths. Protected paths take precedence. Other descriptors and devices, unverified device nodes, ordinary `write` and `edit` calls, and operations such as deleting, replacing, renaming, or creating directories still use normal path checks. No `/dev` permission is saved for stream output.

Read-only input, descriptor duplication or closure (`2>&1`, `>&-`), and Bash network redirections (`/dev/tcp/...`, `/dev/udp/...`) do not count as file writes. The OS may still refuse to reopen a pipe or provide a terminal. Use `>&2` to send output directly to standard error.

### Limits

The guard checks `write` and `edit` against the resolved file path. For shell commands it uses [`unbash`](https://github.com/webpro-nl/unbash) to inspect command text before launch. It follows `cd`, pipelines, subshells, and heredocs read by a local shell. For `ssh host cmd > /x/log`, it checks the local redirection only.

Static checks can miss writes through interpreters, nested shells, in-place editors, variables, globs, `eval`, or `xargs`. For example, `python3 experiment.py` may write a file without naming it in the command. With the sandbox on, the OS still enforces the [write restrictions](#where-protected-commands-can-write) when the script runs. With it off, indirect writes can also change [guard state files](#guard-state-files).

## The `workspace` tool

Workspace keeps side directories out of Git with `<cwd>/.pi/workspaces/.gitignore` containing `*`. A recognized write can register a new workspace automatically, subject to the [per-session quota](#lifecycle-quota-release-sweep-and-telemetry). For scripts that choose paths at runtime, ask the agent to create the workspace first.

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
- **Resume.** Returning to the original session restores access to its verified pinned and unpinned workspaces before the startup sweep, subject to quota and process holds. Released, moved or replaced directories stay excluded. Copying a session file or forking the session grants no ownership.
- **Ownership.** With protection on, claiming an existing workspace requires the `workspace` tool's `"create"` action and your confirmation. This includes older pinned workspaces without a verified owner. Another active owner's workspace, a pin with a recorded owner, or a workspace still held by a process group cannot be claimed. With protection off, touching a workspace can transfer ownership once the old owner releases it or leaves.
- **Quota.** A session holds a workspace it owns that is neither released nor pinned. A call that would make a session hold more than `maxHeldPerSession` fails: `"create"` throws, and the guard blocks the `write`, `edit`, or `bash` call before any approval prompt. The error lists the held workspaces and asks to release or pin one first. Touching a workspace the session already holds never counts; child sessions have their own quota.
- **Removal.** Deletion alone never registers a workspace. The sandbox prevents removing or renaming project and workspace roots and their ancestors. Use `"release"` or `/workspace gc` instead of `rm` or `git worktree remove`. A script can still delete writable contents or change Git metadata before failing. There is no rollback.
- **Running commands.** Each protected launch holds every writable side workspace, even unused ones, until the entire process group exits. Release frees quota and ends access for new launches immediately. GC and new claims wait for the last group to exit. If exit cannot be confirmed, the workspace stays in `REVIEW`.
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
| `ACTIVE` | Owned by a live session or Pi process, held by a running process group, or still within its retention window. | Always kept. |
| `SAFE` | Empty directory, clean clone with all commits pushed, clean linked worktree with commits reachable from other refs, or a workspace eligible for [managed cleanup](#managed-cleanup-and-recovery). | Removed automatically after saving any files marked for recovery. |
| `REVIEW` | Tracked changes, conflicts, stashes in a clone, a clone without a remote, unpushed or unmerged commits, other local files outside managed cleanup, or a blocked safety check. | Kept by default. For known content risks, interactive GC offers `Keep for now`, `Pin permanently`, or `Remove anyway`. |

GC rechecks ownership, pins, retention, directory identity, contents, and Git state before removal. A Git worktree lock, a corrupt registry, an incomplete inspection, or a change during review or copying stops removal. Neither `Remove anyway` nor `--yes` overrides these checks. The registry lock cannot prevent external programs from writing.

Projects, workspaces, and approved directories are recognized by device, inode, and creation time. On macOS, a copy that preserves times (`rsync -a src/ dest/`) can move the creation time of `dest` back. It still counts as the same directory. A directory created later in its place does not.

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
- `/workspace allow <path>` — save a [project approval](#external-path-confirmation). `~` and `$HOME` expand to your home directory.
- `/workspace deny <path>` — remove that exact project approval and clear session approvals at or below the path for this project in this Pi process. A broader approval may still cover the path. Other Pi processes see the project change on their next launch but keep their own session approvals.
- `/workspace pin <name>` — mark workspace `<name>` as `PINNED`.
- `/workspace unpin <name>` — clear the `PINNED` flag on workspace `<name>`.

## Development

```sh
npm run test:workspace
npm run typecheck
```

The offline Vitest suite covers path canonicalization, symlink escape detection, bash write target extraction, `.pi/workspaces` closure and registry persistence, `PINNED` / `ACTIVE` / `SAFE` / `REVIEW` safety classification, pid leases, ownership, the per-session quota, deletions that never register, release removal, sweep gating, telemetry entries, linked `git worktree` cleanup, symlinked `.pi/workspaces/<name>` entries that garbage collection must not follow, and real Pi session runs on the faux provider.
