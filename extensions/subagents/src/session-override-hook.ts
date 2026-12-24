/**
 * session-override-hook.ts — the host API other extensions use to pin what a
 * session's subagents run on.
 *
 * Extensions in this repository never import each other, so the value at
 * `Symbol.for("pi-extensions.subagent-model-overrides")` is the only channel.
 * No tool, prompt, or RPC path exposes it: LLM-supplied `model` fields stay
 * rejected everywhere.
 *
 * Ownership lives in process-global state beside the hook (never inside it:
 * callers invoke `set`/`clear`/`get` on the published value). Pi loads
 * extension modules with `moduleCache: false`, so two SDK sessions in one
 * process run separate instances of this module, and module-local state would
 * let one session's shutdown unpublish the other's hook.
 */

import { isModelVisible } from "./agent-types.js";
import { getSessionModelOverrides, isCouncilAgentName, writeSessionOverride } from "./model-overrides.js";
import { type ModelPair, type SessionModelRegistry, verifySessionModel } from "./model-resolver.js";
import { type AgentConfig, THINKING_LEVELS, type ThinkingLevel } from "./types.js";

const HOOK_KEY = Symbol.for("pi-extensions.subagent-model-overrides");
const HOOK_STATE_KEY = Symbol.for("pi-extensions.subagent-model-overrides.hook-state");

/** The trusted Delegation hook carries an approved slot only. */
export type ArenaWorkerRequest = {
  slot: number;
  prompt: string;
  baseSha: string;
  matchId: string;
  parentToolCallId: string;
  signal: AbortSignal;
  /** In-process TUI only. No worker identifiers, tool names or arguments. */
  onProgress?: (progress: {
    activity: "queued" | "working" | "reading" | "editing" | "running";
    tokens: number;
  }) => void;
};

export type ArenaWorkerResult = {
  status: "completed" | "steered" | "aborted" | "stopped" | "error";
  output: string;
  sessionId?: string;
  durationMs: number;
  tokens: number;
  branch?: string;
  commit?: string;
  recoveryPath?: string;
  failure?: "quota" | "timeout" | "cancelled" | "error";
};

export interface SubagentSessionOverridesHook {
  runArenaWorker(sessionId: string, req: ArenaWorkerRequest): Promise<ArenaWorkerResult>;
  /** Validate the user-selected Foreman pool, as typed routes or exact pairs, without changing any overrides. */
  verifyWorker(sessionId: string, models: readonly (string | ModelPair)[], thinking?: string): { workers: ModelPair[]; thinking?: string };
  /** Bind agent types in `sessionId`; an omitted field clears that half. `agent` omitted = every model-visible, non-council type. Returns canonical names changed. */
  set(sessionId: string, binding: { model?: string; thinking?: string }, agent?: string): string[];
  /** Remove `sessionId`'s overrides for `agent`, or for every type when omitted. Returns canonical names changed. */
  clear(sessionId: string, agent?: string): string[];
  /** `sessionId`'s overrides, keyed by canonical agent name. */
  get(sessionId: string): Record<string, { model?: string; thinking?: string }>;
}

/**
 * The activation that runs a session. Its providers are read per call, and a
 * provider that throws means the session was disposed without a
 * `session_shutdown` (`AgentSession.dispose()` emits none).
 */
export interface SessionOwner {
  types(): Map<string, AgentConfig>;
  modelRegistry(): SessionModelRegistry | undefined;
  runArenaWorker?(sessionId: string, req: ArenaWorkerRequest): Promise<ArenaWorkerResult>;
}

interface HookState {
  hook: SubagentSessionOverridesHook;
  /** Root session id → the activation that runs it. */
  owners: Map<string, SessionOwner>;
  /** Lazily added for pre-Arena hook state that survived a reload. */
  arena?: Map<string, AbortController>;
}

function hookState(): HookState {
  const slot = globalThis as Record<PropertyKey, unknown>;
  slot[HOOK_STATE_KEY] ??= { hook: createHook(), owners: new Map() } satisfies HookState;
  return slot[HOOK_STATE_KEY] as HookState;
}

/** Make `owner` the owner of `sessionId` and publish the hook. Returns the previous owner. */
export function claimSession(sessionId: string, owner: SessionOwner): SessionOwner | undefined {
  const state = hookState();
  // The hook survives /reload. Refresh its methods in place for sessions that still hold it.
  Object.assign(state.hook, createHook());
  const previous = state.owners.get(sessionId);
  state.owners.set(sessionId, owner);
  if (previous !== owner) cancelArena(state, sessionId);
  (globalThis as Record<PropertyKey, unknown>)[HOOK_KEY] = state.hook;
  return previous;
}

