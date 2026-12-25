/**
 * agent-runner.ts — Core execution engine: creates sessions, runs agents, collects results.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionContext, LoadExtensionsResult } from "@earendil-works/pi-coding-agent";
import {
  type AgentSession,
  type AgentSessionEvent,
  createAgentSession,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  type ExtensionAPI,
  getAgentDir,
  type ModelRuntime,
  type InlineExtension,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { BUILTIN_TOOL_NAMES, getAgentConfig, getConfig, getMemoryToolNames, getReadOnlyMemoryToolNames, getToolNamesForType, isModelVisible } from "./agent-types.js";
import { forwardAbortSignal } from "./abort-signal.js";
import { runInChildSessionContext } from "./child-context.js";
import {
  buildSubagentSessionLink, childSessionHookFactories, FOREMAN_ARENA, getChildSessionHooks, latestSessionLink,
  parentSession, type ParentSession, sameParent, SESSION_LINK_CUSTOM_TYPE,
} from "./child-session-hooks.js";
import { buildParentContext, extractText } from "./context.js";
import { loadBoundedContextFiles } from "./context-files.js";
import { DEFAULT_AGENTS } from "./default-agents.js";
import { detectEnv } from "./env.js";
import { normalizeOptionalString } from "./invocation-config.js";
import { buildMemoryBlock, buildReadOnlyMemoryBlock } from "./memory.js";
import { getSessionThinking, isCouncilAgentName } from "./model-overrides.js";
import { resolveSpawnModel } from "./spawn-model.js";
export { resolveDefaultModel, resolvePinnedCouncilModel } from "./spawn-model.js";
import { createNestedSubagentTools, getMaxSubagentDepth, type NestedAgentManager } from "./nested-tools.js";
import { admitExtensionEntries, expandHome, inheritProjectTrust, isExtensionPath, trustsChildProject } from "./project-trust.js";
import { buildAgentPrompt, inheritableParentPrompt, type PromptExtras } from "./prompts.js";
import { applyServiceTier, modelSupportsServiceTier, type ServiceTierInput } from "./service-tier.js";
import { formatConversationMessages } from "./session-transcript.js";
import { preloadSkills } from "./skill-loader.js";
import { createStructuredCapture, createStructuredOutputTool, structuredRetryPrompt } from "./structured-output.js";
import type { SubagentType, ThinkingLevel } from "./types.js";
import type { LifetimeUsage } from "./usage.js";
import type { CompiledSchema } from "./workflow/json-schema.js";

/**
 * Tool names registered by THIS extension. Single source of truth so the
 * registration sites (index.ts) and the subagent exclusion list below can't
 * drift apart. These are our own tools, not pi built-ins, so they can't be
 * derived from pi — but they only need defining once.
 */
export const SUBAGENT_TOOL_NAMES = {
  AGENT: "Agent",
  WORKFLOW: "SubagentWorkflow",
  GET_RESULT: "get_subagent_result",
  STEER: "steer_subagent",
} as const;

/** Names of tools registered by this extension that subagents must NOT inherit. */
const EXCLUDED_TOOL_NAMES: string[] = Object.values(SUBAGENT_TOOL_NAMES);

/**
 * Canonical name of an extension for `extensions: [...]` allowlist matching.
 * Lowercased — extension names match case-insensitively so `extensions: [Mcp]`
 * resolves the same as `[mcp]`. Tool names within `ext:foo/bar` are not affected.
 * Directory extensions (`foo/index.ts`) resolve to the parent directory name;
 * single-file extensions to the basename minus `.ts`/`.js`.
 */
export function extensionCanonicalName(extPath: string): string {
  const base = basename(extPath);
  const name = base === "index.ts" || base === "index.js"
    ? basename(dirname(extPath))
    : base.replace(/\.(ts|js)$/, "");
  return name.toLowerCase();
}

/**
 * The unscoped, lowercased npm short name of the pi package that DECLARES
 * `extPath` as an extension entry — or undefined if the entry doesn't belong to
 * such a package.
 *
 * Climbs from the entry's directory looking for the package that owns it, and
 * stays strictly within that package's tree by stopping at two structural
 * boundaries — no hardcoded depth:
 *   - the FIRST `package.json` found (the package root); the entry's own
 *     manifest always sits at the root, above the entry, below any node_modules.
 *   - a `node_modules` directory: a package never spans one (it's where OTHER
 *     packages live), so reaching it means we've climbed out of the package —
 *     stop before reading a consumer's or parent package's manifest.
 * The name is then taken only when that root's `pi.extensions` manifest declares
 * this entry, either as the file itself or as a directory containing it (pi
 * expands `"./dist"` to `dist/index.js`). That "declares this entry" check is
 * deliberate: our own test fixtures live under this repo, whose root manifest
 * declares `./src/index.ts` as `@tintinweb/pi-subagents`, so a looser rule would
 * misattribute every co-located file to `pi-subagents`.
 */
function extensionPackageName(extPath: string): string | undefined {
  // Synthetic paths (`builtin:<name>`, `<inline:...>`) name no file; climbing from them would read cwd's manifest.
  if (extPath.startsWith("builtin:") || extPath.startsWith("<")) return undefined;
  const entry = resolve(extPath);
  let dir = dirname(extPath);
  for (;;) {
    // Climbing into node_modules means we've left the owning package's tree.
    if (basename(dir) === "node_modules") return undefined;
    let pkg: { name?: unknown; pi?: { extensions?: unknown } };
    try {
      pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));
    } catch {
      const parent = dirname(dir);
      if (parent === dir) return undefined; // walked to the filesystem root
      dir = parent;
      continue;
    }
    // First package.json wins — it's the package root; decide here.
    const entries = pkg.pi?.extensions;
    if (
      typeof pkg.name === "string" &&
      Array.isArray(entries) &&
      entries.some((e) => {
        if (typeof e !== "string") return false;
        // A declaration may name a directory (`"./dist"`) that pi resolves to
        // `dist/index.js`, so an entry belongs to this package when it equals the
        // declaration or lives underneath it. The `${sep}` boundary keeps that
        // prefix test platform-correct (`dist-v2` never matches `"./dist"`).
        const declared = resolve(dir, e);
        return declared === entry || entry.startsWith(`${declared}${sep}`);
      })
    ) {
      const short = pkg.name.startsWith("@") ? pkg.name.slice(pkg.name.indexOf("/") + 1) : pkg.name;
      return short.toLowerCase();
    }
    return undefined;
  }
}

/**
 * All names an extension answers to for allowlist matching (lowercased): its
 * path-derived {@link extensionCanonicalName} plus, when a pi package manifest
 * declares this entry, that package's unscoped short name (`@scope/foo` → `foo`).
 * #143: an extension installed via `pi.extensions: ["./src/index.ts"]` would
 * otherwise only ever match as `src` (the source directory), never by its
 * package name. The path-derived name is preserved, so it keeps matching too.
 */
export function extensionCanonicalNames(extPath: string): string[] {
  const canonical = extensionCanonicalName(extPath);
  const pkg = extensionPackageName(extPath);
  return pkg && pkg !== canonical ? [canonical, pkg] : [canonical];
}

/**
 * Classify `extensions: string[]` frontmatter entries for the loader-level filter.
 *
 * An entry is a PATH iff it contains a path separator or starts with `~`; otherwise
 * it is a NAME. `"*"` sets the wildcard flag (keep all default-discovered extensions).
 *
 * Path entries are resolved (`~` expanded, made absolute against `cwd`) into `paths`
 * — and their canonical name is also added to `names`. The loader override matches
 * everything by canonical name, so path-loaded extensions are matched via their name
 * rather than their post-staging `Extension.path`.
 */
export function parseExtensionsSpec(
  entries: string[],
  cwd: string,
): { names: Set<string>; paths: string[]; wildcard: boolean } {
  const names = new Set<string>();
  const paths: string[] = [];
  let wildcard = false;
  for (const entry of entries) {
    if (!entry) continue;
    if (entry === "*") {
      wildcard = true;
      continue;
    }
    if (!isExtensionPath(entry)) {
      names.add(entry.toLowerCase());
      continue;
    }
    const p = expandHome(entry);
    const abs = isAbsolute(p) ? p : resolve(cwd, p);
    paths.push(abs);
    names.add(extensionCanonicalName(abs));
  }
  return { names, paths, wildcard };
}

/**
 * Parse raw `ext:` selector strings (from the `tools:` CSV) into the set of
 * extension names to keep loaded and a per-extension tool-narrowing map.
 *
 * `ext:foo` → `extNames` has `foo`, no narrowing entry (all of foo's tools).
 * `ext:foo/bar` → `extNames` has `foo`, `narrowing.foo` has `bar` (only `bar`).
 * A name lands in `narrowing` only when a `/tool` form is seen, so a bare
 * `ext:foo` alongside `ext:foo/bar` leaves narrowing in effect (narrowing wins).
 * The split is on the first `/`; extension canonical names never contain `/`.
 */
export function parseExtSelectors(entries: string[]): {
  extNames: Set<string>;
  narrowing: Map<string, Set<string>>;
} {
  const extNames = new Set<string>();
  const narrowing = new Map<string, Set<string>>();
  for (const raw of entries) {
    if (!raw) continue;
    const body = raw.slice("ext:".length);
    const slash = body.indexOf("/");
    // Extension name matches case-insensitively (matches the loader-side canonical
    // name). Tool names are case-preserved — they're matched against pi-mono's
    // registered identifiers, which are case-sensitive.
    const name = (slash === -1 ? body : body.slice(0, slash)).trim().toLowerCase();
    if (!name) continue;
    extNames.add(name);
    if (slash === -1) continue;
    const tool = body.slice(slash + 1).trim();
    if (!tool) continue;
    let set = narrowing.get(name);
    if (!set) {
      set = new Set();
      narrowing.set(name, set);
    }
    set.add(tool);
  }
  return { extNames, narrowing };
}

