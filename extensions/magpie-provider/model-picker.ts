import { magpieModelName } from "./model-identity.ts";
import type { MagpieRouteMetadata } from "./model-aliases.ts";

interface PickerModel extends MagpieRouteMetadata {
	id: string;
	name: string;
	api: string;
}

function nativeApi(api: string): boolean {
	return api === "openai-responses" || api === "anthropic-messages";
}

function compareRoutes(left: PickerModel, right: PickerModel): number {
	return left.id.split("/").length - right.id.split("/").length ||
		Number(nativeApi(right.api)) - Number(nativeApi(left.api)) ||
		left.id.length - right.id.length;
}

// Pi 1.11 rebuilds its availability snapshot from `getModels()` after a provider refresh instead of retaining the
// objects returned by `filterModels`. Cache the catalog with those picker names so snapshot reads stay stable;
// scoped resolution keeps the original display names for fuzzy lookup.
const unscopedCatalogs = new WeakMap<readonly PickerModel[], readonly PickerModel[]>();

/** All route definitions, with picker names on the entries visible when no model scope is configured. */
export function magpieRuntimeModels<T extends PickerModel>(models: T[], preserveScope: boolean): T[] {
	if (preserveScope) return models;
	const cached = unscopedCatalogs.get(models);
	if (cached) return cached as T[];
	const names = new Map(selectMagpiePickerModels(models).map(model => [model.id, model.name]));
	const renamed = models.map(model => {
		const name = names.get(model.id);
		return name === undefined || name === model.name ? model : { ...model, name };
	});
	unscopedCatalogs.set(models, renamed);
	return renamed;
}

/** Collapse proven aliases of one source and same-name routes behind a safe auto shortcut; equal concrete sources remain distinct. */
export function selectMagpiePickerModels<T extends PickerModel>(models: readonly T[], preserveScope = false): T[] {
	// Keep the complete catalog for exact-ID, wildcard and display-name scopes.
	if (preserveScope) return [...models];
	const autoNames = new Set(models.filter(model => model.magpieRoute?.group &&
		model.id === `auto/${magpieModelName(model.id)}`).map(model => magpieModelName(model.id)));
	const sources = new Map<string, Set<string>>();
	for (const model of models) {
		if (model.magpieRoute?.group) continue;
		const name = magpieModelName(model.id) ?? model.id;
		const ids = sources.get(name) ?? new Set<string>();
		ids.add(model.magpieRoute?.canonicalId ?? model.id);
		sources.set(name, ids);
	}
	const selected = new Map<string, T>();
	for (const model of models) {
		const name = magpieModelName(model.id) ?? model.id;
		const canonicalId = model.magpieRoute?.canonicalId ?? model.id;
		const autoRoute = model.magpieRoute?.group && canonicalId === `auto/${name}`;
		const qualified = !autoRoute && (model.magpieRoute?.group || autoNames.has(name) || (sources.get(name)?.size ?? 0) > 1);
		const previous = selected.get(canonicalId);
		// Preserve explicit source/group IDs when a short name could hide a choice.
		const canonicalPreference = qualified && previous
			? Number(previous.id === canonicalId) - Number(model.id === canonicalId) : 0;
		if (!previous || (canonicalPreference || compareRoutes(model, previous)) < 0) selected.set(canonicalId, model);
	}
	const entries = Array.from(selected.values());
	// A safe exact auto shortcut owns its short name; hide the same-name routes it represents.
	const shortAuto = new Map(entries.flatMap(model => {
		const name = magpieModelName(model.id);
		return name && model.id === name && model.magpieRoute?.group === true &&
			model.magpieRoute.canonicalId === `auto/${name}` ? [[name, model] as const] : [];
	}));
	const visible = shortAuto.size ? entries.filter(model => {
		const owner = shortAuto.get(magpieModelName(model.id) ?? "");
		return !owner || owner === model;
	}) : entries;
	return visible.map(model => {
		const name = magpieModelName(model.id) ?? model.id;
		return { ...model, name: model.magpieRoute?.group || autoNames.has(name) || (sources.get(name)?.size ?? 0) > 1 ? model.id : name };
	});
}