/** Give up `sessionId` if `owner` holds it; unpublishes the hook when no owners remain. Returns whether it was ours. */
export function releaseSession(sessionId: string, owner: SessionOwner): boolean {
  const state = hookState();
  if (state.owners.get(sessionId) !== owner) return false;
  state.owners.delete(sessionId);
  cancelArena(state, sessionId);
  unpublishIfUnowned(state);
  return true;
}

export function sessionOwner(sessionId: string): SessionOwner | undefined {
  return hookState().owners.get(sessionId);
}

function cancelArena(state: HookState, sessionId: string): void {
  const controller = state.arena?.get(sessionId);
  state.arena?.delete(sessionId);
  controller?.abort();
}

function unpublishIfUnowned(state: HookState): void {
  const slot = globalThis as Record<PropertyKey, unknown>;
  if (state.owners.size === 0 && slot[HOOK_KEY] === state.hook) delete slot[HOOK_KEY];
}

/** `owner`'s answer, or `undefined` once a throwing provider has dropped every session it holds. */
function readOwner<T>(owner: SessionOwner, read: (owner: SessionOwner) => T): T | undefined {
  try {
    return read(owner);
  } catch {
    const state = hookState();
    for (const [id, held] of [...state.owners]) {
      if (held === owner) releaseSession(id, owner);
    }
    return undefined;
  }
}

function requireSessionId(sessionId: unknown): string {
  const id = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!id) {
    throw new Error('subagent-model-overrides: "sessionId" must be a non-empty root session id.');
  }
  return id;
}

function validateThinking(raw: unknown): ThinkingLevel {
  const level = typeof raw === "string" ? raw.trim().toLowerCase() : undefined;
  if (!level || !(THINKING_LEVELS as readonly string[]).includes(level)) {
    throw new Error(
      `Invalid thinking override ${JSON.stringify(raw ?? null)}: expected one of: ${THINKING_LEVELS.join(", ")}.`,
    );
  }
  return level as ThinkingLevel;
}