/** pi's MCP resource tools, which it counts as MCP tools alongside `mcp__<server>__<tool>`. */
const MCP_RESOURCE_TOOL_NAMES = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);

/** The tools that reach `codemode`/`deferred` MCP tools: neither is declared to the model. */
const MCP_BRIDGE_TOOL_NAMES = new Set(["codemode", "tool_search"]);

const isMcpToolName = (name: string) => name.startsWith("mcp__") || MCP_RESOURCE_TOOL_NAMES.has(name);

/** Whether `name` matches one of the `tools:` `mcp__` entries: an exact name or a `*` pattern. */
function matchesToolPattern(name: string, patterns: readonly string[]): boolean {
  return patterns.some((p) =>
    p.includes("*")
      ? new RegExp(`^${p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(name)
      : p === name,
  );
}

/**
 * Keep a subagent's tool scope correct as extensions register tools over time.
 *
 * Extensions may call `registerTool` long after load — pi-mcp from `session_start`,
 * context-mode from `before_agent_start` — so scope has to be re-derived rather than
 * snapshotted. `registerTool` writes into the very `extension.tools` maps this reads,
 * so `inScope()` sees late arrivals on the next call.
 *
 * Two enforcement points, because neither covers the whole picture:
 *
 *   - `turn_end` re-narrows the ACTIVE set. pi emits `turn_end` immediately before
 *     `prepareNextTurn` re-snapshots `agent.state.tools`, and session listeners run
 *     synchronously, so the narrow lands in time for turns 2..N.
 *   - `beforeToolCall` blocks out-of-scope calls. Turn 1 cannot be narrowed at all:
 *     `before_agent_start` fires INSIDE `prompt()` and may widen the tool set, but
 *     `createContextSnapshot()` freezes that turn's tools immediately after — there
 *     is no hook in between. A call-time check is the only correct guard there.
 *
 * Both are installed on the session and deliberately NOT unsubscribed: they must
 * outlive the `runAgent` call so resumed/steered turns stay scoped. pi's `dispose()`
 * clears `_eventListeners`, so they die with the session rather than leaking.
 *
 * Only meaningful when extensions are loaded — under `noExtensions`/`isolated` the
 * static `allowedToolNames` allowlist already gates the registry itself.
 */
export function installExtensionToolScope(
  session: AgentSession,
  ctx: {
    loader: DefaultResourceLoader;
    toolNames: string[];
    disallowedSet: Set<string> | undefined;
    extNames: Set<string>;
    narrowing: Map<string, Set<string>>;
    /** Bare `mcp__` entries from `tools:`; undefined leaves MCP tools to the rules above. */
    mcpToolPatterns: string[] | undefined;
    /**
     * Injected `customTools` to keep active regardless of the built-in list.
     *
     * Two kinds arrive here and they are blocked for different reasons: opt-in
     * nested-delegation tools share EXCLUDED_TOOL_NAMES' names, and
     * StructuredOutput is simply not a built-in, so neither survives a `keep`
     * seeded from `toolNames`.
     */
    readmitToolNames: Set<string>;
    /** Receives the scope check the child's nested-call gate extension applies. */
    nestedCallGate: NestedCallGate;
    /**
     * Resolves a `<inline:name>` child-session hook extension's canonical name when
     * the agent's `extensions:` / `exclude_extensions:` config admits `name`, `null`
     * when the hook stays handler-only, and `undefined` for non-hook extensions.
     */
    hookToolCanonicalName?: (extPath: string) => string | null | undefined;
  },
): void {
  const {
    loader,
    toolNames,
    disallowedSet,
    extNames,
    narrowing,
    mcpToolPatterns,
    readmitToolNames,
    nestedCallGate,
    hookToolCanonicalName,
  } = ctx;

  // The names allowed right now. Mirrors the `ext:` opt-in flip: when any `ext:`
  // selector is present, extension tools become an explicit allowlist — a loaded
  // extension not named by a selector contributes nothing (its handlers still ran),
  // and `ext:foo/bar` narrows `foo` to just `bar`.
  const inScope = (): Set<string> => {
    const keep = new Set(toolNames.filter((t) => !disallowedSet?.has(t)));
    const optInActive = extNames.size > 0;
    for (const extension of loader.getExtensions().extensions) {
      const hookCanon = hookToolCanonicalName?.(extension.path);
      if (hookCanon === null) continue;
      const canons = hookCanon !== undefined ? [hookCanon] : extensionCanonicalNames(extension.path);
      if (optInActive && !canons.some((c) => extNames.has(c))) continue;
      // First alias that carries a narrowing set — a user won't narrow one
      // extension under two different names, so first-match is correct.
      const narrowed = canons.map((c) => narrowing.get(c)).find(Boolean);
      for (const name of extension.tools.keys()) {
        if (narrowed && !narrowed.has(name)) continue;
        if (disallowedSet?.has(name)) continue;
        keep.add(name);
      }
    }
    // Bare `mcp__` entries, as in pi's `--tools`: only matching MCP tools stay, from
    // whichever extension serves them (pi's MCP or an adapter), even one the `ext:`
    // opt-in left out — and so do the bridges that reach them.
    if (mcpToolPatterns) {
      for (const name of keep) {
        if (isMcpToolName(name) && !matchesToolPattern(name, mcpToolPatterns)) keep.delete(name);
      }
      for (const extension of loader.getExtensions().extensions) {
        for (const name of extension.tools.keys()) {
          if (disallowedSet?.has(name)) continue;
          if (MCP_BRIDGE_TOOL_NAMES.has(name) || matchesToolPattern(name, mcpToolPatterns)) keep.add(name);
        }
      }
    }
    for (const name of EXCLUDED_TOOL_NAMES) keep.delete(name);
    // Injected tools are legitimately active for this agent — re-admit them so
    // the renarrow keeps them in the active set and beforeToolCall doesn't
    // block them. Already vetted against `disallowed_tools` by the caller,
    // which is the only place that knows which kind may be taken back.
    for (const name of readmitToolNames) keep.add(name);
    return keep;
  };

  // Names this agent selects explicitly: its built-ins, injected tools, `ext:foo/bar`
  // narrowings and exact `mcp__` entries. pi activates a named tool even when it is
  // `defaultActive: false`, as `--tools` does.
  const named = new Set([
    ...toolNames,
    ...readmitToolNames,
    ...[...narrowing.values()].flatMap((s) => [...s]),
    ...(mcpToolPatterns ?? []).filter((p) => !p.includes("*")),
  ]);

  // Activate what pi itself would: only tools declared to the model (`direct`/
  // `model-only` exposure), and of those only named ones or ones not opted out
  // with `defaultActive: false`. `codemode`/`deferred` tools (pi's MCP tools by
  // default) stay undeclared until their extension or `tool_search` activates
  // them — so an already-active tool is kept, or turn_end would undo that.
  const renarrow = () => {
    const allowed = inScope();
    const current = session.getActiveToolNames();
    const active = new Set(current);
    const next = session
      .getAllTools()
      .filter(({ name, exposure = "direct" }) => {
        if (!allowed.has(name)) return false;
        if (active.has(name)) return true;
        if (exposure !== "direct" && exposure !== "model-only") return false;
        return named.has(name) || session.getToolDefinition(name)?.defaultActive !== false;
      })
      .map((t) => t.name);
    // setActiveToolsByName unconditionally rebuilds the system prompt, so skip
    // the no-op that steady-state turns would otherwise pay for every turn.
    if (next.length !== current.length || next.some((n, i) => n !== current[i])) {
      session.setActiveToolsByName(next);
    }
  };

  // Activate what registered during session_start (eager MCP servers); pi would
  // otherwise leave only its four default built-ins active at turn 1.
  renarrow();

  session.subscribe((event: AgentSessionEvent) => {
    if (event.type === "turn_end") renarrow();
  });

  nestedCallGate.allows = (name) => inScope().has(name);

  const priorBeforeToolCall = session.agent.beforeToolCall;
  session.agent.beforeToolCall = async (context, signal) => {
    if (!inScope().has(context.toolCall.name)) {
      return {
        block: true,
        reason: `Tool "${context.toolCall.name}" is not available to this subagent.`,
      };
    }
    return priorBeforeToolCall?.(context, signal);
  };
}

/** Set once the child's tool scope is installed; until then the gate admits everything. */
type NestedCallGate = { allows?: (name: string) => boolean };

/**
 * Inline extension that applies the subagent's tool scope to calls a tool makes
 * through `ctx.executeTool()` — codemode scripts calling MCP tools. pi runs those
 * past extensions' `tool_call` handlers only, never `agent.beforeToolCall`, and
 * every registered `codemode`/`deferred` tool is callable there whether or not
 * it is in scope.
 */
const SCOPE_GATE_NAME = "pi-subagents-scope";

function scopeGateExtension(gate: NestedCallGate): InlineExtension {
  return {
    name: SCOPE_GATE_NAME,
    hidden: true,
    factory: (ext) => {
      ext.on("tool_call", (event) =>
        gate.allows?.(event.toolName) === false
          ? { block: true, reason: `Tool "${event.toolName}" is not available to this subagent.` }
          : undefined,
      );
    },
  };
}

/** Default max turns. undefined = unlimited (no turn limit). */
let defaultMaxTurns: number | undefined;

/** Normalize max turns. undefined or 0 = unlimited, otherwise minimum 1. */
export function normalizeMaxTurns(n: number | undefined): number | undefined {
  if (n == null || n === 0) return undefined;
  return Math.max(1, n);
}

/** Get the default max turns value. undefined = unlimited. */
export function getDefaultMaxTurns(): number | undefined { return defaultMaxTurns; }
/** Set the default max turns value. undefined or 0 = unlimited, otherwise minimum 1. */
export function setDefaultMaxTurns(n: number | undefined): void { defaultMaxTurns = normalizeMaxTurns(n); }

/**
 * The turn limit a run of `type` will actually enforce: an explicit value if the
 * caller supplied one, else the agent's own `max_turns`, else the project
 * default. `undefined` = unlimited.
 *
 * Exported because the widget's turn counter (`↻3≤20`) has to predict this
 * before the run starts, and a second copy of the expression would drift from
 * the one below that enforces it.
 */
export function resolveEffectiveMaxTurns(type: string, explicit?: number): number | undefined {
  return normalizeMaxTurns(explicit ?? getAgentConfig(type)?.maxTurns ?? defaultMaxTurns);
}

/**
 * Project default for `persist_session`, from the `rememberAgents` setting.
 * On by default: a persisted session is what lets `@handle` reopen an agent's
 * conversation after its record has been evicted, which is the whole point of
 * addressing an agent by a name that outlives one run. Per-agent frontmatter
 * still overrides it in both directions.
 */
let rememberAgents = true;

/** Whether subagent sessions are persisted by default. */
export function getRememberAgents(): boolean { return rememberAgents; }
/** Set whether subagent sessions are persisted by default. */
export function setRememberAgents(b: boolean): void { rememberAgents = b; }

/** Additional turns allowed after the soft limit steer message. */
let graceTurns = 5;

/** Get the grace turns value. */
export function getGraceTurns(): number { return graceTurns; }
/** Set the grace turns value (minimum 1). */
export function setGraceTurns(n: number): void { graceTurns = Math.max(1, n); }

/** Info about a tool event in the subagent. */
export interface ToolActivity {
  type: "start" | "end";
  toolName: string;
}

export interface RunOptions {
  /** ExtensionAPI instance — used for pi.exec() instead of execSync. */
  pi: ExtensionAPI;
  /** Manager-assigned id; suffixes session name to disambiguate parallel spawns (e.g. `recon#a1b2c3d4`). */
  agentId?: string;
  model?: Model<any>;
  maxTurns?: number;
  signal?: AbortSignal;
  /** Applies only when the agent file leaves `isolated:` unset — frontmatter is authoritative. */
  isolated?: boolean;
  inheritContext?: boolean;
  thinkingLevel?: ThinkingLevel;
  /** A launcher already selected an approved worker model with this thinking pin. */
  foremanThinking?: ThinkingLevel;
  /** Set only by the manager for a pinned, session-owned Arena run. */
  foremanArena?: boolean;
  /** Pin OpenAI-style service tier on every request of this session. */
  serviceTier?: ServiceTierInput;
  /**
   * Reopen this pi session file rather than starting an empty conversation.
   * `createAgentSession` seeds itself from whatever its SessionManager holds,
   * so pointing it at an existing file rehydrates that agent's history and the
   * prompt continues it. The conversation keeps its own model (when the
   * registry still has it) and thinking level unless `model` / `thinkingLevel`
   * is passed; tools, system prompt and turn caps are still resolved from the
   * agent type's *current* definition.
   */
  resumeSessionFile?: string;
  /**
   * With `resumeSessionFile`: open the file in place even when another parent
   * owns it, instead of forking a copy (manager resume, RPC reopen).
   */
  keepSessionModel?: boolean;
  /**
   * Extra top-level keys merged into the child's `pi-extensions.session-link`
   * entry. Validated by the spawn boundary (plain JSON, no standard-field keys).
   */
  linkData?: Record<string, unknown>;
  /**
   * True when another agent spawned this one. Only top-level agents get a
   * handle, so only they can be reopened by name — which is the whole reason
   * `rememberAgents` persists a session at all. A nested run's transcript would
   * be unreachable by anything, so it stays in memory unless its own
   * frontmatter asks otherwise.
   */
  nested?: boolean;
  /**
   * True when a workflow run spawned this agent. Its final text is the value
   * `agent()` resolves to rather than a report a person reads, and the prompt
   * says so — but only when `structuredOutput` is unset, since that child
   * already has a `StructuredOutput` tool to answer through and two competing
   * "this is how you return your answer" instructions is worse than one.
   */
  workflow?: boolean;
  /** Override working directory (e.g. for worktree isolation). */
  cwd?: string;
  /**
   * Directory the worktree copy was created from. Set only when `cwd` points
   * into a worktree — the prompt then tells the agent to stay in the copy
   * instead of following the inherited parent prompt back to the main tree.
   */
  worktreeBase?: string;
  /**
   * Where .pi config is discovered (project extensions, skills, pi settings,
   * agent memory). Default: same as the working directory. The manager sets
   * this to the parent session's cwd when `SpawnOptions.cwd` points the
   * working directory elsewhere — the agent works *there* but carries the
   * parent project's config (the target's `.pi` extensions never execute).
   *
   * WARNING for future callers: if you pass `cwd` pointing at a directory the
   * user didn't open, you almost certainly must pass `configCwd` too —
   * omitting it makes the target's `.pi` extensions execute in this process.
   * (Worktree isolation is the one intentional exception: its copy IS the
   * parent's repo, so config resolving inside it is correct.)
   */
  configCwd?: string;
  /** Called on tool start/end with activity info. */
  onToolActivity?: (activity: ToolActivity) => void;
  /** Called on streaming text deltas from the assistant response. */
  onTextDelta?: (delta: string, fullText: string) => void;
  onSessionCreated?: (session: AgentSession) => void;
  /** Called at the end of each agentic turn with the cumulative count. */
  onTurnEnd?: (turnCount: number) => void;
  /**
   * Called once per assistant message_end with that message's usage delta.
   * Lets callers maintain a lifetime accumulator that survives compaction
   * (which replaces session.state.messages and resets stats-derived sums).
   *
   * `cost` is pi's own `usage.cost.total` for that message — priced from the
   * model's rates, so it is 0 (not missing) for a model pi has no pricing for.
   * We never price anything ourselves; every dollar figure this extension shows
   * or reports traces back to this field.
   */
  onAssistantUsage?: (usage: LifetimeUsage) => void;
  /**
   * Called when the session successfully compacts. `tokensBefore` is upstream's
   * pre-compaction context size estimate. Aborted compactions don't fire.
   */
  onCompaction?: (info: { reason: "manual" | "threshold" | "overflow"; tokensBefore: number }) => void;
  /**
   * Make this child report through a `StructuredOutput` tool built from this
   * schema, and put the validated payload on {@link RunResult.structuredJson}.
   *
   * Already compiled by the caller, so a schema this runtime cannot validate
   * fails at the call that wrote it rather than inside the child.
   */
  structuredOutput?: CompiledSchema;
  /** Runtime bridge for opt-in child-safe nested delegation. */
  nestedRuntime?: {
    manager: NestedAgentManager;
    parentAgentId: string;
    depth: number;
    maxSubagentDepth?: number;
  };
  /**
   * Link-entry metadata for child-session hooks: the spawner's tool call (the
   * Agent call, or the workflow call for a workflow child), the owning agent
   * and workflow, and the spawn description.
   */
  parentToolCallId?: string;
  parentAgentId?: string;
  workflowId?: string;
  description?: string;
  /** Root session id whose model/thinking overrides apply; omitted = persistent overrides only. */
  rootSessionId?: string;
}

export interface RunResult {
  responseText: string;
  session: AgentSession;
  /** True if the agent was hard-aborted (max_turns + grace exceeded). */
  aborted: boolean;
  /** True if the agent was steered to wrap up (hit soft turn limit) but finished in time. */
  steered: boolean;
  /**
   * A failure message for the run's FINAL assistant turn, when that turn failed:
   * a provider error (stopReason "error"), or a "length" stop that produced no
   * text (a silent max-token death). pi resolves an exhausted-retries failure
   * normally instead of rejecting, so without this the manager would report such
   * a run as completed — with an empty result, or worse, an earlier turn's text
   * presented as the answer (#144). Undefined for a clean stop, or a "length"
   * stop that produced text (a legitimate truncated answer).
   */
  failure?: string;
  /**
   * The validated `StructuredOutput` payload as canonical JSON, when the caller
   * asked for a schema and the child produced one.
   *
   * Deliberately not folded into {@link responseText}: `record.result` picks up
   * a worktree branch note on the way out, which would leave the caller with
   * unparseable JSON, and merging the two would make "produced structured
   * output" indistinguishable from "happened to answer in JSON".
   */
  structuredJson?: string;
  /** Whether the extra structured-output prompt had to be sent. */
  structuredRetried?: boolean;
}

/**
 * Subscribe to a session and collect the last assistant message text and the
 * completed assistant messages of this run. The latter survive compaction,
 * which replaces `session.messages` and can invalidate the pre-prompt index.
 * Returns an object with a `getText()` getter and an `unsubscribe` function.
 */
function collectResponseText(session: AgentSession) {
  let text = "";
  const messages: AgentSession["messages"] = [];
  const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
    // message_start also fires for user and toolResult messages — resetting on
    // those would wipe assistant text already collected. Reset only when a new
    // ASSISTANT message begins, so getText() is the last assistant message's text.
    if (event.type === "message_start" && event.message.role === "assistant") {
      text = "";
    }
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      text += event.assistantMessageEvent.delta;
    }
    if (event.type === "message_end" && event.message.role === "assistant" && Array.isArray(event.message.content)) {
      messages.push(event.message);
    }
  });
  return { getText: () => text, messages, unsubscribe };
}

