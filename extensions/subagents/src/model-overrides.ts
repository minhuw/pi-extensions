/**
 * model-overrides.ts — User-level persistent (`subagent-models.json`) and
 * session-scoped model/thinking overrides for subagent types.
 *
 * Precedence (for non-council agents):
 *   model:    session override > persistent override > custom .md frontmatter > DEFAULT_AGENTS
 *   thinking: session override > custom .md frontmatter > DEFAULT_AGENTS
 *
 * Session overrides are keyed by the ROOT session id, so a session's bindings
 * reach every agent it spawns at any depth and no other session's agents. A
 * read that names no session id sees persistent overrides only.
 *
 * Built-in council advisors (`council-caspar`, `council-melchior`, `council-balthasar`)
 * have pinned models for multi-model deliberation and can never be overridden.
 */

import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ModelPair } from "./model-resolver.js";
import { COUNCIL_AGENT_NAMES, type AgentConfig, type ThinkingLevel } from "./types.js";

export const SUBAGENT_MODELS_FILENAME = "subagent-models.json";

export type ModelOverrideScope = "persistent" | "session";
export type ModelOverrideValue = { mode: "model"; model: string } | { mode: "inherit" };

export interface ActiveModelOverride {
  scope: ModelOverrideScope;
  value: ModelOverrideValue;
}

/**
 * One agent type's session binding. An absent half leaves that half to the
 * persistent override and frontmatter.
 */
export interface SessionOverride {
  /** The pair verified when the binding was written, or `"inherit"` (the parent's model). */
  model?: ModelPair | "inherit";
  thinking?: ThinkingLevel;
}

const COUNCIL_AGENT_SET = new Set<string>(COUNCIL_AGENT_NAMES);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Session overrides live on `globalThis`, not in module state: pi loads
 * extension modules through jiti with `moduleCache: false`, so two SDK sessions
 * in one process get separate instances of this module and must share one table.
 */
const SESSION_OVERRIDES_KEY = Symbol.for("pi-extensions.subagent-model-overrides.sessions");

/** Root session id → normalized agent name → binding. */
function sessionTable(): Map<string, Map<string, SessionOverride>> {
  const slot = globalThis as Record<PropertyKey, unknown>;
  slot[SESSION_OVERRIDES_KEY] ??= new Map<string, Map<string, SessionOverride>>();
  return slot[SESSION_OVERRIDES_KEY] as Map<string, Map<string, SessionOverride>>;
}

type PersistentOverridesCache =
  | { path: string; missing: true }
  | {
      path: string;
      missing: false;
      mtimeMs: number;
      size: number;
      overrides: Record<string, ModelOverrideValue>;
    };

/** Stat-keyed cache for `<agentDir>/subagent-models.json` to avoid repeated disk reads + JSON.parse. */
let persistentOverridesCache: PersistentOverridesCache | undefined;

/** Check whether an agent name refers to one of the pinned council advisors. */
export function isCouncilAgentName(name: string): boolean {
  return COUNCIL_AGENT_SET.has(name.trim().toLowerCase());
}

function resolveAgentDir(agentDir?: string): string {
  return agentDir ?? getAgentDir();
}

function overridesFilePath(agentDir?: string): string {
  return join(resolveAgentDir(agentDir), SUBAGENT_MODELS_FILENAME);
}

function normalizeAgentKey(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  return FORBIDDEN_KEYS.has(normalized) ? "" : normalized;
}

/**
 * Validate and normalize a `"provider/model"` string.
 * Splits on the first `/` so multi-segment model IDs (e.g. `magpie/codex/gpt-6-luna`)
 * remain intact while rejecting empty providers or empty model IDs.
 */