/** Exact key first, then a unique case-insensitive one. */
function findType(types: Map<string, AgentConfig>, requested: string): [string, AgentConfig] | undefined {
  const exact = types.get(requested);
  if (exact) return [requested, exact];
  const lower = requested.toLowerCase();
  const matches = [...types].filter(([name]) => name.toLowerCase() === lower);
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * The one type `agent` names, or every type a model may name. Unknown,
 * disabled, hidden and council types are refused: a binding that can never
 * take effect would silently do nothing.
 */
function resolveTargets(agent: string | undefined, types: Map<string, AgentConfig>): string[] {
  if (agent === undefined) {
    return [...types].filter(([name, config]) => !isCouncilAgentName(name) && isModelVisible(config)).map(([name]) => name);
  }
  if (typeof agent !== "string" || agent.trim() === "") {
    throw new Error('subagent-model-overrides: "agent" must be a non-empty agent type name.');
  }
  const found = findType(types, agent.trim());
  if (!found) throw new Error(`subagent-model-overrides: unknown agent "${agent}".`);
  const [name, config] = found;
  if (isCouncilAgentName(name)) {
    throw new Error(`Council advisor "${name}" has a pinned model and cannot be overridden.`);
  }
  if (config.enabled === false) {
    throw new Error(`subagent-model-overrides: agent "${name}" is disabled and cannot be bound.`);
  }
  if (!isModelVisible(config)) {
    throw new Error(
      `subagent-model-overrides: agent "${name}" is hidden from models (model_visible: false) and cannot be bound.`,
    );
  }
  return [name];
}

/** The live owner's types, or `undefined` when nobody (alive) owns `sessionId`. */
function ownerTypes(sessionId: string): Map<string, AgentConfig> | undefined {
  const owner = sessionOwner(sessionId);
  return owner ? readOwner(owner, o => o.types()) : undefined;
}

function requireOwner(id: string) {
  const owner = sessionOwner(id);
  const types = owner && readOwner(owner, o => o.types());
  if (!owner || !types) {
    throw new Error(
      `subagent-model-overrides: no live session owns session id "${id}". Bind a session this process has started.`,
    );
  }
  return { owner, types };
}

function createHook(): SubagentSessionOverridesHook {
  return {
    async runArenaWorker(sessionId, req) {
      const id = requireSessionId(sessionId);
      const { owner } = requireOwner(id);
      if (!owner.runArenaWorker || !readOwner(owner, o => o.modelRegistry())) {
        throw new Error("Foreman Arena is unavailable in this session.");
      }
      if (!req) throw new Error("Missing Foreman Arena worker request.");
      const { slot, prompt, baseSha, matchId, parentToolCallId, signal, onProgress } = req;
      if (!Number.isSafeInteger(slot) || slot < 1) throw new Error("Foreman Arena requires a 1-based worker_slot.");
      if ([prompt, baseSha, matchId, parentToolCallId].some(value => typeof value !== "string" || !value.trim())
        || !(signal instanceof AbortSignal)
        || (onProgress !== undefined && typeof onProgress !== "function")
        || Object.keys(req).some(key => !["slot", "prompt", "baseSha", "matchId", "parentToolCallId", "signal", "onProgress"].includes(key))) {
        throw new Error("Invalid Foreman Arena worker request. Only an approved slot can select a model.");
      }
      // The same saved session can be claimed by a new activation before the
      // previous one shuts down. Stop both queued and running workers then.
      const arena = hookState().arena ??= new Map<string, AbortController>();
      let lifetime = arena.get(id);
      if (!lifetime) {
        lifetime = new AbortController();
        arena.set(id, lifetime);
      }
      return owner.runArenaWorker(id, {
        slot, prompt, baseSha, matchId, parentToolCallId, signal: AbortSignal.any([signal, lifetime.signal]),
        ...(onProgress && { onProgress }),
      });
    },

    verifyWorker(sessionId, models, thinking) {
      const { owner, types } = requireOwner(requireSessionId(sessionId));
      resolveTargets("worker", types);
      if (!Array.isArray(models) || !models.length) throw new Error("Foreman requires at least one worker model.");
      const level = thinking === undefined ? undefined : validateThinking(thinking);
      const registry = readOwner(owner, o => o.modelRegistry());
      const workers: ModelPair[] = [];
      for (const model of models) {
        const choice = typeof model === "string" ? model.trim() : model;
        if (!choice || (typeof choice === "string" && choice.toLowerCase() === "inherit")) {
          throw new Error('Foreman requires an explicit "provider/model" for each worker.');
        }
        const pair = verifySessionModel(choice, registry, "worker");
        if (workers.some(w => w.provider === pair.provider && w.modelId === pair.modelId)) {
          throw new Error(`Duplicate Foreman worker model "${pair.provider}/${pair.modelId}".`);
        }
        workers.push(pair);
      }
      return level === undefined ? { workers } : { workers, thinking: level };
    },

    set(sessionId, binding, agent) {
      const id = requireSessionId(sessionId);
      if (typeof binding !== "object" || binding === null || Array.isArray(binding)) {
        throw new Error(
          'subagent-model-overrides: "binding" must be an object with optional "model" and "thinking" fields.',
        );
      }
      if (binding.model !== undefined && typeof binding.model !== "string") {
        throw new Error('subagent-model-overrides: "model" must be a "provider/model" string.');
      }
      const thinking = binding.thinking === undefined ? undefined : validateThinking(binding.thinking);
      const { owner, types } = requireOwner(id);
      // Verified against the owner's registry, so a pair only another session
      // can run is refused here rather than at spawn.
      const model = binding.model === undefined
        ? undefined
        : verifySessionModel(binding.model, readOwner(owner, o => o.modelRegistry()));

      return resolveTargets(agent, types).filter(name => writeSessionOverride(id, name, { model, thinking }));
    },

    clear(sessionId, agent) {
      const id = requireSessionId(sessionId);
      const types = ownerTypes(id);
      const targets = types
        ? resolveTargets(agent, types)
        : Object.keys(getSessionModelOverrides(id))
          .filter(name => agent === undefined || (typeof agent === "string" && name === agent.trim().toLowerCase()));
      return targets.filter(name => writeSessionOverride(id, name, { model: undefined, thinking: undefined }));
    },

    get(sessionId) {
      const id = requireSessionId(sessionId);
      const types = ownerTypes(id);
      const out: Record<string, { model?: string; thinking?: string }> = {};
      for (const [name, entry] of Object.entries(getSessionModelOverrides(id))) {
        const binding: { model?: string; thinking?: string } = {};
        if (entry.model !== undefined) {
          binding.model = entry.model === "inherit" ? "inherit" : `${entry.model.provider}/${entry.model.modelId}`;
        }
        if (entry.thinking !== undefined) binding.thinking = entry.thinking;
        // Stored keys are lowercase; report the registry's own spelling.
        out[(types && findType(types, name)?.[0]) ?? name] = binding;
      }
      return out;
    },
  };
}