/**
 * Get the last non-empty assistant text produced during THIS invocation.
 * `startIndex` bounds a scan of session history to the count captured before the
 * prompt, so the walk-back never crosses into a previous turn: on a resume whose
 * new turn failed empty, this returns "" instead of the prior turn's answer
 * (#144). Completed `message_end` events from this run use startIndex 0 and do
 * not depend on compaction-sensitive session indices. Defaults to 0 (a fresh
 * spawn, where the whole history belongs to this run).
 */
function getLastAssistantText(messages: AgentSession["messages"], startIndex = 0): string {
  for (let i = messages.length - 1; i >= startIndex; i--) {
    const msg = messages[i];
    if (msg.role !== "assistant") continue;
    const text = extractText(msg.content).trim();
    if (text) return text;
  }
  return "";
}

/**
 * Error message of THIS invocation's final assistant message, when that turn
 * failed. Two failure shapes, both keyed off how the final turn STOPPED:
 *   - stopReason "error": a provider failure pi resolved instead of rejecting
 *     (any text; partial output is surfaced separately).
 *   - stopReason "length" with NO text: a silent max-token death — the run hit
 *     the output-token ceiling before writing anything, which would otherwise
 *     land as a "completed" run with an empty result (the #144 symptom).
 * Everything else completes: a clean "stop"/"toolUse" final, and — crucially — a
 * "length" stop that DID produce text (a legitimate truncated-but-useful answer).
 * "aborted" is handled by the manager's abort flag / "stopped" guard, not here.
 * History scans are bounded by `startIndex` (like the text fallback) so a resume
 * that produced no assistant message of its own never inherits a PRIOR turn's
 * stop reason. Completed `message_end` events from this run need no such bound.
 */
