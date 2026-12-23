/**
 * spawn-model.ts — the single spawn-model resolver shared by every spawn path:
 * the top-level Agent tool, nested delegation tools, workflow host, scheduler,
 * foreground host seam, and the runner's final resolution.
 *
 * Precedence for non-council agents:
 *   1. Explicit model — a model already chosen by an explicit-model entry point
 *      (runner `options.model`, host `request.resolvedModel`, RPC payload). It
 *      outranks a session binding and the agent's config; each entry point says
 *      whether the choice is caller-supplied for scope policy.
 *   2. Fresh Foreman worker — the selected slot of the root's approved pool.
 *   3. Session binding — `getSessionModelPair`. Both this and the pool require
 *      the exact verified pair, without fuzzy, cross-provider or parent fallback.
 *   4. Configured model — launchers use `resolveModel` leniently. A fresh
 *      choice left to the runner requires an exact pair. Both fall back to
 *      the parent model if the configured model cannot be resolved.
 *   5. Parent model default.
 *
 * Council advisors resolve only their pinned `config.model` and never fall back
 * to the parent. An explicit model is accepted only when it names the pinned
 * pair; otherwise the spawn is refused with the council override error.
 *
 * The effective model is then checked against `enabledModels` with
 * `checkModelScope` once, at the point that selects it. A continuation keeps
 * its saved model. Each entry point presents the returned scope verdict.
 *
 * Trusted cross-extension RPC overrides (`cross-extension-rpc.ts`) stay a
 * distinct explicit-model entry point with their own resolution and hard scope
 * refusal. Host `request.resolvedModel` is an explicit model too: it flows
 * through the explicit branch with `callerSupplied: true`, preserving its
 * precedence and caller-supplied scope outcome.
 */

import type { Model } from "@earendil-works/pi-ai";
import type { ModelRegistryRef } from "./enabled-models.js";
import { checkModelScope, type ModelScopeVerdict } from "./model-scope.js";
import { getSessionModelPair, isCouncilAgentName } from "./model-overrides.js";
import {
  type ModelPair,
  type ModelRegistry,
  resolveModel,
  resolveSessionModel,
  type SessionModelRegistry,
} from "./model-resolver.js";
import { THINKING_LEVELS, type ThinkingLevel } from "./types.js";

const SESSION_MODES_KEY = Symbol.for("pi-extensions.session-modes");
const shared = globalThis as {
  [SESSION_MODES_KEY]?: {
    modes: Map<string, Set<string>>;
    foreman?: Map<string, { workers: readonly ModelPair[]; thinking?: string; arena?: boolean }>;
  };
};

/** Delegation owns this registry. A leftover pool alone never enables Foreman. */
export function delegationMode(sessionId?: string): "foreman" | "swarm" | undefined {
  if (!sessionId) return undefined;
  const modes = shared[SESSION_MODES_KEY]?.modes?.get?.(sessionId);
  if (modes?.has?.("foreman")) return "foreman";
  return modes?.has?.("swarm") ? "swarm" : undefined;
}

/** Whether Arena is enabled on the current Foreman pool. */
export function isForemanArena(sessionId: string): boolean {
  return delegationMode(sessionId) === "foreman" && shared[SESSION_MODES_KEY]?.foreman?.get(sessionId)?.arena === true;
}

/**
 * An unresolved runner config may select only its exact pair or the parent.
 */
export function resolveDefaultModel(
  parentModel: Model<any> | undefined,
  registry: { find(provider: string, modelId: string): Model<any> | undefined; getAvailable?(): Model<any>[] },
  configModel?: string,
): Model<any> | undefined {
  if (configModel) {
    const slashIdx = configModel.indexOf("/");
    if (slashIdx !== -1) {
      const provider = configModel.slice(0, slashIdx);
      const modelId = configModel.slice(slashIdx + 1);

      // Build a set of available model keys for fast lookup
      const available = registry.getAvailable?.();
      const availableKeys = available
        ? new Set(available.map((m: any) => `${m.provider}/${m.id}`))
        : undefined;
      const isAvailable = (p: string, id: string) =>
        !availableKeys || availableKeys.has(`${p}/${id}`);

      const found = registry.find(provider, modelId);
      if (found && isAvailable(provider, modelId)) return found;
    }
  }

  return parentModel;
}