function parseProviderModel(raw: string): string | undefined {
  const trimmed = raw.trim();
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 0) return undefined;
  const provider = trimmed.slice(0, slashIdx).trim();
  const modelId = trimmed.slice(slashIdx + 1).trim();
  if (!provider || !modelId) return undefined;
  if (!modelId.replace(/\//g, "").trim()) return undefined;
  return `${provider}/${modelId}`;
}

function cloneOverrideValue(value: ModelOverrideValue): ModelOverrideValue {
  return value.mode === "inherit" ? { mode: "inherit" } : { mode: "model", model: value.model };
}

function cloneOverridesRecord(
  source: Record<string, ModelOverrideValue>,
): Record<string, ModelOverrideValue> {
  const out: Record<string, ModelOverrideValue> = {};
  for (const [key, val] of Object.entries(source)) {
    out[key] = cloneOverrideValue(val);
  }
  return out;
}

function validateOverrideValue(value: ModelOverrideValue): ModelOverrideValue {
  if (value.mode === "inherit") {
    return { mode: "inherit" };
  }
  if (value.mode === "model") {
    const model = typeof value.model === "string" ? parseProviderModel(value.model) : undefined;
    if (!model) {
      throw new Error(
        `Invalid model override "${String((value as { model?: unknown }).model ?? "")}": expected "provider/model" with non-empty provider and model ID.`,
      );
    }
    return { mode: "model", model };
  }
  throw new Error("Invalid model override value.");
}

function writePersistentOverrides(overrides: Record<string, ModelOverrideValue>, agentDir?: string): void {
  const dir = resolveAgentDir(agentDir);
  const filePath = join(dir, SUBAGENT_MODELS_FILENAME);
  const entries = Object.entries(overrides);

  if (entries.length === 0) {
    rmSync(filePath, { force: true });
    persistentOverridesCache = { path: filePath, missing: true };
    return;
  }

  const serialized: Record<string, string> = {};
  for (const [name, val] of entries) {
    serialized[name] = val.mode === "inherit" ? "inherit" : val.model;
  }

  mkdirSync(dir, { recursive: true });
  const tmpPath = join(
    dir,
    `.${SUBAGENT_MODELS_FILENAME}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`,
  );
  try {
    writeFileSync(tmpPath, `${JSON.stringify(serialized, null, 2)}\n`, "utf-8");
    renameSync(tmpPath, filePath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    persistentOverridesCache = undefined;
    throw err;
  }

  const stat = statSync(filePath, { throwIfNoEntry: false });
  persistentOverridesCache = stat
    ? {
        path: filePath,
        missing: false,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        overrides: cloneOverridesRecord(overrides),
      }
    : undefined;
}

function readPersistentOverrides(agentDir?: string): Record<string, ModelOverrideValue> {
  const filePath = overridesFilePath(agentDir);
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(filePath, { throwIfNoEntry: false });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(`[pi-subagents] Ignoring unreadable model overrides at ${filePath}: ${reason}`);
    persistentOverridesCache = undefined;
    return {};
  }

  if (!stat) {
    persistentOverridesCache = { path: filePath, missing: true };
    return {};
  }

  if (
    persistentOverridesCache &&
    !persistentOverridesCache.missing &&
    persistentOverridesCache.path === filePath &&
    persistentOverridesCache.mtimeMs === stat.mtimeMs &&
    persistentOverridesCache.size === stat.size
  ) {
    return persistentOverridesCache.overrides;
  }

  let rawText: string;
  try {
    rawText = readFileSync(filePath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      persistentOverridesCache = { path: filePath, missing: true };
      return {};
    }
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(`[pi-subagents] Ignoring unreadable model overrides at ${filePath}: ${reason}`);
    persistentOverridesCache = undefined;
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(`[pi-subagents] Ignoring malformed JSON in ${filePath}: ${reason}`);
    persistentOverridesCache = undefined;
    return {};
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    console.warn(`[pi-subagents] Ignoring non-object model overrides in ${filePath}`);
    persistentOverridesCache = undefined;
    return {};
  }

  const out: Record<string, ModelOverrideValue> = {};
  for (const [rawKey, rawVal] of Object.entries(parsed as Record<string, unknown>)) {
    const name = normalizeAgentKey(rawKey);
    if (!name || isCouncilAgentName(name)) continue;
    if (typeof rawVal !== "string") continue;
    const trimmed = rawVal.trim();
    if (trimmed === "inherit") {
      out[name] = { mode: "inherit" };
      continue;
    }
    const model = parseProviderModel(trimmed);
    if (model) {
      out[name] = { mode: "model", model };
    }
  }

  persistentOverridesCache = {
    path: filePath,
    missing: false,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    overrides: out,
  };
  return out;
}

/**
 * Read persistent overrides from `<agentDir>/subagent-models.json`.
 * Returns `{}` if the file does not exist (`ENOENT`), and silently skips
 * malformed entries or council keys so a hand-edited file never bricks startup.
 */
export function getPersistentModelOverrides(agentDir?: string): Record<string, ModelOverrideValue> {
  return cloneOverridesRecord(readPersistentOverrides(agentDir));
}

/**
 * Snapshot of `sessionId`'s overrides, keyed by normalized agent name. A read
 * that names no session sees none.
 */
export function getSessionModelOverrides(sessionId?: string): Record<string, SessionOverride> {
  const id = sessionId?.trim();
  const out: Record<string, SessionOverride> = {};
  for (const [name, entry] of (id ? sessionTable().get(id) : undefined) ?? []) {
    out[name] = cloneSessionOverride(entry);
  }
  return out;
}

function cloneSessionOverride(entry: SessionOverride): SessionOverride {
  const out: SessionOverride = {};
  if (entry.model !== undefined) out.model = entry.model === "inherit" ? "inherit" : { ...entry.model };
  if (entry.thinking !== undefined) out.thinking = entry.thinking;
  return out;
}

function sessionEntry(name: string, sessionId: string | undefined): SessionOverride | undefined {
  const id = sessionId?.trim();
  return id ? sessionTable().get(id)?.get(name) : undefined;
}

/** The model override that applies (session beats persistent), and the session's thinking pin. */
function resolveOverrides(
  name: string,
  persistent: Record<string, ModelOverrideValue>,
  sessionId: string | undefined,
): { model?: ActiveModelOverride; thinking?: ThinkingLevel } {
  const session = sessionEntry(name, sessionId);
  const sessionModel = session?.model;
  const persistentValue = persistent[name];
  let model: ActiveModelOverride | undefined;
  if (sessionModel !== undefined) {
    model = {
      scope: "session",
      value: sessionModel === "inherit"
        ? { mode: "inherit" }
        : { mode: "model", model: `${sessionModel.provider}/${sessionModel.modelId}` },
    };
  } else if (persistentValue !== undefined) {
    model = { scope: "persistent", value: cloneOverrideValue(persistentValue) };
  }
  return { model, thinking: session?.thinking };
}

function applyOverrides(config: AgentConfig, overrides: ReturnType<typeof resolveOverrides>): AgentConfig {
  const { model, thinking } = overrides;
  if (model === undefined && thinking === undefined) return config;
  const next: AgentConfig = { ...config };
  if (model !== undefined) next.model = model.value.mode === "inherit" ? undefined : model.value.model;
  if (thinking !== undefined) next.thinking = thinking;
  return next;
}

/**
 * Resolve the active model override for `agentName` (`session` beats `persistent`).
 * Always returns `undefined` for empty or council agent names. A session that
 * pins only a thinking level has no model override.
 */
export function getActiveModelOverride(
  agentName: string,
  agentDir?: string,
  sessionId?: string,
): ActiveModelOverride | undefined {
  const name = normalizeAgentKey(agentName);
  if (!name || isCouncilAgentName(name)) return undefined;
  return resolveOverrides(name, readPersistentOverrides(agentDir), sessionId).model;
}

/** `config` with `agentName`'s active overrides applied. Council advisors come back unchanged. */
export function applyModelOverrides(agentName: string, config: AgentConfig, sessionId?: string): AgentConfig {
  const name = normalizeAgentKey(agentName);
  if (!name || isCouncilAgentName(name)) return config;
  return applyOverrides(config, resolveOverrides(name, readPersistentOverrides(), sessionId));
}

/** The pair `sessionId` bound for `agentName`; `undefined` for inherit, a thinking-only pin, or none. */
export function getSessionModelPair(agentName: string, sessionId?: string): ModelPair | undefined {
  const name = normalizeAgentKey(agentName);
  if (!name || isCouncilAgentName(name)) return undefined;
  const model = sessionEntry(name, sessionId)?.model;
  return model === undefined || model === "inherit" ? undefined : { ...model };
}

/** The thinking level `sessionId` pinned for `agentName`, if any. */
export function getSessionThinking(agentName: string, sessionId?: string): ThinkingLevel | undefined {
  const name = normalizeAgentKey(agentName);
  if (!name || isCouncilAgentName(name)) return undefined;
  return sessionEntry(name, sessionId)?.thinking;
}

function requireSessionId(sessionId: string | undefined, operation: string): string {
  const id = sessionId?.trim();
  if (!id) {
    throw new Error(
      `${operation} requires a session id: session-scoped overrides are keyed by the root session id.`,
    );
  }
  return id;
}

/**
 * Write one agent's session binding. A half named in `halves` replaces the
 * stored one (`undefined` clears it); a half left out is kept. Returns `true`
 * when the stored binding changed.
 */
export function writeSessionOverride(sessionId: string | undefined, agentName: string, halves: SessionOverride): boolean {
  const id = requireSessionId(sessionId, "A session-scoped model override");
  const name = normalizeAgentKey(agentName);
  if (!name) {
    throw new Error("Agent name must not be empty.");
  }
  if (isCouncilAgentName(name)) {
    throw new Error(`Council advisor "${name}" has a pinned model and cannot be overridden.`);
  }

  const table = sessionTable();
  const entries = table.get(id) ?? new Map<string, SessionOverride>();
  const before = entries.get(name) ?? {};
  const after = cloneSessionOverride({ ...before, ...halves });
  if (sameModel(before.model, after.model) && before.thinking === after.thinking) return false;
  if (after.model === undefined && after.thinking === undefined) {
    entries.delete(name);
    if (entries.size === 0) table.delete(id);
  } else {
    entries.set(name, after);
    table.set(id, entries);
  }
  return true;
}

function sameModel(a: SessionOverride["model"], b: SessionOverride["model"]): boolean {
  if (typeof a === "object" && typeof b === "object") return a.provider === b.provider && a.modelId === b.modelId;
  return a === b;
}

/**
 * Set `agentName`'s persistent model override. Strictly validates the agent
 * name, council pin rule, and model format.
 *
 * Also drops `sessionId`'s own session model binding for that agent, so the
 * choice takes effect at once in the session that made it. Its thinking pin and
 * every other session's binding stay.
 */
export function setAgentModelOverride(
  agentName: string,
  value: ModelOverrideValue,
  agentDir?: string,
  sessionId?: string,
): void {
  const name = normalizeAgentKey(agentName);
  if (!name) {
    throw new Error("Agent name must not be empty.");
  }
  if (isCouncilAgentName(name)) {
    throw new Error(`Council advisor "${name}" has a pinned model and cannot be overridden.`);
  }

  const persistent = getPersistentModelOverrides(agentDir);
  persistent[name] = validateOverrideValue(value);
  writePersistentOverrides(persistent, agentDir);
  if (sessionId?.trim()) writeSessionOverride(sessionId, name, { model: undefined });
}

/**
 * Clear an agent's model override from `"session"`, `"persistent"`, or `"all"` (default).
 * Removes `subagent-models.json` when the persistent map becomes empty.
 * `"session"` and `"all"` clear only the named session's model binding and keep
 * its thinking pin; without a session id `"all"` touches no session.
 * Returns `true` if at least one override was removed.
 */
export function clearAgentModelOverride(
  agentName: string,
  scope: ModelOverrideScope | "all" = "all",
  agentDir?: string,
  sessionId?: string,
): boolean {
  const name = normalizeAgentKey(agentName);
  if (!name) return false;

  let changed = false;

  if (scope === "session" || scope === "all") {
    const id = scope === "session"
      ? requireSessionId(sessionId, "Clearing a session-scoped model override")
      : sessionId?.trim();
    if (id && !isCouncilAgentName(name) && writeSessionOverride(id, name, { model: undefined })) {
      changed = true;
    }
  }

  if (scope === "persistent" || scope === "all") {
    const persistent = getPersistentModelOverrides(agentDir);
    if (Object.prototype.hasOwnProperty.call(persistent, name)) {
      delete persistent[name];
      writePersistentOverrides(persistent, agentDir);
      changed = true;
    }
  }

  return changed;
}

/** Clear one session's overrides (its own `session_start` / switch / shutdown). */
export function clearSessionModelOverrides(sessionId: string): void {
  sessionTable().delete(requireSessionId(sessionId, "Clearing session model overrides"));
}

/**
 * Apply active overrides (`session` > `persistent`) to existing entries in `registry`.
 * Never mutates `AgentConfig` objects in place and never modifies council advisors.
 * Without a session id only the persistent model overrides apply.
 */
export function applyModelOverridesToRegistry(
  registry: Map<string, AgentConfig>,
  agentDir?: string,
  sessionId?: string,
): Map<string, AgentConfig> {
  const persistent = readPersistentOverrides(agentDir);
  for (const [key, cfg] of registry) {
    const normalizedKey = normalizeAgentKey(key);
    if (!normalizedKey || isCouncilAgentName(normalizedKey)) continue;
    const next = applyOverrides(cfg, resolveOverrides(normalizedKey, persistent, sessionId));
    if (next !== cfg) registry.set(key, next);
  }
  return registry;
}