function finalTurnError(messages: AgentSession["messages"], startIndex = 0): string | undefined {
  for (let i = messages.length - 1; i >= startIndex; i--) {
    const msg = messages[i];
    if (msg.role !== "assistant") continue;
    if (msg.stopReason === "error") {
      return (msg as { errorMessage?: string }).errorMessage?.trim() || "provider error with no output";
    }
    if (msg.stopReason === "length" && !extractText(msg.content).trim()) {
      return "run hit the output token limit before producing any text";
    }
    return undefined;
  }
  return undefined;
}

/** The error for a tool-requiring run that called no tool. */
export function noToolUseFailure(type: string): string {
  return `${type} finished without calling any tool, though its role requires tools; the model may not have `
    + "received its tool definitions. Its reply is kept below. Retry, or check the model route.";
}

/**
 * Guard for agents with `require_tool_use`: counts the spawn run's tool calls
 * and, when it started with at least one active tool yet called none, yields a
 * failure. Only the first run is checked: a resume may rightly answer a
 * follow-up in text alone. Call right before prompting, once the tool scope is
 * settled. A run
 * that is aborted or stopped is settled by the manager's precedence first; the
 * failure is only reported for a run whose signal did not fire.
 */
function trackRequiredToolUse(session: AgentSession, type: SubagentType, signal?: AbortSignal) {
  const required = getAgentConfig(type)?.requireToolUse === true
    && (session.getActiveToolNames?.()?.length ?? 0) > 0;
  if (!required) return { unsubscribe: () => {}, failure: () => undefined as string | undefined };
  let calls = 0;
  const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
    if (event.type === "tool_execution_end") calls++;
  });
  return {
    unsubscribe,
    failure: () => calls === 0 && signal?.aborted !== true ? noToolUseFailure(type) : undefined,
  };
}

/** The per-run callbacks a spawn and a resume share, plus the resolved turn limit. */
type RunObserverOptions = Pick<RunOptions, "onTurnEnd" | "onTextDelta" | "onToolActivity" | "onAssistantUsage" | "onCompaction"> & {
  /** Already resolved: undefined = unlimited. */
  maxTurns?: number;
};

/**
 * Observe one prompt of a session — a spawn's or a resume's — and enforce its
 * turn limit: steer once at `maxTurns`, hard-abort after the grace turns.
 * `steered` / `aborted` are live fields, read while the prompt is still in
 * flight (the structured-output retry) and after it settles (the result).
 * Shared by `runAgent` and `resumeAgent` so a resumed run is bounded exactly
 * like the first one (#368).
 */
function observeRun(session: AgentSession, options: RunObserverOptions) {
  let turnCount = 0;
  let currentMessageText = "";
  const run = {
    steered: false,
    aborted: false,
    unsubscribe: () => {},
  };
  run.unsubscribe = session.subscribe((event: AgentSessionEvent) => {
    if (event.type === "turn_end") {
      turnCount++;
      options.onTurnEnd?.(turnCount);
      if (options.maxTurns != null) {
        if (!run.steered && turnCount >= options.maxTurns) {
          run.steered = true;
          session.steer("You have reached your turn limit. Wrap up immediately — provide your final answer now.");
        } else if (run.steered && turnCount >= options.maxTurns + graceTurns) {
          run.aborted = true;
          session.abort();
        }
      }
    }
    if (event.type === "message_start") {
      currentMessageText = "";
    }
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      currentMessageText += event.assistantMessageEvent.delta;
      options.onTextDelta?.(event.assistantMessageEvent.delta, currentMessageText);
    }
    if (event.type === "tool_execution_start") {
      options.onToolActivity?.({ type: "start", toolName: event.toolName });
    }
    if (event.type === "tool_execution_end") {
      options.onToolActivity?.({ type: "end", toolName: event.toolName });
    }
    if (event.type === "message_end" && event.message.role === "assistant") {
      const u = (event.message as any).usage;
      if (u) options.onAssistantUsage?.({
        input: u.input ?? 0,
        output: u.output ?? 0,
        cacheWrite: u.cacheWrite ?? 0,
        cacheRead: u.cacheRead ?? 0,
        cost: u.cost?.total ?? 0,
      });
    }
    if (event.type === "compaction_end" && !event.aborted && event.result) {
      options.onCompaction?.({ reason: event.reason, tokensBefore: event.result.tokensBefore });
    }
  });
  return run;
}

/** Resolve a configured session directory relative to the agent's working directory. */
function resolveConfiguredSessionDir(sessionDir: string | undefined, cwd: string): string | undefined {
  if (!sessionDir) return undefined;
  if (sessionDir === "~" || sessionDir.startsWith("~/")) return resolve(homedir(), sessionDir.slice(2));
  if (isAbsolute(sessionDir)) return sessionDir;
  return resolve(cwd, sessionDir);
}

/** Where a child's session file goes: agent frontmatter, then the environment, then settings. */
/**
 * The directory every persisted top-level child of `type` lands under: the
 * configured session dir (agent frontmatter, environment, settings — as
 * `runAgent` resolves it), else pi's sessions root, which holds the per-cwd
 * default directories `SessionManager.create` derives. `cwd` is the child's
 * working directory; config is read from the parent session's project.
 */
export function resolveChildSessionRoot(type: string, ctx: ExtensionContext, cwd: string): string {
  const agentDir = getAgentDir();
  const settingsManager = SettingsManager.create(ctx.cwd, agentDir, { projectTrusted: trustsChildProject(ctx, ctx.cwd) });
  return resolveChildSessionDir(getAgentConfig(type)?.sessionDir, cwd, settingsManager) ?? join(agentDir, "sessions");
}

export function resolveChildSessionDir(
  agentSessionDir: string | undefined,
  cwd: string,
  settingsManager: SettingsManager,
): string | undefined {
  return resolveConfiguredSessionDir(agentSessionDir, cwd)
    ?? process.env.PI_CODING_AGENT_SESSION_DIR
    ?? settingsManager.getSessionDir?.();
}

function isProcessesExtension(extension: LoadExtensionsResult["extensions"][number]): boolean {
  return extension.tools.has("bash") && extension.tools.has("process_start") && extensionCanonicalNames(extension.path).includes("processes");
}

/**
 * `/fork` and `/clone` copy saved agent records. Continue a different parent's
 * child in a separate file. Pi may point a fork's header at the source child,
 * so prefer the most recent link and consult the header only on older files.
 */
function reopenSession(
  file: string,
  parent: ParentSession,
  sessionDir: string | undefined,
  inPlace?: boolean,
): SessionManager {
  const opened = SessionManager.open(file, sessionDir);
  if (inPlace) return opened;
  const link = latestSessionLink(opened);
  const owner = opened.getHeader()?.parentSession;
  const sameOwner = link ? sameParent(link, parent) : owner === undefined || owner === parent.parentSessionFile;
  if (sameOwner) return opened;
  return SessionManager.forkFrom(file, opened.getCwd(), sessionDir, { parentSession: parent.parentSessionFile });
}