/**
 * Resolve a pinned model for a council advisor (`council-caspar`,
 * `council-melchior`, `council-balthasar`). Never falls back to `parentModel`:
 * throws when `configModel` is missing, `registry` cannot verify it, the model
 * is unregistered, or auth/availability checks reject it.
 */
export function resolvePinnedCouncilModel(
  registry:
    | {
        find(provider: string, modelId: string): Model<any> | undefined;
        getAvailable?(): Model<any>[];
        hasConfiguredAuth?(model: Model<any>): boolean;
      }
    | undefined,
  configModel: string | undefined,
  agentType: string,
): Model<any> {
  if (!configModel) {
    throw new Error(`Council advisor "${agentType}" has no pinned model configured.`);
  }
  if (!registry || typeof registry.find !== "function") {
    throw new Error(
      `Pinned model "${configModel}" for council advisor "${agentType}" cannot be verified because modelRegistry is unavailable.`,
    );
  }
  const slashIdx = configModel.indexOf("/");
  const provider = slashIdx > 0 ? configModel.slice(0, slashIdx) : "";
  const modelId = slashIdx > 0 ? configModel.slice(slashIdx + 1) : "";
  const found = provider && modelId ? registry.find(provider, modelId) : undefined;
  if (!found) {
    throw new Error(
      `Pinned model "${configModel}" for council advisor "${agentType}" is not registered.`,
    );
  }
  const available = typeof registry.getAvailable === "function" ? registry.getAvailable() : undefined;
  const inAvailable = available
    ? available.some((m: any) => m.provider === provider && m.id === modelId)
    : undefined;
  const hasAuth =
    typeof registry.hasConfiguredAuth === "function" ? registry.hasConfiguredAuth(found) : undefined;
  if (hasAuth === false || inAvailable === false) {
    throw new Error(
      `Pinned model "${configModel}" for council advisor "${agentType}" is not available (missing credentials or unavailable provider).`,
    );
  }
  return found;
}

export interface SpawnModelConfig {
  model?: string;
  displayName?: string;
}

export interface ResolveSpawnModelInput {
  agentType: string;
  sessionId?: string;
  /** One-based choice from the root session's worker pool, for this spawn only. */
  workerSlot?: number;
  /** Effective agent configuration: configured model and display name. */
  config?: SpawnModelConfig;
  /** Fresh runner-only choices require the configured provider and id. */
  configMatch?: "exact" | "lenient";
  /** Parent session model used as the default and configured-model fallback. */
  parentModel: Model<any> | undefined;
  modelRegistry: SessionModelRegistry | undefined;
  /** A shared foreground host enforces its own scope on the caller's model. */
  scopeModelRegistry?: ModelRegistryRef;
  /** Directory whose `enabledModels` scope check applies. */
  cwd: string;
  /** Explicit model supplied by an explicit-model entry point. */
  explicitModel?: Model<any>;
  /** True when the explicit model is an orchestrator/caller choice for scope policy. */
  callerSupplied?: boolean;
  /** Raw model input for a caller-supplied scope refusal. */
  modelInput?: string;
  /** The model was checked earlier, or this run continues a saved conversation. */
  skipScope?: boolean;
}

export type ResolveSpawnModelResult =
  | {
      ok: true;
      model: Model<any> | undefined;
      /** Carry the pool's thinking pin with its model, even if the spawn queues. */
      foremanThinking?: ThinkingLevel;
      scope: ModelScopeVerdict;
    }
  | {
      ok: false;
      /** Which precedence rule refused, so entry points keep their presentation. */
      reason: "council" | "session";
      message: string;
    };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Resolve the effective model for a spawn and check it against model scope.
 * See the module header for the documented precedence.
 */
