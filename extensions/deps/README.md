# Deps

The [Deps catalog](dependencies.ts) covers Jujutsu (`jj`), ripgrep (`rg`), and `fd`, plus Bubblewrap (`bwrap`) on Linux. No configuration is needed.

| Command | Effect |
| --- | --- |
| `/deps` or `/deps status` | Run a fresh `--version` check for each available tool and list any missing tools. |
| `/deps install` | Ask the agent to install all missing tools. |
| `/deps install jj`, `/deps install rg`, or `/deps install fd` | Ask the agent to install just that tool if missing. |
| `/deps install bwrap` | On Linux, show the command that installs Bubblewrap. |

## How Deps finds tools

Deps follows Pi’s Bash search order for startup checks, status and installs. It checks the agent’s `bin` directory before the process `PATH` unless that directory is already listed, in which case it keeps its position. `PI_CODING_AGENT_DIR` sets the agent directory. Deps leaves `PATH` unchanged and skips empty or relative entries. It accepts executable files on Unix and native `.exe` files on Windows.

## Automatic setup

When a top-level session starts, Deps checks for all three tools without starting subprocesses or downloading anything. If all are present, it adds nothing to the model’s context. Child sessions skip setup.

If any tools are initially missing, Deps checks again on your first eligible ordinary task. It sends one hidden instruction only if tools are still missing. Both this instruction and `/deps install` ask the agent to recheck Pi’s Bash `PATH`, install only tools still missing, verify each with `--version`, report any failures, and continue your request. The agent must respect user permissions and workspace rules and skip setup for read-only or no-install tasks.

Deps keeps state only for the current activation, with no machine-wide cache. In an existing `.jj` workspace, [`/vcs`](../vcs/README.md) can detect a newly installed `jj` on the next prompt if it’s on Pi’s `PATH`.

## Installation options

The agent can use Homebrew on macOS, Scoop on Windows, or Cargo Binstall if already installed. Without a package manager, it can download a prebuilt archive from the official releases of [jj-vcs/jj](https://api.github.com/repos/jj-vcs/jj/releases/latest), [BurntSushi/ripgrep](https://api.github.com/repos/BurntSushi/ripgrep/releases/latest), or [sharkdp/fd](https://api.github.com/repos/sharkdp/fd/releases/latest). Before extraction, the agent must match the archive to the OS and CPU architecture and verify its SHA-256 against the official release asset digest. A source build with `cargo install --locked` is the last option if Cargo is available.

The agent may install only the intended executable in an existing writable directory owned by the user on Pi’s Bash `PATH`. Pi’s `bin` directory qualifies if it meets those conditions, even when it’s absent from the process `PATH`. Setup must never overwrite another tool, escalate privileges, use `sudo`, install system-wide, edit `PATH` or configuration, or initialize a repository.

## Bubblewrap on Linux

The [command sandbox](../workspace/README.md#linux-bubblewrap) needs `/usr/bin/bwrap`. **You install it yourself**, for example with `sudo apt install bubblewrap`: it needs root, and the sandbox blocks the agent's commands until it exists. `/deps` and `/deps install` show this command when it is missing. Automatic setup leaves it out.

Set up `agent-browser` and Chromium on demand through [Agent Browser](../agent-browser/README.md#prerequisites).
