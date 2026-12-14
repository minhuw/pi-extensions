import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface JsonDefaultOptions<T> {
	path: string;
	/** Returns the valid value from the parsed JSON, or undefined when the file is invalid. */
	parse: (parsed: unknown) => T | undefined;
	/** Value used when the file is missing or invalid. */
	fallback: T;
	/** Called with the path when the file exists but cannot be read, parsed, or validated. */
	onInvalid?: (path: string) => void;
}

/** Reads a JSON default file, falling back silently on ENOENT and reporting other failures. */
export async function readJsonDefault<T>({ path, parse, fallback, onInvalid }: JsonDefaultOptions<T>): Promise<T> {
	try {
		const value = parse(JSON.parse(await readFile(path, "utf8")));
		if (value !== undefined) return value;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
	}
	onInvalid?.(path);
	return fallback;
}

/** Atomically writes a JSON default file with mode 0600, creating its directory if needed. */
export async function writeJsonDefault(path: string, value: unknown): Promise<void> {
	const temporary = `${path}.${randomUUID()}.tmp`;
	await mkdir(dirname(path), { recursive: true });
	try {
		await writeFile(temporary, `${JSON.stringify(value)}\n`, { flag: "wx", mode: 0o600 });
		await rename(temporary, path);
	} finally {
		await rm(temporary, { force: true });
	}
}

export async function removeJsonDefault(path: string): Promise<void> {
	await rm(path, { force: true });
}
