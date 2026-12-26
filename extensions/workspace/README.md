# Workspace

Workspace checks the files that agent tools write, manages side checkouts and scratch directories under `<cwd>/.pi/workspaces/<name>`, and controls the sandbox that limits what local commands can write. The collection loads it with [Processes](../processes/README.md#command-write-protection).

**Releasing a disposable workspace, or letting it expire, permanently deletes everything in it.** Pin it to keep it, or move results out first. See [Managed cleanup and recovery](#managed-cleanup-and-recovery).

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

The operating system enforces command write protection. It is **on by default on macOS and Linux** ([Bubblewrap](#linux-bubblewrap)). Other platforms default to off and have no backend. Workspace never reads the text of a command: **with the sandbox off, nothing checks what commands write.** Only interactive top-level sessions (TUI or RPC) accept these commands.

| Command | Effect |
| --- | --- |
| `/sandbox status` or `/sandbox` | Show the setting and its source, project root, backend, probe result, and running managed commands with their owners. |
| `/sandbox on` | Require protection for this session. |
| `/sandbox off` | Run commands without any write checks in this session. The [argument checks](#tool-argument-checks) for file, browser and desktop tools still apply. |

If the backend is unavailable or its probe fails while protection is on, Pi blocks launches and reports the cause. It never retries outside the sandbox. To run commands anyway, use `/sandbox off` in the session or set the global default below. Headless sessions have no `/sandbox` and children follow their root session, so a headless run needs the global default.

To set the default for this machine, put `{"enabled":true}` or `{"enabled":false}` in `<agentDir>/sandbox.json` (normally `~/.pi/agent/sandbox.json`). Top-level sessions without a saved setting record this choice, including in print and JSON modes. An absent file selects the platform default. An invalid or unreadable file blocks launches in those sessions until you fix it and run `/reload` or choose `/sandbox on` or `/sandbox off`.

`/sandbox` leaves the global file unchanged. Saved settings survive reload and resume, even if the default changes. A fork starts with the current setting, even from an older turn, without copying session approvals. Children inherit the setting and session approvals from their active parent chain. A missing or ambiguous parent blocks launches.

Protection covers the agent's `bash` and `process_start` tools, restarts via `process_restart` or `/ps`, and their ordinary descendants. This includes other tools that call `bash` and foreground Bash in subagents and Herder steps. Running commands retain their launch permissions after a switch or revocation. Restart them to apply changes. With Workspace alone, protected Bash is blocked until you load Processes or explicitly turn protection off.

Manual shell commands (including Pi's `!`) and programs launched directly by extensions run outside this sandbox. Examples include Herder checks and Git delivery, and Subagents workflow gates. `write`, `edit`, `agent_browser`, and `agent_desktop` have separate [argument checks](#tool-argument-checks).

### Where protected commands can write

- The directory where Pi started (`<cwd>`). Starting at a Git checkout root also allows writes to verified Git metadata, including shared refs, configuration and hooks. Linked worktree `.git` pointer files stay read-only. Within Git's `herder/` directory only the current verified worktree is writable.
- Side workspaces owned by this session or its active ancestors in this project's `.pi/workspaces/`. The agent must [create them first](#the-workspace-tool). The rest of that directory stays read-only, including the registry, policy, and recovery copies. Pinning a workspace grants no access.
- `/tmp` and, on macOS, the verified user temp directory. These are **shared**. Commands can change any of your files there, including those of other projects. Changing `TMPDIR` adds no permission.
- [Approved external paths](#external-path-confirmation). Changing directories grants no write access. For an external build cache, approve just that directory (for example, `/workspace allow ~/.cache/pika-target`) or put it inside the project.

A write anywhere else fails while the command runs, after its earlier steps took effect. If a failed `bash` command printed `Operation not permitted` (macOS) or `Read-only file system` (Linux), its result ends with a hint that the sandbox may be the cause. Other errors print the same text.

**Starting below a Git root.** Protected commands can write in the starting directory, but the rest of the checkout and its Git metadata stay read-only, even under `/tmp`. Commands such as `git commit` can fail on `index.lock`.

For checkout-wide writes, start Pi at the checkout root or approve that exact directory with protection on. For example, if Pi starts in `/src/app/web`, run `/workspace allow /src/app` to open the `/src/app` checkout and its Git metadata. Approving `/src`, a sibling, or `.git` alone cannot lift this restriction. Workspace state and linked worktree pointers stay protected. Approving a separate checkout directory covers its files and leaves unrelated Git metadata read-only.

**Submodules and separate Git directories.** A submodule's own Git metadata is writable from its root because `core.worktree` in that metadata names the checkout; this opens nothing else in the superproject's `.git`. Metadata that does not name the checkout, as after `git init --separate-git-dir`, stays read-only, so `git commit` fails there until you run `git config core.worktree <checkout>` in your own terminal.

### Linux Bubblewrap

Install Bubblewrap with [`/deps install bwrap`](../deps/README.md#bubblewrap-on-linux) or from your distribution, and run `/sandbox status` to test it. Pi requires a regular executable at `/usr/bin/bwrap` without setuid or setgid. The probe fails if the host or container blocks unprivileged user namespaces, PID namespaces or bind mounts. Pi then blocks commands until you fix the host or turn protection off. It never raises privileges or changes host settings.

Bubblewrap mounts the host filesystem read-only and reopens writable paths at launch. Commands see the host's `/dev`, so GPUs work, and can open every device your account can, including the shared `/dev/shm`. Setuid programs such as `sudo` do not work inside. Each launch has its own PID namespace but shares the host network. See [process signals and shutdown](../processes/README.md#lifecycle).

Bubblewrap can mount only existing paths. An exact file approval permits in-place writes. It cannot create a missing file or replace the file with a temporary one. If a nested `.pi/workspaces/` or `<git-common-dir>/herder/` is absent at launch, it gets no separate read-only mount, and commands can create the directory under a writable parent. Restart running commands after these directories are initialized.

### Limits of protection

The sandbox limits accidental writes. Commands can still read secrets and use the network. Host services and inherited writable file descriptors can allow writes elsewhere. Run only trusted code.

The sandbox keeps `<cwd>`, `<cwd>/.git`, `.pi/workspaces/` and workspace roots from being removed or renamed, but not the writable contents of `<cwd>`, `<cwd>/.git` and workspaces from being deleted. `rm -rf .git` destroys the repository's history and then fails on the directory itself. There is no rollback.

If `<cwd>` has no `.git` of its own, a command can create one. `write` and `edit` treat a valid Git directory named by that file as part of the project.

On macOS, Processes uses `/usr/bin/sandbox-exec` and sets `CLANG_MODULE_CACHE_PATH` to a temporary cache only when unset. The write profile leaves normal process visibility and signal permissions in place. Nested macOS sandboxes are unsupported, so tools that start their own sandbox can fail.

For macOS compatibility, only the verified setuid system binary at `/bin/ps` runs outside the profile. Its caller, shell redirections and other pipeline commands stay protected. Data writes are allowed on `/dev/null`, `/dev/zero`, `/dev/tty`, `/dev/fd` followed by one or more digits, and `/dev/ptmx` and `/dev/ttys` followed by exactly three digits, which can include other terminals.

## External path confirmation

Use `/workspace allow <path>` to approve a path for this project and `/workspace deny <path>` to revoke it. `/workspace list` shows allowed paths. These commands are separate from `/sandbox`.

In an interactive root session, an external write by a file, browser or desktop tool offers `Allow once`, `Allow for this session`, `Allow for this project`, or `Deny`. Session approvals last until reload or session close. Project approvals persist in `.pi/workspaces/policy.json`. Child and non-interactive sessions block unapproved writes without prompting.

**Commands never prompt.** With the sandbox on, approve the path with `/workspace allow` before retrying, or have the agent use `write` or `edit` and choose `Allow once` for a single write.

With the sandbox on, approve the real path. A file approval such as `/workspace allow ~/notes/a.txt` covers only a regular file with that name in its original directory. Hard links and symbolic links are excluded. Programs that save via a neighboring temporary file may fail. Approving `~/notes` covers the whole directory tree. Replacing the directory invalidates its approval.

If only the last component is missing, `/workspace allow` offers to create and approve a directory. On macOS you can also approve a future regular file. On Linux, use `write` with `Allow once` to create the file before approving it for in-place updates.

With protection on, a worker or Herder step in a linked worktree inherits the active parent's project approvals for files and directories. Workspace verifies that both sessions started at checkout roots sharing the same Git common directory. Inheritance stops at a different repository or a subdirectory. Approvals stay in the parent project. Run `/workspace deny <path>` in the parent to revoke one for subsequent child launches.

Older `allowedPaths` entries and approvals made while protection is off are ignored while it is on. Check `/sandbox status` and confirm any needed project paths again with `/workspace allow <path>`.

### Tool argument checks

These tools run outside the command sandbox and name the paths they write, so Workspace checks their arguments, with the sandbox on or off: `write`, `edit`, `agent_browser` optional `cwd`, write flags (`--profile <path>`/`--profile=<path>`, `--download-path <path>`/`--download-path=<path>`, `--screenshot-dir <path>`/`--screenshot-dir=<path>`), and file-writing subcommands (`screenshot [selector] <path>`, `pdf <path>`, `trace start`/`stop <path>`, `profiler stop <path>`, `network har stop <path>`, `diff screenshot --output <path>`/`--output=<path>`/`-o <path>`, `state save <path>`, `download [ref] <path>`, `record start <path>`), and `agent_desktop` write flags (`--screenshot <path>`/`--screenshot=<path>`, `--trace <path>`/`--trace=<path>`) and file-writing subcommands (`screenshot <path>`, `trace export [--out <path>|--out=<path>]`, resolving relative targets and omitted `--out` against optional `cwd`; read-only `agent_desktop` calls and bare `screenshot` without an output path are not blocked even with an external `cwd`).

All candidate paths are canonicalized before evaluation:

- A leading `~` is expanded in a `write` or `edit` `path`; `$HOME` and `${HOME}` are not.
- For `write`, the guard checks the path as written and the older Pi spelling with Unicode spaces made plain and one leading `@` dropped. For `edit`, it checks that older spelling and the first existing spelling current Pi finds (including space, accent, apostrophe and AM/PM variants). Both are checked for compatibility across Pi versions. A `file://` URL becomes its filesystem path; a URL that names no local file is blocked. Paths are otherwise literal, with no trimming, quote stripping, or `$HOME` expansion: `$HOME/f` is a file in a directory named `$HOME` under `<cwd>`, and ` f` is a file whose name starts with a space.
- Symlinks are resolved through the deepest existing ancestor on disk, so a symlink inside `<cwd>` that points outside `<cwd>` is evaluated by its real external target. A link's target text is read literally, as the OS reads it.
- The guard normally allows the project, verified Git directories, temporary files and approved paths, subject to [workspace ownership](#lifecycle-quota-release-sweep-and-telemetry) and [guard state protections](#guard-state-files). A relative `../` path into a temporary directory still prompts.

### Guard state files

The extension manages `policy.json` (project policy), `.registry.json` (workspace registry), and the entire `.recovery/` tree under `<cwd>/.pi/workspaces/`. The guard blocks writes to these paths and to `<cwd>/.git` itself through `write`, `edit`, `agent_browser`, and `agent_desktop` without prompting, including in child and non-interactive sessions. It compares canonical paths without regard to case, including paths reached through `..` or symlinks. Session and project allowlists cannot override the block.

For commands, the sandbox keeps the whole `.pi/workspaces/` directory read-only apart from the workspaces they may use. With the sandbox off, a command can change these files, including the approvals in `policy.json`.

## The `workspace` tool

Workspace keeps side directories out of Git with `<cwd>/.pi/workspaces/.gitignore` containing `*`. **The agent creates a workspace with this tool before a command uses it.** Commands never register one, and the sandbox stops them from creating one. The new directory is empty, so `git clone <url> .pi/workspaces/<name>` and `git worktree add .pi/workspaces/<name>` accept it. A file, browser or desktop tool that writes into a new `.pi/workspaces/<name>/` registers it automatically, subject to the [per-session quota](#lifecycle-quota-release-sweep-and-telemetry).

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

The `workspace` tool marks a workspace for [managed cleanup](#managed-cleanup-and-recovery) only when `"create"` makes a **new directory**. The retention window for that directory defaults to 24 hours. An explicit `ttlHours` takes precedence over the project's `defaultTtlMs` in `policy.json`, and either setting accepts `0` for no waiting period. Automatic registration by agent tools and `"create"` on an existing directory adopt the directory without disposable eligibility. They never upgrade it to automatic cleanup. A replacement directory cannot inherit eligibility by name. Older records keep their retention settings.

`"release"` ends the caller's lease and skips its waiting period. It applies the same automatic cleanup rules as GC and reports the outcome. It cannot override a pin, another active owner, a Git worktree lock, or a failed safety check.

Metadata for each workspace is stored in `<cwd>/.pi/workspaces/.registry.json` (which also holds `lastSweepAt`), and projects that create workspaces are indexed in `<agentDir>/workspaces-index.json` so `/workspace gc --all` can find them across repositories.

## Lifecycle: quota, release, sweep, and telemetry

The limits are `WORKSPACE_LIMITS` in `registry.ts`: `maxHeldPerSession` 3, `sweepIntervalMs` 6 hours, and `reviewNoticeThreshold` 10.

- **Lease.** Every registration (the `workspace` tool's `"create"` and the guard's automatic registration) records the session id and `process.pid`. A workspace is `ACTIVE` while its session is open in this process, or while its `pid` is another live process. This process's own pid counts only through its open sessions. `/reload` keeps the session open: its workspaces are neither closed nor collected.
- **Resume.** Returning to the original session restores access to its verified pinned and unpinned workspaces before the startup sweep, subject to process holds but not to the quota. Released, moved or replaced directories stay excluded. Copying a session file or forking the session grants no ownership.
- **Ownership.** With protection on, claiming an existing workspace requires the `workspace` tool's `"create"` action and your confirmation. This includes older pinned workspaces without a verified owner. Another active owner's workspace, a pin with a recorded owner, or a workspace still held by a process group cannot be claimed. With protection off, touching a workspace can transfer ownership once the old owner releases it or leaves.
- **Quota.** A session holds a workspace it owns that is neither released nor pinned. A call that would make a session hold more than `maxHeldPerSession` fails: `"create"` throws, and the guard blocks the file, browser or desktop tool call before any approval prompt. The error lists the held workspaces and asks to release or pin one first. Touching a workspace the session already holds never counts; child sessions have their own quota.
- **Removal.** Use `"release"` or `/workspace gc` instead of `rm` or `git worktree remove`. With the sandbox on, those commands delete the contents and then fail, because the workspace root cannot be removed. If that leaves broken Git metadata behind, Pi blocks further commands until the workspace is released, and the error names it.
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
| `SAFE` | A disposable directory with an ended lease and expired retention, or a released directory, that passes identity and removal checks. | Removed automatically. All workspace contents are permanently deleted without a new recovery copy. |
| `REVIEW` | An adopted or automatically registered directory, an older record without disposable eligibility, or a blocked safety check. | Kept by default. Interactive GC offers `Keep for now`, `Pin permanently`, or `Remove anyway` when inspection completed. `--yes` and startup sweeps keep it. |

GC rechecks ownership, pins, retention, directory identity, the removal plan, and Git registration before removal. Structural blockers include Git worktree locks, a corrupt registry, unsupported Git markers, mount points, an incomplete inspection, and a change during review. Neither `Remove anyway` nor `--yes` overrides these checks. The registry lock cannot prevent external programs from writing.

Projects, workspaces, and approved directories are recognized by device, inode, and creation time. On macOS, a copy that preserves times (`rsync -a src/ dest/`) can move the creation time of `dest` back. It still counts as the same directory. A directory created later in its place does not.

When the workspace root is a linked Git worktree, Git removes its registration and checkout with `git worktree remove --force`. Its branch and commits in the shared repository remain. GC never falls back to recursive deletion for that root and never runs `git worktree prune`. A standalone clone has its own `.git` inside the workspace. Removing it permanently deletes its local branches, stashes, unpushed commits, uncommitted changes, and ignored files.

A symbolic link under `<cwd>/.pi/workspaces/` is not a workspace, whether it points outside the project, elsewhere inside it, or at another workspace. `/workspace list` and `/workspace gc` skip it, a registry entry for it is dropped, and garbage collection removes neither the link nor its target. Garbage collection removes only an entry directly under `<cwd>/.pi/workspaces/` that is not a symbolic link: a `path` in `.registry.json` cannot redirect it anywhere else, and `/workspace gc` fails with an error when a workspace turns into a link while its review prompt is open.

### Managed cleanup and recovery

The `workspace` tool's `"release"` action, manual GC, and the startup sweep use the same removal rules. Only a directory created new by the tool is disposable. Automatic registration by agent tools and adoption of an existing directory do not grant this status. Older records without `disposable: true` also require manual review. A clean Git tree, pushed commits, or ordinary scratch files do not change that protection.

A live session or owner process is an active lease. Running process groups and unconfirmed process exits also prevent removal. Pins prevent removal across sessions. Release skips the retention wait, but it cannot override another active owner, a process hold, a pin, a Git worktree lock, or a failed safety check.

**Removal of a disposable workspace is permanent and has no backup.** It deletes uncommitted changes, untracked files, ignored files, and every other file in the directory. In a standalone clone this includes unpushed commits and stashes. Move results elsewhere before release or expiry. Pin the workspace if you need to keep it.

Current cleanup creates no recovery copies. `/workspace recover` serves only copies written by older cleanup versions. Those copies contain the local files selected by those older runs. They do not contain Git history or complete workspace backups. Existing copies remain in the private, Git-ignored `<cwd>/.pi/workspaces/.recovery/<id>/` directory. They can include sensitive data and are not secure secret storage. They do not count against the workspace quota and do not expire automatically. Restoring one creates a new pinned workspace and leaves the saved copy available until it is manually discarded.

## `/workspace` subcommands

- `/workspace` or `/workspace list` — synchronize `<cwd>/.pi/workspaces/` with `.registry.json` and display each workspace's safety state (`PINNED`, `ACTIVE`, `SAFE`, `REVIEW`), reasons, byte size, purpose, and path, along with any allowed external paths.
- `/workspace gc [--dry-run | --yes | --all]` — garbage-collect workspaces:
  - `--dry-run` previews actions, reasons, and estimated logical bytes without removing workspaces or creating recovery copies.
  - `--yes` skips interactive review prompts and keeps `REVIEW`, `ACTIVE`, and `PINNED` workspaces.
  - `--all` runs garbage collection across every project listed in `<agentDir>/workspaces-index.json`, leaving each project's legacy recovery copies in place and pruning index entries for missing projects.
- `/workspace recover` — list legacy copies by ID, source workspace, time, and size. In an interactive session, select a copy and confirm to permanently discard it.
- `/workspace recover <id>` — restore files from a legacy copy into a new, pinned workspace without overwriting an existing directory. The saved copy remains available.
- `/workspace allow <path>` — save a [project approval](#external-path-confirmation). `~` and `$HOME` expand to your home directory.
- `/workspace deny <path>` — remove that exact project approval and clear session approvals at or below the path for this project in this Pi process. A broader approval may still cover the path. Other Pi processes see the project change on their next launch but keep their own session approvals.
- `/workspace pin <name>` — mark workspace `<name>` as `PINNED`.
- `/workspace unpin <name>` — clear the `PINNED` flag on workspace `<name>`.

## Development

```sh
npm run test:workspace
npm run typecheck
```

The offline Vitest suite covers path canonicalization, symlink escape detection, the sandbox write policy, `.pi/workspaces` closure and registry persistence, `PINNED` / `ACTIVE` / `SAFE` / `REVIEW` safety classification, pid leases, ownership, the per-session quota, release removal, sweep gating, telemetry entries, linked `git worktree` cleanup, symlinked `.pi/workspaces/<name>` entries that garbage collection must not follow, and real Pi session runs on the faux provider.