export function resolveSpawnModel(input: ResolveSpawnModelInput): ResolveSpawnModelResult {
  const configuredModel = input.config?.model;
  const agentLabel = input.config?.displayName ?? input.agentType;

  let model: Model<any> | undefined;
  let foremanThinking: ThinkingLevel | undefined;
  const foremanRoot = !input.explicitModel && input.agentType.toLowerCase() === "worker"
    && delegationMode(input.sessionId) === "foreman" ? input.sessionId : undefined;
  if (input.workerSlot !== undefined && !foremanRoot) {
    return { ok: false, reason: "session", message: "worker_slot is only valid for a fresh worker in Foreman mode." };
  }
  if (isCouncilAgentName(input.agentType)) {
    if (input.explicitModel) {
      const supplied = `${input.explicitModel.provider}/${input.explicitModel.id}`;
      if (supplied !== configuredModel) {
        return {
          ok: false,
          reason: "council",
          message: `Council advisor "${input.agentType}" has pinned model "${configuredModel}" and cannot be overridden.`,
        };
      }
    }
    try {
      model = resolvePinnedCouncilModel(input.modelRegistry, configuredModel, input.agentType);
    } catch (error) {
      return { ok: false, reason: "council", message: errorMessage(error) };
    }
  } else if (input.explicitModel) {
    model = input.explicitModel;
  } else if (foremanRoot) {
    const pool = shared[SESSION_MODES_KEY]?.foreman?.get(foremanRoot);
    if (!pool || !Array.isArray(pool.workers) || !pool.workers.length) {
      return { ok: false, reason: "session", message: "Foreman has no approved worker pool. Configure it with /foreman." };
    }
    const slot = input.workerSlot ?? 1;
    if (!Number.isSafeInteger(slot) || slot < 1 || slot > pool.workers.length) {
      return { ok: false, reason: "session", message: `Invalid worker_slot ${slot}. Choose 1–${pool.workers.length}.` };
    }
    const pair = pool.workers[slot - 1];
    if (typeof pair?.provider !== "string" || !pair.provider.trim() || typeof pair.modelId !== "string" || !pair.modelId.trim()) {
      return { ok: false, reason: "session", message: `Foreman worker_slot ${slot} has no valid provider/model pair.` };
    }
    if (pool.thinking !== undefined) {
      if (!(THINKING_LEVELS as readonly string[]).includes(pool.thinking)) {
        return { ok: false, reason: "session", message: "Invalid Foreman worker thinking level." };
      }
      foremanThinking = pool.thinking as ThinkingLevel;
    }
    try {
      model = resolveSessionModel(pair, input.modelRegistry, input.agentType);
    } catch (error) {
      return { ok: false, reason: "session", message: `Foreman worker_slot ${slot}: ${errorMessage(error)}` };
    }
  } else {
    const boundPair = getSessionModelPair(input.agentType, input.sessionId);
    if (boundPair) {
      try {
        model = resolveSessionModel(boundPair, input.modelRegistry, input.agentType);
      } catch (error) {
        return { ok: false, reason: "session", message: errorMessage(error) };
      }
    } else if (configuredModel) {
      if (input.modelRegistry && typeof input.modelRegistry.find === "function") {
        const resolved = input.configMatch === "exact"
          ? resolveDefaultModel(input.parentModel, input.modelRegistry, configuredModel)
          : resolveModel(configuredModel, input.modelRegistry as ModelRegistry);
        if (typeof resolved !== "string") model = resolved;
      }
      if (model === undefined) model = input.parentModel;
    } else {
      model = input.parentModel;
    }
  }

  const scope: ModelScopeVerdict = input.skipScope
    ? { kind: "ok" }
    : checkModelScope({
        model,
        cwd: input.cwd,
        modelRegistry: input.scopeModelRegistry ?? (input.modelRegistry as ModelRegistryRef),
        callerSupplied: input.callerSupplied ?? false,
        agentLabel,
        modelInput: input.modelInput ?? configuredModel,
      });

  return { ok: true, model, foremanThinking, scope };
}
