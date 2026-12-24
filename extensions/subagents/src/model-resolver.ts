/**
 * Model resolution: exact match ("provider/modelId") with fuzzy fallback.
 */

export interface ModelEntry {
  id: string;
  name: string;
  provider: string;
}

export interface ModelRegistry {
  find(provider: string, modelId: string): any;
  getAll(): any[];
  getAvailable?(): any[];
}

/** What a session binding is checked against: lookup plus whatever availability signals the registry offers. */
export interface SessionModelRegistry {
  find(provider: string, modelId: string): any;
  getAvailable?(): any[];
  getAll?(): any[];
  hasConfiguredAuth?(model: any): boolean;
}

/** The exact `provider` + `modelId` a session binding was verified as. */
export interface ModelPair {
  provider: string;
  modelId: string;
}

function availableModelList(registry: SessionModelRegistry): string {
  const all = (registry.getAvailable?.() ?? registry.getAll?.() ?? []) as ModelEntry[];
  const pairs = [...new Set(all.filter(m => m?.provider && m?.id).map(m => `${m.provider}/${m.id}`))].sort();
  return pairs.length > 0
    ? `\n\nAvailable models:\n${pairs.map(p => `  ${p}`).join("\n")}`
    : "\n\nNo models are available in this process.";
}

function isUsable(registry: SessionModelRegistry, available: any[] | undefined, pair: ModelPair, found: any): boolean {
  if (available && !available.some((m: any) => m?.provider === pair.provider && m?.id === pair.modelId)) return false;
  return registry.hasConfiguredAuth?.(found) !== false;
}

function bindingSubject(input: string, label?: string): string {
  return `Session model binding "${input}"${label ? ` for agent "${label}"` : ""}`;
}

/** Every "provider/model" reading of a route. Provider ids and model ids may both contain `/`. */
function splitRoute(route: string): ModelPair[] {
  const splits: ModelPair[] = [];
  for (let i = route.indexOf("/"); i > 0; i = route.indexOf("/", i + 1)) {
    const provider = route.slice(0, i).trim();
    const modelId = route.slice(i + 1).trim();
    if (provider && modelId) splits.push({ provider, modelId });
  }
  return splits;
}

/**
 * The one registered, available pair `input` names, or a thrown Error saying why
 * there is none. A pair is checked as it is, never split.
 *
 * Unlike `resolveModel`, no fuzzy match and no cross-provider retry: a session
 * binding is an explicit choice. Provider ids may contain `/` (a gateway such as
 * `magpie/codex`), so every split of a string is a candidate, and more than one
 * usable split is refused rather than guessed.
 */
export function verifySessionModel(input: string | ModelPair, registry: SessionModelRegistry | undefined, label?: string): ModelPair {
  const typed = typeof input === "string";
  const subject = bindingSubject(typed ? input : `${input.provider}/${input.modelId}`, label);
  const splits = typed ? splitRoute(input) : [{ provider: input.provider, modelId: input.modelId }];
  if (splits.length === 0) throw new Error(`${subject} is not a "provider/model" pair.`);
  if (!registry || typeof registry.find !== "function") {
    throw new Error(`${subject} cannot be verified: the model registry is unavailable.`);
  }

  const available = registry.getAvailable?.();
  const registered = splits.flatMap(pair => {
    const found = registry.find(pair.provider, pair.modelId);
    return found ? [{ pair, found }] : [];
  });
  const usable = registered.filter(({ pair, found }) => isUsable(registry, available, pair, found));
  if (usable.length === 1) return usable[0].pair;
  if (usable.length > 1) {
    const named = usable
      .map(({ pair }) => `provider "${pair.provider}" with model "${pair.modelId}"`)
      .join(", and ");
    throw new Error(
      `${subject} is ambiguous: it matches more than one registered and available pair — ${named}. ` +
      `Bind a pair whose provider and model id cannot be read two ways.${availableModelList(registry)}`,
    );
  }
  if (registered.length > 0) {
    throw new Error(`${subject} is not available (missing credentials or unavailable provider).${availableModelList(registry)}`);
  }
  throw new Error(`${subject} is not registered.${availableModelList(registry)}`);
}

/**
 * The model for a verified pair, and nothing else: a pair whose credentials went
 * away fails the spawn rather than resolving to another reading of its string.
 */
