# Subagents (vendored)

Subagents delegates tasks to a configurable fleet of Pi agents. This collection maintains an editable fork of [`@tintinweb/pi-subagents`](https://github.com/tintinweb/pi-subagents), with individual agents available by default and scripted workflows available after explicit opt-in. Requires **Pi >=1.11.0**.

## Upstream pin

| Field | Value |
| --- | --- |
| Package | `@tintinweb/pi-subagents` |
| Version / tag | **v0.25.0** plus unreleased master fixes through `e22c178` (#451, #453) |
| Commit | `e22c178c0c4a64e01f7ef9eee4ed8c81d3622593` |
| Previous vendor base | v0.23.1, `9bb6c822bae9f4fe8d33384b715a5e2e96d5df10` |
| Entry | [`src/index.ts`](./src/index.ts) |

[Upstream documentation](UPSTREAM.md), [changelog](CHANGELOG.md), and [local patch ledger](LOCAL-PATCHES.md). The local behavior described here takes precedence over upstream defaults.

## Install

```bash
pi install git:github.com/minhuw/pi-extensions
# or local:
pi install /absolute/path/to/pi-extensions
# only this extension:
pi -e ./extensions/subagents/src/index.ts
```

Do **not** also install `npm:@tintinweb/pi-subagents` in the same Pi profile. After updating Pi and this collection, restart Pi or `/reload` while no agents are running. Existing agent definitions and `subagents.json` settings remain supported; no settings or session data migration is performed.

## Local defaults and compatibility

- **Background in swarm mode, foreground otherwise:** [swarm mode](../delegation/README.md), on by default in fresh sessions, makes background execution the default for `Agent`. After `/swarm off`, `Agent` waits for completion unless background execution is selected or `backgroundByDefault` (default `false`) is `true`. An agent’s frontmatter takes precedence over the tool’s `run_in_background` argument, which takes precedence over either default.
- **Default fleet:** `recon`, `worker`, and `analyst` replace upstream Explore/Plan/general-purpose as the model-visible fleet, alongside three model-hidden council advisors (`council-caspar`, `council-melchior`, `council-balthasar`) loaded from `extensions/council/agents/` for cross-extension RPC deliberation. Unknown types fall back to `worker`; set `fallbackSubagent: "none"` to reject unknown types instead.
- **Package discovery is opt-in:** `packageAgents` and `packageWorkflows` default to `false`. Enable either in `subagents.json` (or specify a package allowlist) to discover explicitly declared resources from configured packages. Packages in your global `settings.json` qualify in every project, those named in a project's `.pi/settings.json` only if the project is trusted. If that file appears during a session, this takes the explicit decision described below.
- **Nested delegation is opt-in per agent:** the upstream delegation controls (`allowed_subagents`, `maxSubagentDepth`, `maxConcurrentNested`) are available. Built-in `worker` may spawn `recon` (and only `recon`, never inside a workflow); `recon` and `analyst` get no nested tools. Upstream's built-in `general-purpose`, which may spawn any type, has no local counterpart.
- **Scripted workflows are disabled by default pending reliability fixes:** `SubagentWorkflow`, the workflow inspector menu entry, and startup workflow execution are off unless `workflowsEnabled: true` is explicitly configured. Existing explicit opt-ins remain supported; set `workflowsEnabled: false` to disable them. Reload while no agents are running to apply changes to tool registration. When enabled, orchestration still requires an explicit user request.
- **Tool-requiring roles fail runs without tool calls:** agent frontmatter `require_tool_use: true` makes a run that ends normally (would be `completed` or `steered`) without calling a single tool settle as `error`: "<type> finished without calling any tool, though its role requires tools; the model may not have received its tool definitions. Its reply is kept below. Retry, or check the model route." The reply stays as the result. This catches a model route that drops the child's tool definitions, where the child answers "I have no tools available" and would otherwise look like a finished run. Only an agent's spawn run is checked: a resume may answer a follow-up in text alone. The rule is skipped when the run starts with no active tools. Embedded `recon`, `worker`, and `analyst` set it; the council advisors and custom agents default to off. It applies to top-level, nested, and workflow children, and ejecting keeps the field.
- **Hidden agent types:** frontmatter `model_visible: false` keeps a type out of every model-facing path (the `Agent` tool's description and execution, the fallback, nested tools, `@type` mentions, workflows, schedules, and the subagent host); cross-extension RPC and `/agents` still see it.
- **Context files for agents that ask:** frontmatter `context_files: true` loads AGENTS.md / CLAUDE.md as a main session would — the agent dir's global file, then the child's cwd and its ancestors, stopping at the first directory containing a `.git` entry, so a linked worktree's own file wins over its main checkout's. With `prompt_mode: append` the child then builds its own Pi prompt rather than cloning the parent's. Off by default.
- **A project's extension files named by agents need explicit trust:** a path in an agent file's `extensions:` (an entry with a slash, or starting with `~`) runs that file inside Pi. If the agent file is in the project (`.pi/agents`, `.agents/agents`), or the path leads to a file of the project the session is in, it loads only after an explicit trust decision for that project. The second case covers your global agents and those of packages: a relative path such as `./x.js` resolves in the current project, whichever that is, and an absolute or `~` path can point into it, also through a symbolic link. Without the decision the path is ignored with one warning per agent and session, and the agent runs with its other settings. Where Pi asks about trust, because the project has `.pi/settings.json`, `.pi/extensions`, or another [protected resource](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/security.md#project-trust), its answer counts. Pi does not ask about a repository that has only agent files, and treats it as trusted. Run `/trust` there and choose "Trust"; it applies from the next spawn. `--approve` and `defaultProjectTrust` do not count in such a repository, because Pi gives the same answer with and without them. Extension names, embedded agents, and absolute or `~` paths of global and package agents to files outside the project or in Pi's agent directory work without trust as before.
- **Project settings, workflows, and stored schedules need explicit trust:** without the same explicit decision, the project's `.pi/subagents.json` is not applied, its `.pi/agent-tool-description.md` is not used in `toolDescriptionMode: "custom"`, `SubagentWorkflow({ name })` does not search its `.pi/workflows` and `.agents/workflows`, and jobs that were in `.pi/subagent-schedules/<sessionId>.json` when the session started do not run. Each file or directory left out this way is named in one warning per session, and nothing in it is changed.
  - **To use them,** run `/trust` there and choose "Trust". In a repository Pi never asked about, workflows then count from the next call, and settings, the tool description, and schedules after `/reload`. In a project you had declined, restart Pi.
  - **Your own schedules wait too:** a job you create runs in its session, but after a restart, `/reload`, or `/resume` it is a stored job. The warning and the footer say how many are waiting, and `/agents → Scheduled jobs` marks them as not running.
  - **Settings:** `/agents → Settings` then shows and saves the global values. Tab still selects the project file, which the page marks as not loaded.
  - Global settings and workflows, resources from global packages, inline scripts, and `scriptPath` calls work without this decision as before.
- **Project files that appear during a session need explicit trust:** Pi asks about `.pi/settings.json`, `.pi/extensions`, `.pi/mcp.json`, and the other [protected resources](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/security.md#project-trust) only when a session starts, and trusts a project that has none. If a pull, a checkout, or an agent adds one later, agents run without the project's settings, extensions, skills, and MCP servers, and the packages its settings name add no agents or workflows, as in a project you declined. One warning per session says so. To load them, run `/trust` there and choose "Trust"; it applies from the next spawn or workflow, without the restart Pi mentions. New package agents can then be started by name, and the `Agent` tool lists them to the model after `/reload`. `/reload` is not a way to decline: Pi then loads the new files in the main session and, in the terminal UI, saves the project as trusted without asking. Nested agents, worktree copies, and the `@mention` clone follow the same answer. Projects you trusted or declined at the start are unaffected.
- **Sessions of another project:** `pi --session <file>`, `/resume`, and `/import` open a session in its own directory, while agent files, `.pi/subagents.json`, the custom tool description, and package agents still come from the directory you started Pi in. Those files count by an explicit decision for that directory: trusting the session's project does not cover them. A warning names each file left out. To use them, start Pi in that directory, run `/trust`, and choose "Trust", or start Pi in the session's own project instead. While the session's project is untrusted, they do not count either.
- **Cross-extension RPC, protocol 3:** `subagents:rpc:send` steers or resumes an agent by id, `subagents:rpc:reopen` continues a persisted child session as a new agent, and spawns accept `notifyParent`, `retain`, `parentToolCallId`, and `linkData` (merged into the child's session link). Lifecycle events fire for every run and carry `sessionId`, `sessionFile`, and `runToolUses`. See [docs/rpc.md](docs/rpc.md).
- **Background completion delivery changed:** completions are batched at the parent's turn boundary, with an idle-parent delivery path; they wait while Pi compacts or summarizes a branch. A successful background `Agent` spawn or resume returns the agent ID and an opaque `executionId` in its text and details; completion notifications carry that execution ID. Grouped notifications can include distinct executions, including multiple executions of one agent. Pending duplicates for the same agent ID and execution ID replace each other; distinct executions are preserved. If either entry lacks an execution ID, matching falls back to agent ID alone. Reading a settled result with `get_subagent_result` suppresses the current execution's pending notification.
- **Local integrations remain:** service tiers, scoped host/telemetry ownership, Orca busy-state coordination, and compact invocation/model metadata.
- **External agents:** agents other extensions publish in the shared `pi-extensions.external-agents` registry, such as [Herder](../herder/README.md)'s steps, appear in the widget under their own group heading, in the fleet list, and in `/agents → Running agents`. Their live conversation opens read-only: Subagents cannot stop, steer, or background them. Each Pi session sees only the agents it started. The contract is documented in `src/external-agents.ts`.

Settings live in the global or project `subagents.json`; see [upstream configuration](UPSTREAM.md) for locations and precedence. The project file counts only in a project you explicitly trust. `/agents` → Settings writes only the changed key, to the project file if one exists and counts, and otherwise to the global file (Tab switches). For example:

```json
{
  "backgroundByDefault": false,
  "workflowsEnabled": false,
  "packageAgents": false,
  "packageWorkflows": false,
  "fallbackSubagent": "none"
}
```

## Usage

Default tools: `Agent`, `get_subagent_result`, and `steer_subagent`. Use `/agents` for the fleet and settings. Custom agent definitions can override embedded names; upstream also supports mentions. `SubagentWorkflow` and its inspector are available only after explicit configuration opt-in.

Select an existing agent type with `subagent_type` (`agentType` in workflows). The resolved agent definition’s `model` is authoritative, including the embedded defaults below. If the definition has no model, the child inherits the current parent model. Agent tools and workflow scripts reject LLM `model` overrides, including stale saved scripts. Users can override any non-council agent’s model without ejecting a `.md` file via `/agents model <agent> [provider/model | inherit | default] [--session]` (or interactively through `/agents model` and `/agents` → `Agent types` → `<agent>` → `Change model` / `Reset model override`): persistent overrides are saved in `<agentDir>/subagent-models.json`, `--session` (`-s`) overrides apply to the session running the command only, and session overrides beat persistent overrides, which beat `.md` frontmatter and embedded defaults. Council advisors keep pinned models, cannot be overridden, and fail directly instead of falling back to the parent session model when their pinned model is unavailable; registered `Agent` tool descriptions remain static mid-session to preserve prompt-cache prefixes. Trusted external hosts retain their own model bindings.

Session overrides belong to the root session: every agent it spawns, at any depth, resolves them, and no other session in the process sees or clears them. A session override can also pin a thinking level, which beats the agent’s frontmatter `thinking`; the persistent file stays model-only. A session model binding is verified against the session’s model registry when it is set and stored as that exact provider/model pair (a provider id containing `/` is tried at every split, and an ambiguous one is refused); a spawn runs on that pair or fails, never on another provider’s model or the parent’s. A run that continues a saved conversation keeps that conversation’s model and thinking level. Other extensions bind a session’s agents through `globalThis[Symbol.for("pi-extensions.subagent-model-overrides")]` (`set(sessionId, { model?, thinking? }, agent?)`, `clear(sessionId, agent?)`, `get(sessionId)`; see `src/session-override-hook.ts`), a host API that no tool or prompt exposes.

| Type | Job | Tools | Model defaults |
| --- | --- | --- | --- |
| `recon` | Read-only reconnaissance; compressed handoff | read-only; must call a tool | `magpie/codex/gpt-6-luna`, thinking `max`, tier `fast` |
| `worker` | Bounded implementation and verification | coding tools; must call a tool | inherit parent |
| `analyst` | Read-only deep analysis and codebase audits (explicit audit/review invocation) | read-only; must call a tool | inherit parent |
| `council-caspar` | Read-only council advisor (`model_visible: false`, `isolation: off`) | read-only | `magpie/gemini-4-carbon`, thinking `high`, no tier override |
| `council-melchior` | Read-only council advisor (`model_visible: false`, `isolation: off`) | read-only | `magpie/gpt-6.3-astra`, thinking `max`, no tier override |
| `council-balthasar` | Read-only council advisor (`model_visible: false`, `isolation: off`) | read-only | `magpie/claude-fable-5-2`, thinking `high`, no tier override |

The three council advisors are loaded from `extensions/council/agents/` and have `model_visible: false`, so they remain hidden from model-facing `Agent`, workflow, and nested delegation surfaces while remaining spawnable over cross-extension RPC (failing immediately if their pinned model is missing or lacks configured credentials rather than inheriting the parent model). Custom `.md` files with the same name override embedded defaults through normal agent discovery; `disableDefaultAgents: true` hides all built-in defaults while leaving custom agents available.

The embedded fleet keeps Pi's built-in `grep`/`find` and scopes extensions per role: `recon` and `analyst` load only `["fff"]` with `ext:fff` tool narrowing (exposing shared `fff` search tools when installed, keeping child-session lifecycle/`tool_call` hooks active without exposing hook write/browser tools, and skipping `builtin:mcp` and top-level host extensions), while `worker` keeps `extensions: true` (retaining `builtin:codemode`, `builtin:tool-search`, `builtin:mcp`, `fff`, `agents-md`, `benchmark`, `agent-browser`, `workspace`, and custom extensions) and excludes legacy `pi-fff` plus top-level host extensions (`herder`, `council`, `autoresearch`, `goal`, `pika`, `statusline-footer`, `orca-bridge`, `pika-node-bridge`, `session-name`, `spokesman`, `delegation`, `molt`, `language`). Settled child runs with a persisted `sessionFile` tear down their live `AgentSession` immediately on completion (releasing MCP and extension resources) and reopen from `sessionFile` on resume; RPC spawns and reopens with `retain` keep theirs live. Explicit `extensions: false`, `exclude_extensions`, `disallowed_tools`, `ext:` selectors, and `isolated: true` still control which tools load, and custom definitions retain their chosen extension set. Read-only role instructions are not an OS sandbox.

`isolated: true` controls extension and MCP access; it does not create a separate working tree. File isolation uses `isolation: "worktree"`, subject to the project’s `worktreeIsolation` setting.

### Service tier

The embedded `recon` agent sets the `fast` service tier; the other embedded agents do not set a tier. Agent frontmatter is authoritative when set; for example, an OpenAI agent can request priority service with:

```yaml
model: openai/gpt-6-luna
thinking: max
service_tier: fast
```

Otherwise the `Agent` tool can pass `service_tier`. `fast` maps to provider `priority`; `standard` maps to `default`. Raw `priority`, `default`, `flex`, and `auto` are also supported. Compatible APIs are `openai-responses`, `openai-codex-responses`, and `cliproxyapi-codex-responses`. An unsupported explicit tool override is rejected; an incompatible frontmatter default is warned about and not applied (or dropped silently when an active user model override switched the agent onto a non-OpenAI model without an explicit `service_tier` argument). See `src/service-tier.ts`.

### Workflows

Scripted workflows are disabled by default because some validation failures return error text without an error flag, and reloads lose the in-memory run records required for resume. Enabling `workflowsEnabled: true` makes the tool available; its instructions still require an explicit user request before orchestration.

`SubagentWorkflow` executes JavaScript that composes agents with pipelines, parallel calls, structured results, and optional test gates. Children share the workflow’s working directory and current files by default. Set `isolation: "worktree"` on a workflow agent call when concurrent writers need separate copies, provided the project allows worktrees. Workflow calls use the script’s isolation option, not the agent definition’s `isolation` field. On successful cleanup, worktree changes are committed to a branch named in the result; applying them to the parent checkout is a separate action.

Saved scripts can be reused by name; a project's own are found only once you explicitly trust it. Completed call prefixes can be replayed while the in-memory run record remains available.

## Verification

From the repository root:

```bash
npm run typecheck:subagents
npm run test:subagents
```

The suite includes imported upstream regression tests and local compatibility tests. The default command uses offline/faux providers, not paid provider-backed tests. The collection's `npm run typecheck` also checks Subagents through its dedicated strict configuration.

## Resync

1. Compare the pinned tag with the next release; read its changelog and dependency requirements.
2. Three-way merge `src/` against the previous upstream base. Update `test/`, `examples/`, `docs/`, `UPSTREAM.md`, `CHANGELOG.md`, and `LICENSE` from the same tag.
3. Reconcile the [local patch ledger](LOCAL-PATCHES.md); prefer upstream implementations where they replace local patches. Preserve deliberate local defaults and integration contracts.
4. Update the root dependency lock and test fixtures for the supported Pi SDK. Run Subagents typechecking/tests and the full safe collection suite. Do not enable live E2E implicitly.
5. Update the pin and record any selective post-release backports separately; do not claim an unmodified upstream snapshot.

## License

[MIT](LICENSE), Copyright (c) 2026 tintinweb. Preserve the upstream license when distributing. Collection registration and local packaging are under the [repository MIT license](../../LICENSE).
