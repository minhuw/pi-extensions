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
 *   2. Session binding — `getSessionModelPair`; resolves only its exact verified
 *      pair or refuses. No fuzzy, cross-provider, or parent fallback.
 *   3. Configured model — `resolveModel` leniently; an unresolvable/unavailable
 *      value silently falls back to the parent model.
 *   4. Parent model default.
 *
 * Council advisors resolve only their pinned `config.model` and never fall back
 * to the parent. An explicit model is accepted only when it names the pinned
 * pair; otherwise the spawn is refused with the council override error.
 *
 * The effective model is then checked against `enabledModels` with
 * `checkModelScope` unless `skipScope` is set (the runner's final resolution:
 * spawn entry points already checked and the runner no longer knows whether the
 * model was configured, bound, or inherited). The returned scope verdict is the
 * `ok` / `warn` / `error` object each entry point presents in its own way.
 *
 * Trusted cross-extension RPC overrides (`cross-extension-rpc.ts`) stay a
 * distinct explicit-model entry point with their own resolution and hard scope
 * refusal. Host `request.resolvedModel` is an explicit model too: it flows
 * through the explicit branch with `callerSupplied: true`, preserving its
 * precedence and caller-supplied scope outcome.
 */

import type { Model } from "@earendil-works/pi-ai";
import { checkModelScope, type ModelScopeVerdict } from "./model-scope.js";
import { getSessionModelPair, isCouncilAgentName } from "./model-overrides.js";
import {
  type ModelRegistry,
  resolveModel,
  resolveSessionModel,
  type SessionModelRegistry,
} from "./model-resolver.js";

/**
 * Try to find the right model for an agent type.
 * Priority: explicit option > config.model > parent model.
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
  /** Effective agent configuration: configured model and display name. */
  config?: SpawnModelConfig;
  /** Parent session model used as the default and lenient-config fallback. */
  parentModel: Model<any> | undefined;
  modelRegistry: SessionModelRegistry | undefined;
  /** Directory whose `enabledModels` scope check applies. */
  cwd: string;
  /** Explicit model supplied by an explicit-model entry point. */
  explicitModel?: Model<any>;
  /** True when the explicit model is an orchestrator/caller choice for scope policy. */
  callerSupplied?: boolean;
  /** Label for the raw model string in scope messages; defaults to config.model. */
  modelInput?: string;
  /** Skip scope checking (runner final resolution has no caller/configured provenance). */
  skipScope?: boolean;
}

export type ResolveSpawnModelResult =
  | {
      ok: true;
      model: Model<any> | undefined;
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
        const resolved = resolveModel(configuredModel, input.modelRegistry as ModelRegistry);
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
        modelRegistry: input.modelRegistry as Parameters<typeof checkModelScope>[0]["modelRegistry"],
        callerSupplied: input.callerSupplied ?? false,
        agentLabel,
        modelInput: input.modelInput ?? configuredModel,
      });

  return { ok: true, model, scope };
}