export async function runAgent(
  ctx: ExtensionContext,
  type: SubagentType,
  prompt: string,
  options: RunOptions,
): Promise<RunResult> {
  options.signal?.throwIfAborted();
  const config = getConfig(type);
  // A continuation keeps its conversation's model and thinking level (restored
  // below), so no session binding applies to it — not even to fail it.
  const continuesConversation = options.resumeSessionFile !== undefined;
  const sessionId = continuesConversation ? undefined : options.rootSessionId;
  const agentConfig = getAgentConfig(type, sessionId);
  // The registry may have reloaded while this worker queued or Git copied it.
  if (options.foremanArena && (!isModelVisible(agentConfig) || agentConfig?.isolated === false
    || agentConfig?.isolation === "off" || !options.worktreeBase || !options.cwd)) {
    throw new Error("Foreman Arena requires an enabled, visible, isolated worker in a worktree.");
  }

  // Resolve working directory: worktree override > parent cwd
  const effectiveCwd = normalizeOptionalString(options.cwd) ?? ctx.cwd;
  // Filesystem work happens in effectiveCwd; config discovery in configCwd.
  // They differ only for SpawnOptions.cwd spawns (config stays with the parent).
  const configCwd = normalizeOptionalString(options.configCwd) ?? effectiveCwd;

  const env = await detectEnv(options.pi, effectiveCwd);
  options.signal?.throwIfAborted();

  // Get parent system prompt for append-mode agents, without the sections the
  // child session renders itself (skills, cwd, extension sections).
  const parentSystemPrompt = inheritableParentPrompt(ctx.getSystemPrompt(), ctx.cwd);

  // Build prompt extras (memory, skill preloading)
  const extras: PromptExtras = {};
  if (options.worktreeBase) extras.worktreeBase = options.worktreeBase;
  if (options.workflow && !options.structuredOutput) extras.workflowChild = true;

  // Resolved here, not by each caller: mention and RPC spawns pass no `isolated`,
  // and the agent file's value must hold on every path.
  const isolated = agentConfig?.isolated ?? options.isolated;
  // Resolve extensions/skills: isolated overrides to false
  const extensions = isolated ? false : config.extensions;
  // Nulling excludes under isolated also suppresses the orphaned-exclude warning —
  // isolation is an intentional override, not a misconfiguration.
  const excludeExtensions = isolated ? undefined : config.excludeExtensions;
  const skills = isolated ? false : config.skills;

  // Skill preloading: when skills is string[], preload their content into prompt
  if (Array.isArray(skills)) {
    const loaded = preloadSkills(skills, configCwd);
    if (loaded.length > 0) {
      extras.skillBlocks = loaded;
    }
  }

  let toolNames = getToolNamesForType(type);

  // Persistent memory: detect write capability and branch accordingly.
  // Account for disallowedTools — a tool in the base set but on the denylist is not truly available.
  if (agentConfig?.memory) {
    const existingNames = new Set(toolNames);
    const denied = agentConfig.disallowedTools ? new Set(agentConfig.disallowedTools) : undefined;
    const effectivelyHas = (name: string) => existingNames.has(name) && !denied?.has(name);
    const hasWriteTools = effectivelyHas("write") || effectivelyHas("edit");

    if (hasWriteTools) {
      // Read-write memory: add any missing memory tool names (read/write/edit)
      const extraNames = getMemoryToolNames(existingNames);
      if (extraNames.length > 0) toolNames = [...toolNames, ...extraNames];
      extras.memoryBlock = buildMemoryBlock(agentConfig.name, agentConfig.memory, configCwd);
    } else {
      // Read-only memory: only add read tool name, use read-only prompt
      const extraNames = getReadOnlyMemoryToolNames(existingNames);
      if (extraNames.length > 0) toolNames = [...toolNames, ...extraNames];
      extras.memoryBlock = buildReadOnlyMemoryBlock(agentConfig.name, agentConfig.memory, configCwd);
    }
  }

  // `context_files: true` loads the child's own AGENTS.md chain. In append mode
  // the child then builds its own Pi prompt (tools, guidelines, its context
  // files, skills) with this agent's text as an addendum: the parent's prompt
  // carries the PARENT's context files, which belong to another directory.
  const loadContextFiles = agentConfig?.contextFiles === true;
  const ownPrompt = loadContextFiles && agentConfig?.promptMode === "append";
  const disallowedSet = agentConfig?.disallowedTools
    ? new Set(agentConfig.disallowedTools)
    : undefined;

  // Nested delegation tools (opt-in, ownership-scoped). Empty unless the agent
  // set `allowed_subagents` and a nestedRuntime was provided — and never when
  // isolated. Their names collide with EXCLUDED_TOOL_NAMES by design, so the
  // scoping below re-admits them explicitly (registry deny + active-set narrow).
  // Decided before the prompt is built, which says so when the agent delegates.
  const effectiveMaxDepth = options.nestedRuntime?.maxSubagentDepth ?? getMaxSubagentDepth();
  // At (or past) the cap this agent can never spawn, so it can never own a child
  // to fetch from or steer either — inject nothing rather than three tools whose
  // every call is an error. This is also what makes `maxSubagentDepth` 0/1 mean
  // "nesting off" instead of "nesting always fails".
  const nestedRuntime = options.nestedRuntime && options.nestedRuntime.depth < effectiveMaxDepth
    ? options.nestedRuntime
    : undefined;
  // A workflow agent running a built-in (`worker` is what an untyped agent()
  // gets) does not delegate: Claude Code's `workflow-subagent` drops the
  // Agent tool, and the workflow script is what fans out. A custom agent's own
  // `allowed_subagents` still applies.
  const builtinInWorkflow = options.workflow === true && agentConfig?.isDefault === true;
  const nestedTools = agentConfig?.allowedSubagents && nestedRuntime && !isolated && !builtinInWorkflow
    ? createNestedSubagentTools({
        manager: nestedRuntime.manager,
        pi: options.pi,
        parentAgentId: nestedRuntime.parentAgentId,
        depth: nestedRuntime.depth,
        maxSubagentDepth: effectiveMaxDepth,
        allowedSubagents: agentConfig.allowedSubagents,
        configCwd,
      })
    : [];
  const nestedToolNames = new Set(nestedTools.map(tool => tool.name));
  // Only where a built-in (locally `worker`) can actually spawn — not in a
  // workflow, at the depth cap, isolated, or with `Agent` disallowed.
  if (agentConfig?.isDefault && nestedToolNames.has("Agent") && !disallowedSet?.has("Agent")) {
    extras.delegationGuideline = true;
  }

  // Build system prompt from agent config
  let systemPrompt: string;
  if (agentConfig) {
    systemPrompt = buildAgentPrompt(agentConfig, effectiveCwd, env, parentSystemPrompt, extras, { addendumOnly: ownPrompt });
  } else {
    // Direct runner callers may bypass registry dispatch; use the built-in worker prompt.
    const fallback = DEFAULT_AGENTS.get("worker");
    if (!fallback) throw new Error(`No fallback config available for unknown type "${type}"`);
    systemPrompt = buildAgentPrompt({ ...fallback, name: type }, effectiveCwd, env, parentSystemPrompt, extras);
  }

  // When skills is string[], we've already preloaded them into the prompt.
  // Still pass noSkills: true since we don't need the skill loader to load them again.
  const noSkills = skills === false || Array.isArray(skills);

  const agentDir = getAgentDir();

  // Extension loading:
  // - true  → all default-discovered extensions
  // - false → none (noExtensions)
  // - string[] → loader-level allowlist. Bare names keep the matching
  //   default-discovered extension; path entries load that extension fresh;
  //   "*" keeps all default-discovered extensions. Excluded extensions never
  //   bind handlers or register tools (their factory still runs once).
  //
  // Suppress AGENTS.md/CLAUDE.md and APPEND_SYSTEM.md — upstream's
  // buildSystemPrompt() re-appends both AFTER systemPromptOverride, which
  // would defeat prompt_mode: replace and isolated: true. Parent context, if
  // wanted, reaches the subagent via prompt_mode: append (parentSystemPrompt
  // is embedded in systemPromptOverride) or inherit_context (conversation).
  // `ext:` selectors from the `tools:` CSV narrow which extension tools surface to
  // the LLM. They do NOT control loading — `extensions:` is the sole authority for
  // which extensions load. `ext:foo` against an extension that `extensions:` excluded
  // is an orphan and warns after reload. `isolated` means no extension tools at all.
  const { extNames, narrowing } = parseExtSelectors(
    isolated ? [] : (agentConfig?.extSelectors ?? []),
  );
  const noExtensions = extensions === false;
  // Loaded into every child whatever its extension mode, after everything else.
  const childSessionHooks = getChildSessionHooks();
  const hookExtensionPaths = new Set(childSessionHooks.map((hook) => `<inline:${hook.name}>`));
  const workspaceHook = hookExtensionPaths.has("<inline:workspace>");
  const bashHook = hookExtensionPaths.has("<inline:processes-sandbox>");

  // Every spawn, nested or not, and every reopened session passes here. Paths are
  // dropped before parsing, so that none leaves its canonical name in `keepNames`.
  const extensionsSpec = Array.isArray(extensions)
    ? parseExtensionsSpec(admitExtensionEntries(extensions, config, ctx), configCwd)
    : undefined;
  const keepNames = extensionsSpec?.names ?? new Set<string>();
  // `exclude_extensions:` is a denylist applied AFTER the include set — exclude wins.
  // Plain canonical names only (case-insensitive). Note: excluded extensions'
  // factories still run once during reload() (see comment above) — exclusion
  // suppresses handler binding and tool registration; it is not a sandbox.
  const excludeNames = new Set((excludeExtensions ?? []).map((n) => n.toLowerCase()));
  const hasExcludes = excludeNames.size > 0;
  // Even an unrestricted worker may need to reconcile discovered extensions
  // with inline child hooks. With no discovery, only the hooks can be present.
  const loadAll = extensions === true || extensionsSpec?.wildcard === true;
  const additionalExtensionPaths = extensionsSpec?.paths.length ? extensionsSpec.paths : undefined;
  // Pre-filter discovered set, captured by the override — the exclude-typo warning
  // must compare against this, not the surviving set (absence from survivors is
  // an exclude *succeeding*).
  const hookToolCanonicalName = (extPath: string): string | null | undefined => {
    if (!hookExtensionPaths.has(extPath)) return undefined;
    // An override of an allowed built-in, never an independent tool grant.
    if (extPath === "<inline:processes-sandbox>") return null;
    const hookCanon = extPath.slice("<inline:".length, -1).toLowerCase();
    return !noExtensions && !excludeNames.has(hookCanon) && (loadAll || keepNames.has(hookCanon))
      ? hookCanon
      : null;
  };
  const admittedHookNames = new Set(
    [...hookExtensionPaths]
      .map((extPath) => hookToolCanonicalName(extPath))
      .filter((name): name is string => typeof name === "string"),
  );
  let discoveredNames: Set<string> | undefined;
  const extensionsOverride: ((base: LoadExtensionsResult) => LoadExtensionsResult) | undefined =
    noExtensions || (loadAll && !hasExcludes && !workspaceHook && !bashHook)
      ? undefined
      : (base) => {
          discoveredNames = new Set(base.extensions.flatMap((e) => extensionCanonicalNames(e.path)));
          const kept = base.extensions.filter((e) => {
            if (e.path === `<inline:${SCOPE_GATE_NAME}>`) return true;
            if (hookExtensionPaths.has(e.path)) return true;
            const canons = extensionCanonicalNames(e.path);
            if (workspaceHook && canons.includes("workspace")) return false;
            if (canons.some((n) => excludeNames.has(n))) return false;
            return loadAll || canons.some((n) => keepNames.has(n));
          });
          // Only a surviving Processes can replace the foreground hook. Pi
          // runs every factory before this override, including excluded ones.
          const fullProcesses = kept.some(isProcessesExtension);
          const extensions = fullProcesses ? kept.filter((e) => e.path !== "<inline:processes-sandbox>") : kept;
          // Pi diagnoses collisions before filtering. Remove only the two
          // expected diagnostics when one side of that pair was dropped.
          const errors = base.errors.filter(({ path, error }) => {
            if (path !== "<inline:workspace>" && path !== "<inline:processes-sandbox>") return true;
            const tool = path === "<inline:workspace>" ? "workspace" : "bash";
            const owner = base.extensions.find((e) => error === `Tool "${tool}" conflicts with ${e.path}`);
            return !owner || (extensions.includes(owner) && extensions.some((e) => e.path === path));
          });
          return { ...base, extensions, errors };
        };

  // The child inherits the session's project-trust decision. pi's SettingsManager
  // defaults to trusted, so without this a subagent in a project the user declined
  // to trust would load its `.pi` extensions and settings, and pi's built-in MCP
  // would start the stdio servers in its `.pi/mcp.json`. Files that appeared since
  // the session started were never decided on, and stay out as well.
  const projectTrusted = trustsChildProject(ctx, configCwd);
  const settingsManager = SettingsManager.create(configCwd, agentDir, { projectTrusted });
  // That trust covers the parent's project (`configCwd`), not a directory a spawn
  // was sent into. The session answers `ctx.isProjectTrusted()` for its own cwd,
  // which pi's MCP uses to read `<cwd>/.pi/mcp.json` — so a cross-directory session
  // keeps the parent project's settings but reports its cwd as untrusted. The
  // loader keeps the trusted manager: it loads the parent project's extensions.
  const sessionSettingsManager =
    resolve(effectiveCwd) === resolve(configCwd)
      ? settingsManager
      : Object.assign(SettingsManager.create(configCwd, agentDir, { projectTrusted }), {
          isProjectTrusted: () => false,
        });
  const nestedCallGate: NestedCallGate = {};

  const loader = new DefaultResourceLoader({
    settingsManager,
    // pi's CLI hands its built-in extensions to the loader it builds; this one starts
    // with none. Forwarded as `builtin:` resources they load as in the main session —
    // default-on, disabled by `-builtin:<name>` in settings — and the per-agent
    // allowlist filters them like any other extension. pi's `llama.cpp` built-in is
    // CLI-only (not exported). Fresh factories per spawn: MCP state lives in the closure.
    extensionFactories: [
      { name: "codemode", factory: createCodemodeExtension(), builtin: true, replaceable: true },
      { name: "tool-search", factory: createToolSearchExtension(), builtin: true, replaceable: true },
      { name: "mcp", factory: createMcpExtension(), builtin: true, replaceable: true },
      // Under `noExtensions` the static allowlist gates the registry itself.
      ...(noExtensions ? [] : [scopeGateExtension(nestedCallGate)]),
      ...childSessionHookFactories(childSessionHooks),
    ],
    // Mirrors pi's CLI: `--no-mcp` keeps MCP out of subagents too, and `--no-extensions`
    // keeps all the built-ins out. Discovered extensions still follow `extensions:`.
    disabledBuiltinExtensions: process.argv.some((a) => a === "--no-extensions" || a === "-ne")
      ? ["codemode", "tool-search", "mcp"]
      : process.argv.includes("--no-mcp")
        ? ["mcp"]
        : undefined,
    cwd: configCwd,
    agentDir,
    noExtensions,
    additionalExtensionPaths,
    extensionsOverride,
    noSkills,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: !loadContextFiles,
    // The loader's cwd is the config root (the parent's project for a `cwd`
    // spawn); context files come from where the child actually works.
    ...(loadContextFiles && {
      agentsFilesOverride: () => ({ agentsFiles: loadBoundedContextFiles(effectiveCwd, agentDir) }),
    }),
    // Own-prompt mode keeps pi's normal base (a discovered SYSTEM.md, else the
    // default with tools and guidelines) and APPEND_SYSTEM.md, as a main
    // session would, and appends this agent's text.
    ...(ownPrompt
      ? { appendSystemPromptOverride: (base: string[]) => [...base, systemPrompt] }
      : { systemPromptOverride: () => systemPrompt, appendSystemPromptOverride: () => [] }),
  });
  await runInChildSessionContext(() => loader.reload());
  options.signal?.throwIfAborted();
  const loaded = loader.getExtensions().extensions;
  const workspace = loaded.find((e) => e.path === "<inline:workspace>" || extensionCanonicalName(e.path) === "workspace");
  const processes = loaded.find((e) => isProcessesExtension(e) || e.path === "<inline:processes-sandbox>");
  if (workspaceHook && !workspace) {
    throw new Error("Could not load the Workspace child-session hook.");
  }

  // Plain entries in `tools:` are expected to be built-in names (extension tools
  // go through `ext:`), so an unknown name there is unambiguously a typo. Previously
  // this produced a silently broken agent (#75) — pi-mono accepted the bogus name
  // into the allowlist, then dropped it at registration with no signal back.
  if (agentConfig?.builtinToolNames?.length) {
    const knownBuiltins = new Set(BUILTIN_TOOL_NAMES);
    for (const name of agentConfig.builtinToolNames) {
      if (!knownBuiltins.has(name)) {
        options.onToolActivity?.({
          type: "end",
          toolName: `tools-error:tool "${name}" requested by agent "${type}" is not a known built-in`,
        });
      }
    }
  }
  // MCP tools come from extensions, so with none loaded these entries cannot match.
  if (agentConfig?.mcpToolPatterns && noExtensions) {
    options.onToolActivity?.({
      type: "end",
      toolName: `tools-error:${agentConfig.mcpToolPatterns.join(", ")} requested by agent "${type}" need extensions, but it loads none`,
    });
  }

  // A subagent spawns mid-task, so a bad `extensions:`/`ext:` entry warns rather
  // than aborts. Two distinct misconfigurations to catch:
  //   - `extensions: [foo]` but no extension named foo was discovered (typo or
  //     path that failed to load — path entries fold their canonical name into
  //     `keepNames`, so this covers them too).
  //   - `tools: ext:foo` but foo isn't in the loaded set (because `extensions:`
  //     didn't include it). Since v0.9, `ext:` no longer pulls extensions in;
  //     loading is `extensions:`-authoritative.
  // An exclude_extensions: alongside extensions: false is contradictory — nothing
  // loads, so there is nothing to exclude.
  if (hasExcludes && noExtensions) {
    options.onToolActivity?.({
      type: "end",
      toolName: `extension-error:exclude_extensions has no effect for agent "${type}" — extensions: false loads nothing`,
    });
  }
  // Exclude typo check: compares against the PRE-filter discovered set (an excluded
  // name absent from the surviving set is the exclude working as intended). Also
  // flags path-like and "*" entries — excludes are plain names only.
  // Package defaults may exclude optional ambient extensions that are not installed.
  if (hasExcludes && discoveredNames && agentConfig?.isDefault !== true) {
    for (const name of excludeNames) {
      if (!discoveredNames.has(name)) {
        options.onToolActivity?.({
          type: "end",
          toolName: `extension-error:exclude_extensions: "${name}" for agent "${type}" did not match any discovered extension`,
        });
      }
    }
  }
  // Built-in defaults may also target an optional ambient extension (`fff`)
  // that is absent in standalone or minimal environments.
  if ((keepNames.size > 0 || extNames.size > 0) && agentConfig?.isDefault !== true) {
    const survivingNames = new Set([
      ...loader
        .getExtensions()
        .extensions.filter((e) => !hookExtensionPaths.has(e.path))
        .flatMap((e) => extensionCanonicalNames(e.path)),
      ...admittedHookNames,
    ]);
    for (const name of keepNames) {
      if (!survivingNames.has(name)) {
        options.onToolActivity?.({
          type: "end",
          toolName: excludeNames.has(name)
            ? `extension-error:extension "${name}" is in both extensions: and exclude_extensions: for agent "${type}" — exclude wins`
            : `extension-error:extension "${name}" requested by agent "${type}" was not loaded`,
        });
      }
    }
    for (const name of extNames) {
      if (!survivingNames.has(name)) {
        options.onToolActivity?.({
          type: "end",
          toolName: `extension-error:ext:${name} referenced by agent "${type}" but extension "${name}" is not loaded (check extensions:/exclude_extensions:)`,
        });
      }
    }
  }

  // Resolve any choice left to the runner (e.g. the agent generator).
  // A launcher that supplied a model already checked its scope.
  const modelResolution = resolveSpawnModel({
    agentType: type,
    sessionId,
    config: { model: agentConfig?.model, displayName: agentConfig?.displayName },
    parentModel: ctx.model,
    modelRegistry: ctx.modelRegistry,
    cwd: ctx.cwd,
    explicitModel: options.model,
    configMatch: continuesConversation ? "lenient" : "exact",
    skipScope: continuesConversation || options.model != null,
  });
  if (!modelResolution.ok) throw new Error(modelResolution.message);
  const { model, scope } = modelResolution;
  if (scope.kind === "error") throw new Error(scope.message);
  if (scope.kind === "warn") ctx.ui.notify(scope.message, "warning");

  // Resolve thinking level: Foreman pin > session pin > explicit option > agent config >
  // parent session level. The pin is read on its own because the explicit
  // option outranks `agentConfig.thinking`.
  // Without the parent step, an unset level falls through to pi's
  // defaultThinkingLevel (e.g. "max") instead of matching the spawning session.
  // Undefined for a continuation, so pi restores the saved level.
  const explicitThinkingLevel = normalizeOptionalString(options.thinkingLevel) as ThinkingLevel | undefined;
  const configThinkingLevel = normalizeOptionalString(agentConfig?.thinking) as ThinkingLevel | undefined;
  const thinkingLevel = (continuesConversation ? undefined : options.foremanThinking ?? modelResolution.foremanThinking)
    ?? getSessionThinking(type, sessionId)
    ?? explicitThinkingLevel
    ?? (continuesConversation ? undefined : (configThinkingLevel ?? ctx.thinkingLevel));

  // The `agent({ schema })` contract: this child reports its answer by calling
  // StructuredOutput, and `structuredJson` below is what the caller reads. The
  // schema was already compiled by whoever asked for it, so a bad one failed
  // before any of this ran.
  const structuredCapture = options.structuredOutput ? createStructuredCapture() : undefined;
  const structuredTools = options.structuredOutput && structuredCapture
    ? [createStructuredOutputTool(options.structuredOutput, structuredCapture)]
    : [];
  const structuredToolNames = new Set(structuredTools.map(tool => tool.name));
  // Re-admitted together at every gate below. Kept as one set so a new injected
  // tool cannot be added to some of the three gates and forgotten at the rest.
  //
  // `disallowed_tools` is applied HERE rather than at the gates, because the two
  // kinds answer to it differently: a nested delegation tool is an opt-in the
  // agent's own frontmatter can take back, while StructuredOutput exists only
  // because this call asked for a schema — removing it would make the request
  // unsatisfiable by construction rather than merely restricted.
  const readmitToolNames = new Set([
    ...[...nestedToolNames].filter(name => !disallowedSet?.has(name)),
    ...structuredToolNames,
  ]);

  // As in Claude Code, refuse an agent whose `tools:` list resolved to nothing: with
  // no tool it can only narrate calls it cannot make. Extension tools register after
  // spawn (MCP once its servers connect), so they count as possible whenever an
  // extension they could come from loaded, or any `mcp__` entry can reach a bridge.
  const loadedNames = new Set([
    ...loader
      .getExtensions()
      .extensions.filter((e) => e.path !== `<inline:${SCOPE_GATE_NAME}>` && !hookExtensionPaths.has(e.path))
      .flatMap((e) => extensionCanonicalNames(e.path)),
    ...admittedHookNames,
  ]);
  const unrecognized = agentConfig?.builtinToolNames?.filter((n) => !BUILTIN_TOOL_NAMES.includes(n)) ?? [];
  const unmatched = [...extNames].filter((n) => !loadedNames.has(n));
  // `extensions: false` and `isolated` load nothing, so `loadedNames` is empty then.
  const extensionToolsPossible =
    loadedNames.size > 0 &&
    (extNames.size === 0 || unmatched.length < extNames.size || !!agentConfig?.mcpToolPatterns);
  if (
    (unrecognized.length > 0 || unmatched.length > 0) &&
    toolNames.every((n) => !BUILTIN_TOOL_NAMES.includes(n) || disallowedSet?.has(n)) &&
    readmitToolNames.size === 0 &&
    !extensionToolsPossible
  ) {
    const reasons = [
      unrecognized.length > 0 ? `unrecognized [${unrecognized.join(", ")}]` : "",
      unmatched.length > 0
        ? `recognized but matched no tools in this session [${unmatched.map((n) => `ext:${n}`).join(", ")}]`
        : "",
    ].filter(Boolean);
    throw new Error(
      `Agent '${type}' would be spawned with zero tools — refusing. Its tools list resolved to nothing: ` +
        `${reasons.join("; ")}. Fix the agent's tools frontmatter or pass a different subagent_type.`,
    );
  }

  // ─── Tool scoping ───────────────────────────────────────────────────────
  //
  // Some extensions register their tools ASYNCHRONOUSLY, long after the
  // `loader.reload()` above: pi-mcp calls registerTool from `session_start`
  // (once its MCP servers connect), context-mode from `before_agent_start`.
  // That is deliberate on their part — eagerly spawning an MCP bridge during
  // extension discovery orphans child processes on pi's non-agent code paths
  // (--help, config, trust probing).
  //
  // So the tool set cannot be snapshotted here. pi's `allowedToolNames` gates
  // tool *registration* (`_refreshToolRegistry`'s `isAllowedTool`), not merely
  // the active set, and is frozen at construction — a name absent from the
  // snapshot is dropped forever, even once the tool actually registers (#125).
  //
  // Whenever extensions are in play we therefore:
  //   - leave `allowedToolNames` unset, so pi's live gate admits tools whenever
  //     they register;
  //   - express the name-stable, permanent part of the scope (our own
  //     orchestration tools, built-ins the agent didn't ask for, and
  //     `disallowedTools`) as `excludeTools`, which pi re-applies on every
  //     registry refresh;
  //   - enforce `ext:` narrowing on the ACTIVE set via the live `inScope()`
  //     predicate installed after bind — the active set is what the LLM sees,
  //     so a registry tool that is never activated is invisible and uncallable.
  //
  // `noExtensions`/`isolated` keeps the historical static allowlist: nothing
  // async can appear there, and a hard registry gate is the correct boundary.
  const builtinToolNameSet = new Set(toolNames);

  let sessionTools: string[] | undefined;
  let sessionExcludeTools: string[] | undefined;
  if (noExtensions) {
    // Strict allowlist: built-ins the agent asked for, plus any opt-in nested
    // tools (whose names would otherwise be dropped as EXCLUDED_TOOL_NAMES).
    sessionTools = [
      ...toolNames.filter(
        (t) => !EXCLUDED_TOOL_NAMES.includes(t) && !disallowedSet?.has(t),
      ),
      ...[...nestedToolNames].filter((t) => !disallowedSet?.has(t)),
      // Not filtered through `disallowedSet`, unlike the nested tools above:
      // the caller asked for a schema, and removing the only tool that can
      // satisfy it would make the request unsatisfiable by construction rather
      // than merely restricted.
      ...structuredToolNames,
    ];
  } else {
    // Deny the orchestration tools EXCEPT the nested ones this agent opted into —
    // those are injected as customTools and must survive the registry gate.
    const denyTools = new Set<string>(
      EXCLUDED_TOOL_NAMES.filter((t) => !nestedToolNames.has(t)),
    );
    // Keep only the built-ins the agent asked for — deny the rest.
    for (const name of BUILTIN_TOOL_NAMES) {
      if (!builtinToolNameSet.has(name)) denyTools.add(name);
    }
    if (disallowedSet) {
      // disallowed_tools wins even over an opt-in nested tool of the same name.
      // Not over StructuredOutput, though — see the allowlist branch above.
      for (const name of disallowedSet) {
        if (!structuredToolNames.has(name)) denyTools.add(name);
      }
    }
    sessionExcludeTools = [...denyTools];
  }

  const childSessionDir = resolveChildSessionDir(agentConfig?.sessionDir, effectiveCwd, settingsManager);
  // Frontmatter wins when it says anything; otherwise the project default,
  // which `rememberAgents` supplies for top-level agents only. Same precedence
  // as `outputTranscript`. A registered child-session hook needs every child
  // on disk, nested and `persist_session: false` ones included.
  const persistSession = childSessionHooks.length > 0
    || (agentConfig?.persistSession ?? (options.nested ? false : rememberAgents));
  const parent = parentSession(ctx);
  const sessionManager = options.resumeSessionFile
    // Reopening an existing conversation: the file already carries its own
    // header (cwd, parent) and history, so none of the create-time options
    // apply. `sessionDir` still matters for a later /new or /branch off it.
    ? reopenSession(options.resumeSessionFile, parent, childSessionDir, options.keepSessionModel)
    : persistSession
      ? SessionManager.create(effectiveCwd, childSessionDir, {
          // Optional metadata — it only nests the subagent under its spawner in
          // `/resume`. Until `rememberAgents` this ran solely for the rare
          // `persist_session: true` agent; now it runs for every spawn, so a
          // context without a session manager (a bare programmatic ctx) must
          // still persist rather than take the whole spawn down.
          parentSession: parent.parentSessionFile,
        })
      : SessionManager.inMemory(effectiveCwd);
  inheritProjectTrust(ctx, sessionManager);

  // A continuation keeps the conversation's model when it is still available.
  let sessionModel = model;
  if (continuesConversation && !options.model && !isCouncilAgentName(type)) {
    const saved = sessionManager.buildSessionContext().model;
    const restored = saved ? ctx.modelRegistry?.find(saved.provider, saved.modelId) : undefined;
    if (restored) sessionModel = restored;
  }

  // ExtensionContext still exposes the compatibility facade; share its runtime
  // so child sessions retain the parent's dynamically registered providers.
  const parentModelRuntime = (ctx.modelRegistry as unknown as { runtime?: ModelRuntime }).runtime;
  const sessionOpts: Parameters<typeof createAgentSession>[0] = {
    cwd: effectiveCwd,
    agentDir,
    sessionManager,
    settingsManager: sessionSettingsManager,
    ...(parentModelRuntime !== undefined && { modelRuntime: parentModelRuntime }),
    model: sessionModel,
    tools: sessionTools,
    customTools: [...nestedTools, ...structuredTools],
    resourceLoader: loader,
  };
  if (sessionExcludeTools) {
    sessionOpts.excludeTools = sessionExcludeTools;
  }
  if (thinkingLevel) {
    sessionOpts.thinkingLevel = thinkingLevel;
  }

  const { session } = await runInChildSessionContext(() => createAgentSession(sessionOpts));

  let run: ReturnType<typeof observeRun> | undefined;
  let toolUse: { unsubscribe: () => void; failure: () => string | undefined } | undefined;
  let collector: ReturnType<typeof collectResponseText> | undefined;
  let cleanupAbort: (() => void) | undefined;
  let effectivePrompt = prompt;
  let startLen: number;

  try {
    // Forks copy the old link. Preserve that history, but make the actual caller
    // authoritative before session_start, even when its identity is missing.
    const link = options.resumeSessionFile ? latestSessionLink(sessionManager) : undefined;
    if (link?.kind !== "subagent" || !sameParent(link, parent)) {
      sessionManager.appendCustomEntry(SESSION_LINK_CUSTOM_TYPE, buildSubagentSessionLink({
        ...parent,
        parentToolCallId: options.parentToolCallId,
        ...(options.foremanArena ? { agentType: FOREMAN_ARENA } : {
          agentId: options.agentId,
          parentAgentId: options.parentAgentId,
          workflowId: options.workflowId,
          agentType: type,
          description: options.description,
        }),
      }, options.linkData));
    }

    // Pin service tier after session construction (streamFunction is live).
    // Skip silently when the model API cannot honor it (e.g. scheduled fire with a
    // non-OpenAI model); the Agent tool path validates earlier and errors/warns.
    const serviceTier = (normalizeOptionalString(options.serviceTier) as ServiceTierInput | undefined) ?? agentConfig?.serviceTier;
    if (serviceTier && modelSupportsServiceTier(session.model)) {
      applyServiceTier(session, serviceTier);
    }

    const baseSessionName = agentConfig?.name ?? type;
    session.setSessionName(
      options.foremanArena ? FOREMAN_ARENA : options.agentId ? `${baseSessionName}#${options.agentId.slice(0, 8)}` : baseSessionName,
    );

    // Pi reports session_start failures to onError but still resolves the bind.
    let failedBinding: string | undefined;
    await session.bindExtensions({
      onError: (err) => {
        if (err.event === "session_start" && (err.extensionPath === workspace?.path || err.extensionPath === processes?.path)) {
          failedBinding = err.extensionPath;
        }
        options.onToolActivity?.({
          type: "end",
          toolName: `extension-error:${err.extensionPath}`,
        });
      },
    });

    if (failedBinding) throw new Error(`Child session protection failed to start (${failedBinding}).`);
    // With `allowedToolNames` unset, the registry is scoped by `excludeTools` but
    // the ACTIVE set still needs managing: pi activates only its four default
    // built-ins at turn 1, and `ext:` narrowing has no registry-level expression
    // (we can't deny the name of a tool that hasn't registered yet). Both are
    // handled below by re-deriving scope from the loader's live extension maps —
    // `registerTool` writes into those same maps, so late arrivals are judged too.
    if (!noExtensions) {
      installExtensionToolScope(session, {
        loader,
        toolNames,
        disallowedSet,
        extNames,
        narrowing,
        mcpToolPatterns: isolated ? undefined : agentConfig?.mcpToolPatterns,
        readmitToolNames,
        nestedCallGate,
        hookToolCanonicalName,
      });
    }

    if (bashHook && toolNames.includes("bash") && !disallowedSet?.has("bash")) {
      const bash = processes?.tools.get("bash")?.definition;
      if (!bash || session.getToolDefinition("bash") !== bash) {
        throw new Error("Could not bind the protected Bash tool for this child session.");
      }
    }
    options.onSessionCreated?.(session);

    run = observeRun(session, { ...options, maxTurns: resolveEffectiveMaxTurns(type, options.maxTurns) });
    // After the tool scope's first renarrow above: these are the tools the model
    // is actually offered on its first turn.
    // A reopened conversation is a continuation, not a spawn run: like a resume,
    // it may answer a follow-up in text alone.
    toolUse = options.resumeSessionFile
      ? { unsubscribe: () => {}, failure: () => undefined as string | undefined }
      : trackRequiredToolUse(session, type, options.signal);

    collector = collectResponseText(session);
    cleanupAbort = forwardAbortSignal(session, options.signal);

    // Build the effective prompt: optionally prepend parent context. Only for a
    // fresh conversation — a reopened one already holds its history, and a live
    // resume never re-sends the parent's either.
    if (options.inheritContext && !options.resumeSessionFile) {
      const parentContext = buildParentContext(ctx);
      if (parentContext) {
        effectivePrompt = parentContext + prompt;
      }
    }

    // Boundary for the history fallback: only assistant text produced from here
    // on counts as this run's output (a fresh session, so usually 0).
    startLen = session.messages.length;
  } catch (err) {
    try { run?.unsubscribe(); } catch { /* ignore */ }
    try { toolUse?.unsubscribe(); } catch { /* ignore */ }
    try { collector?.unsubscribe(); } catch { /* ignore */ }
    try { cleanupAbort?.(); } catch { /* ignore */ }
    try {
      const runner = session.extensionRunner;
      if (runner?.hasHandlers?.("session_shutdown")) {
        await Promise.race([
          runner.emit({ type: "session_shutdown", reason: "quit" }),
          new Promise<void>((resolve) => setTimeout(resolve, 3_000).unref()),
        ]);
      }
    } catch { /* ignore */ }
    try { session.dispose?.(); } catch { /* ignore */ }
    throw err;
  }
  let structuredRetried = false;
  try {
    // A signal that fired before this point never calls the listener above, and
    // pi's `session.abort()` is a no-op until a run is active — so a child whose
    // parent is already gone is not prompted at all.
    if (options.signal?.aborted !== true) await session.prompt(effectivePrompt);

    // One more prompt when a schema was asked for and nothing usable came back
    // — the model answered in prose, or only ever called the tool invalidly.
    // Inside this `try`, so the turn tracking, the text collector and above all
    // the abort forwarding are still live: torn down first, a retry would be
    // unkillable.
    if (structuredCapture !== undefined && structuredCapture.json === undefined
      && !run.aborted && options.signal?.aborted !== true) {
      structuredRetried = true;
      await session.prompt(structuredRetryPrompt(structuredCapture));
    }
  } finally {
    run.unsubscribe();
    toolUse.unsubscribe();
    collector.unsubscribe();
    cleanupAbort();
  }

  const responseMessages = collector.messages.length > 0 ? collector.messages : session.messages;
  const responseStart = collector.messages.length > 0 ? 0 : startLen;
  const responseText = collector.getText().trim() || getLastAssistantText(responseMessages, responseStart);
  // A child asked for structured output that never gave any has failed, however
  // articulate its prose was. Reported through `failure` so it travels the same
  // path as a provider error rather than arriving as a successful empty answer.
  const structuredFailure = structuredCapture !== undefined && structuredCapture.json === undefined
    ? structuredCapture.lastError !== undefined
      ? `The agent's StructuredOutput call did not match the required schema: ${structuredCapture.lastError}`
      : "The agent did not report its answer through StructuredOutput."
    : undefined;
  return {
    responseText,
    session,
    aborted: run.aborted,
    steered: run.steered,
    failure: finalTurnError(responseMessages, responseStart) ?? structuredFailure ?? toolUse.failure(),
    ...(structuredCapture?.json !== undefined ? { structuredJson: structuredCapture.json } : {}),
    ...(structuredRetried ? { structuredRetried } : {}),
  };
}

