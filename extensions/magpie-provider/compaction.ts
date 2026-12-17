import type { Model } from "@earendil-works/pi-ai";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerNativeCompaction, type MagpieCompactionConfig } from "./native-compaction/lifecycle.ts";
import { magpieModelName } from "./model-identity.ts";

export const COMPACTION_CONFIG_FILE = "magpie-native-compaction.json";

function readConfigFile(path: string): Record<string, unknown> | undefined {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	let value: unknown;
	try { value = JSON.parse(text); }
	catch { throw new Error(`${path} must contain valid JSON.`); }
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`${path} must contain a JSON object.`);
	}
	return value as Record<string, unknown>;
}

export function loadMagpieCompactionConfig(
	cwd: string,
	projectTrusted: boolean,
	catalog: readonly Pick<Model<any>, "provider" | "api" | "id">[] = [],
): MagpieCompactionConfig {
	const config = { enabled: true, fallbackToBuiltin: true };
	let configuredModels: string[] | undefined;
	const paths = [join(getAgentDir(), COMPACTION_CONFIG_FILE)];
	if (projectTrusted) paths.push(join(cwd, ".pi", COMPACTION_CONFIG_FILE));
	for (const path of paths) {
		const value = readConfigFile(path);
		if (!value) continue;
		for (const key of Object.keys(value)) {
			if (!["enabled", "models", "fallbackToBuiltin"].includes(key)) {
				throw new Error(`${path} has an unsupported configuration field.`);
			}
		}
		for (const key of ["enabled", "fallbackToBuiltin"] as const) {
			if (value[key] === undefined) continue;
			if (typeof value[key] !== "boolean") throw new Error(`${path}: ${key} must be a boolean.`);
			config[key] = value[key];
		}
		if (value.models !== undefined) {
			if (!Array.isArray(value.models) || value.models.some(id =>
				typeof id !== "string" || magpieModelName(id) === undefined,
			)) {
				throw new Error(`${path}: models must contain exact bare or qualified model IDs, not wildcard patterns.`);
			}
			configuredModels = value.models;
		}
	}

	const models = new Set(configuredModels);
	const configuredNames = configuredModels && new Set(configuredModels.map(magpieModelName));
	for (const model of catalog) {
		if (model.provider !== "magpie" || model.api !== "openai-responses") continue;
		const name = magpieModelName(model.id);
		if (name === undefined) continue;
		const matches = configuredNames === undefined
			? /^(?:(?:gpt|chatgpt)-.+|o\d+(?:[-.].+)?)$/.test(name)
			: configuredNames.has(name);
		if (matches) models.add(model.id);
	}
	return { ...config, models: [...models] };
}

export function registerMagpieCompaction(pi: ExtensionAPI): void {
	registerNativeCompaction(pi, ctx =>
		loadMagpieCompactionConfig(ctx.cwd, ctx.isProjectTrusted(), ctx.modelRegistry.getAll()),
	);
}
