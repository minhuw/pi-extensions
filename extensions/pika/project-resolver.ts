import { basename } from "node:path";
import type { RepositoryInfo } from "./repository.ts";

export type RepositoryResolver = (cwd: string) => Promise<RepositoryInfo>;

export interface TimedRepositoryOptions {
	/** Resolver to ask; omit when `pending` already resolves the repository. */
	resolver?: RepositoryResolver;
	/** An already-started resolution to wait for instead of calling `resolver`. */
	pending?: Promise<RepositoryInfo | void>;
	/** Absolute `Date.now()` deadline that caps the timeout. */
	deadline?: number;
}

export interface TimedRepositoryNameOptions extends TimedRepositoryOptions {
	full?: false;
}

export interface TimedRepositoryInfoOptions extends TimedRepositoryOptions {
	full: true;
}

/** The project name from a resolver answer, else the cwd's basename, else the cwd itself. */
export function projectName(cwd: string, project?: unknown): string {
	return typeof project === "string" && project.trim() ? project : basename(cwd) || cwd;
}

/** Resolves the project name within `timeoutMs` (capped by `deadline`); failures and timeouts use the fallback. */
export function timedRepository(cwd: string, timeoutMs: number, options?: TimedRepositoryNameOptions): Promise<string>;
/** Resolves the repository within `timeoutMs` (capped by `deadline`), preserving its fields and rejecting on timeout. */
export function timedRepository(cwd: string, timeoutMs: number, options: TimedRepositoryInfoOptions): Promise<RepositoryInfo>;
export async function timedRepository(
	cwd: string,
	timeoutMs: number,
	options: TimedRepositoryNameOptions | TimedRepositoryInfoOptions = {},
): Promise<string | RepositoryInfo> {
	const info = await repositoryWithin(cwd, timeoutMs, options).catch((error): RepositoryInfo => {
		if (options.full) throw error;
		return {};
	});
	return options.full ? info : projectName(cwd, info.project);
}

/** One timed wait around a resolver, whether called now or already pending. */
async function repositoryWithin(cwd: string, timeoutMs: number, options: TimedRepositoryOptions): Promise<RepositoryInfo> {
	const source = options.pending ?? options.resolver;
	if (!source) return {};
	const resolution = typeof source === "function" ? Promise.resolve().then(() => source(cwd)) : source;
	const budget = options.deadline === undefined ? timeoutMs : Math.min(timeoutMs, options.deadline - Date.now());
	const message = `no repository within ${timeoutMs / 1000} s`;
	if (budget <= 0) throw new Error(message);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new Error(message)), budget);
		timer.unref?.();
	});
	try {
		const info = await Promise.race([resolution, timeout]);
		return (info as RepositoryInfo | undefined) ?? {};
	} finally {
		clearTimeout(timer);
	}
}