/**
 * Send a new prompt to an existing session (resume). A fresh run of the same
 * agent: the turn limit is resolved as `runAgent` resolves it — an explicit
 * `maxTurns`, else the agent type's own `max_turns`, else the project default
 * — and counted from this prompt (#368).
 */
export async function resumeAgent(
  session: AgentSession,
  prompt: string,
  options: Pick<RunOptions, "maxTurns" | "onTextDelta" | "onTurnEnd" | "onToolActivity" | "onAssistantUsage" | "onCompaction" | "signal"> & {
    /** The agent's type, for its own `max_turns`. */
    type: SubagentType;
  },
): Promise<{ text: string; failure?: string } & Pick<RunResult, "aborted" | "steered">> {
  // Boundary for the history fallback: the session already holds prior turns,
  // so only assistant text produced by THIS resume prompt counts as its output
  // — a failed resume must not surface the previous turn's answer (#144).
  const startLen = session.messages.length;
  const collector = collectResponseText(session);
  const cleanupAbort = forwardAbortSignal(session, options.signal);
  const run = observeRun(session, { ...options, maxTurns: resolveEffectiveMaxTurns(options.type, options.maxTurns) });

  try {
    // Already aborted: not prompted, as in `runAgent`.
    if (options.signal?.aborted !== true) await session.prompt(prompt);
  } finally {
    collector.unsubscribe();
    run.unsubscribe();
    cleanupAbort();
  }

  // No `require_tool_use` check: a resume may answer a follow-up in text alone.
  const responseMessages = collector.messages.length > 0 ? collector.messages : session.messages;
  const responseStart = collector.messages.length > 0 ? 0 : startLen;
  return {
    text: collector.getText().trim() || getLastAssistantText(responseMessages, responseStart),
    failure: finalTurnError(responseMessages, responseStart),
    aborted: run.aborted,
    steered: run.steered,
  };
}

/**
 * Send a steering message to a running subagent.
 * The message will interrupt the agent after its current tool execution.
 */
export async function steerAgent(
  session: AgentSession,
  message: string,
): Promise<void> {
  await session.steer(message);
}

/**
 * Get the subagent's conversation messages as formatted text.
 */
export function getAgentConversation(session: AgentSession): string {
  return formatConversationMessages(session.messages);
}