export function resolveSessionModel(pair: ModelPair, registry: SessionModelRegistry | undefined, label?: string): any {
  const subject = bindingSubject(`${pair.provider}/${pair.modelId}`, label);
  if (!registry || typeof registry.find !== "function") {
    throw new Error(`${subject} cannot be verified: the model registry is unavailable.`);
  }
  const found = registry.find(pair.provider, pair.modelId);
  if (!found) {
    throw new Error(
      `${subject} is not registered (bound as provider "${pair.provider}" with model "${pair.modelId}").` +
      availableModelList(registry),
    );
  }
  if (!isUsable(registry, registry.getAvailable?.(), pair, found)) {
    throw new Error(`${subject} is not available (missing credentials or unavailable provider).${availableModelList(registry)}`);
  }
  return found;
}

/**
 * Both display forms of a model. The short one goes on tight rows (the widget,
 * the Agent tool result), the canonical one where there is room to disambiguate
 * two providers serving a similarly-named model (the conversation viewer).
 *
 * One function, because `index.ts` labels the model it resolved before the run
 * and `agent-manager.ts` relabels it from the live session afterwards — the two
 * must agree or the label would visibly change the moment the session starts.
 */
export function describeModel(
  model: { provider: string; id: string; name?: string },
): { modelName: string; modelId: string } {
  return {
    modelName: (model.name ?? model.id).replace(/^Claude\s+/i, "").toLowerCase(),
    modelId: `${model.provider}/${model.id}`,
  };
}

/**
 * Resolve a model string to a Model instance.
 * Tries exact match first ("provider/modelId"), then fuzzy match against all available models.
 * Returns the Model on success, or an error message string on failure.
 */
export function resolveModel(
  input: string,
  registry: ModelRegistry,
): any | string {
  // Available models (those with auth configured)
  const all = (registry.getAvailable?.() ?? registry.getAll()) as ModelEntry[];
  const availableSet = new Set(all.map(m => `${m.provider}/${m.id}`.toLowerCase()));

  // 1. Exact match: "provider/modelId" — only if available (has auth)
  const slashIdx = input.indexOf("/");
  if (slashIdx !== -1) {
    const provider = input.slice(0, slashIdx);
    const modelId = input.slice(slashIdx + 1);
    if (availableSet.has(input.toLowerCase())) {
      const found = registry.find(provider, modelId);
      if (found) return found;
    }
  }

  // 2. Fuzzy match against available models. Normalize separators so cosmetic
  // punctuation differences still match — e.g. "claude-haiku-4.5" and
  // "claude-haiku-4-5" (dot vs dash in the version) resolve to the same model.
  const normalize = (s: string) => s.toLowerCase().replace(/\./g, "-");
  const query = normalize(input);

  // Score each model: prefer exact id match > id contains > name contains > provider+id contains
  let bestMatch: ModelEntry | undefined;
  let bestScore = 0;

  for (const m of all) {
    const id = normalize(m.id);
    const name = normalize(m.name);
    const full = normalize(`${m.provider}/${m.id}`);

    let score = 0;
    if (id === query || full === query) {
      score = 100; // exact
    } else if (id.includes(query) || full.includes(query)) {
      score = 60 + (query.length / id.length) * 30; // substring, prefer tighter matches
    } else if (name.includes(query)) {
      score = 40 + (query.length / name.length) * 20;
    } else if (
      // A trailing date-stamp token (e.g. "20251001") is optional, so a
      // date-pinned config like "claude-haiku-4-5-20251001" still matches an
      // undated registry id like "claude-haiku-4-5".
      query
        .split(/[\s\-/]+/)
        .every(part => /^\d{8}$/.test(part) || id.includes(part) || name.includes(part) || m.provider.toLowerCase().includes(part))
    ) {
      score = 20; // all parts present somewhere
    }

    if (score > bestScore) {
      bestScore = score;
      bestMatch = m;
    }
  }

  if (bestMatch && bestScore >= 20) {
    const found = registry.find(bestMatch.provider, bestMatch.id);
    if (found) return found;
  }

  // 3. Provider fallback: a "provider/modelId" query that didn't match under the
  // named provider (exact or fuzzy above) retries against all providers. The
  // named provider is preferred when present; this only kicks in when it isn't,
  // so the same model from another provider beats falling back to "inherit".
  if (slashIdx !== -1) {
    const bare = resolveModel(input.slice(slashIdx + 1), registry);
    if (typeof bare !== "string") return bare;
  }

  // 4. No match — list available models
  const modelList = all
    .map(m => `  ${m.provider}/${m.id}`)
    .sort()
    .join("\n");
  return `Model not found: "${input}".\n\nAvailable models:\n${modelList}`;
}
