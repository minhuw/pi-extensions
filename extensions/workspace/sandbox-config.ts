import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export interface SandboxSwitch {
	enabled: boolean;
	// Earlier entries recorded only the boolean. Never infer their origin from today's defaults.
	source?: "default" | "user" | "fork";
	platform?: string;
	configured?: true;
}

/** Only an absent global file selects the platform default: on wherever a backend exists. Never echo malformed JSON. */
export function sandboxDefault(platform = process.platform): SandboxSwitch | { failure: string } {
	const file = join(getAgentDir(), "sandbox.json");
	const invalid = {
		failure: `Invalid or unreadable sandbox.json at "${file}". Set "enabled" to true or false and reload, or run /sandbox on or /sandbox off.`,
	};
	if (!isAbsolute(file)) return invalid;
	try {
		const stat = lstatSync(file, { throwIfNoEntry: false });
		if (!stat) return { enabled: platform === "darwin" || platform === "linux", source: "default", platform };
		if (!stat.isFile()) return invalid;
		const config: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (!config || typeof config !== "object" || !("enabled" in config) || typeof config.enabled !== "boolean") return invalid;
		return { enabled: config.enabled, source: "default", platform, configured: true };
	} catch {
		return invalid;
	}
}

export function switchOrigin({ source, platform, configured }: SandboxSwitch): string {
	if (source !== "default" && source !== "user" && source !== "fork") return "legacy session setting (origin unknown)";
	const detail = source === "default" && configured ? "sandbox.json" : platform;
	return detail ? `${source} (${detail})` : source;
}

/** This names the platform's backend. Only the Processes probe can report availability. */
export function sandboxBackend(platform = process.platform): string {
	if (platform === "darwin") return "macOS sandbox-exec";
	if (platform === "linux") return "Linux Bubblewrap";
	return `unsupported on ${platform}`;
}
