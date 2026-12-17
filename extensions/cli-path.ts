import { accessSync, constants, statSync } from "node:fs";
import { basename, delimiter, isAbsolute, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

/** Find a native CLI without running it or implicitly searching the working directory. */
export function findExecutable(name: string): string | undefined {
	if (!name || basename(name) !== name) return undefined;
	const windows = process.platform === "win32";
	const file = windows && !name.toLowerCase().endsWith(".exe") ? `${name}.exe` : name;
	// Pi's Bash tool prepends its managed bin unless PATH already includes it.
	const bin = join(getAgentDir(), "bin");
	const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
	const dirs = (process.env[pathKey] ?? "").split(delimiter);
	if (!dirs.includes(bin)) dirs.unshift(bin);
	for (const dir of dirs) {
		if (!isAbsolute(dir)) continue;
		const candidate = join(dir, file);
		try {
			if (!statSync(candidate, { throwIfNoEntry: false })?.isFile()) continue;
			if (!windows) accessSync(candidate, constants.X_OK);
			return candidate;
		} catch {
			// An inaccessible PATH entry or file doesn't rule out a later match.
		}
	}
	return undefined;
}
