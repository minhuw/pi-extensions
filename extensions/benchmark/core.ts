import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { open, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Type, type Static, type TSchema } from "typebox";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";

export const LINE_PATTERN = "^[^\\x00-\\x1f\\x7f-\\x9f]+$";
export const METRIC_NAME_PATTERN = "^[a-zA-Z][a-zA-Z0-9_]{0,47}$";
export const METRIC_NAME_REGEX = new RegExp(METRIC_NAME_PATTERN);
export const METRIC_NAME_MAX = 48;
export const METRIC_LABEL_MAX = 48;
export const METRIC_UNIT_MAX = 16;
export const METRIC_MIN_ITEMS = 1;
export const METRIC_MAX_ITEMS = 8;
export const HARNESS_COMMAND_MAX = 2000;
export const HARNESS_FILE_MAX = 240;
export const HARNESS_FILES_MAX = 16;
export const HARNESS_TIMEOUT_MAX = 1800;
export const line = (maxLength: number) => Type.String({ minLength: 1, maxLength, pattern: LINE_PATTERN });
export const metricNameSchema = Type.String({ pattern: METRIC_NAME_PATTERN });
export const metricBaseFields = {
	name: metricNameSchema,
	label: Type.Optional(line(METRIC_LABEL_MAX)),
	unit: Type.Optional(line(METRIC_UNIT_MAX)),
};
const LINE = new RegExp(LINE_PATTERN);
export function validLine(value: unknown, max: number, empty = false): value is string {
	return typeof value === "string" && (empty || value.trim().length > 0) && value.length <= max && (value.length === 0 || LINE.test(value));
}
export interface HarnessBase {
	root: string;
	command: string;
	checkCommand?: string;
	/** Canonical project-relative path -> SHA-256. */
	files: Record<string, string>;
	/** Declared path -> its key in `files`. Absent in records saved before it existed. */
	bindings?: Record<string, string>;
	repetitions: number;
	timeoutSeconds: number;
}
export interface Harness extends HarnessBase {}
export interface Measurement { samples: Record<string, number>[]; values: Record<string, number>; timestamp: number }
/** Errors for a harness whose working directory moved or whose pinned files changed. */
export interface HarnessMessages { moved: string; changed: string }
const PINNED: HarnessMessages = { moved: "Benchmark working directory changed.", changed: "Benchmark harness changed." };
const MAX_HARNESS_FILE_BYTES = 4 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0);
export function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }

interface ArgumentSchema {
	minimum?: number;
	properties?: Record<string, ArgumentSchema>;
	required?: string[];
	items?: ArgumentSchema;
}
const blankArgument = (value: unknown) => typeof value === "string" && !value.trim();
function prepareObjectArguments(schema: ArgumentSchema, raw: Record<string, unknown>): Record<string, unknown> {
	const args = { ...raw };
	const required = schema.required ?? [];
	for (const [name, value] of Object.entries(raw)) {
		const field = schema.properties?.[name];
		if (!field) continue;
		let items = value;
		if (!required.includes(name)) {
			if (blankArgument(value) || (value === 0 && (field.minimum ?? 0) > 0)) {
				delete args[name];
				continue;
			}
			if (Array.isArray(value)) {
				const kept = value.filter(item => !blankArgument(item));
				if (kept.length) args[name] = kept;
				else { delete args[name]; continue; }
				items = kept;
			}
		}
		if (Array.isArray(items) && field.items?.properties) {
			args[name] = items.map(item => record(item) ? prepareObjectArguments(field.items!, item) : item);
		}
	}
	return args;
}

/** For `prepareArguments`: a copy of `raw` without blank optional fields, and without 0 where the schema's minimum is above it. Required fields stay for validation. */
export function omitBlankOptionals<T extends TSchema>(schema: T, raw: unknown): Static<T> {
	if (!record(raw)) return raw as Static<T>;
	return prepareObjectArguments(schema as ArgumentSchema, raw) as Static<T>;
}

export const bounded = (value: unknown, max: number): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= max;

async function hashHarnessFile(absolute: string): Promise<string> {
	let handle;
	try {
		handle = await open(absolute, OPEN_FLAGS);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "EISDIR" || code === "ENXIO" || code === "EOPNOTSUPP") {
			throw new Error("Benchmark harness files must be regular files.");
		}
		throw error;
	}
	try {
		const info = await handle.stat();
		if (!info.isFile()) throw new Error("Benchmark harness files must be regular files.");
		if (info.size > MAX_HARNESS_FILE_BYTES) throw new Error("Benchmark harness files must be smaller than 4 MiB.");
		const digest = createHash("sha256");
		const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
		let total = 0;
		for (;;) {
			const remaining = MAX_HARNESS_FILE_BYTES - total;
			const toRead = Math.min(buffer.length, remaining + 1);
			const { bytesRead } = await handle.read(buffer, 0, toRead, null);
			if (bytesRead === 0) break;
			total += bytesRead;
			if (total > MAX_HARNESS_FILE_BYTES) throw new Error("Benchmark harness files must be smaller than 4 MiB.");
			digest.update(buffer.subarray(0, bytesRead));
		}
		return digest.digest("hex");
	} finally {
		await handle.close();
	}
}

/** Hash declared harness files and record where each path leads, rejecting escapes, non-regular files, and files over 4 MiB. */
export async function fingerprint(cwd: string, files: string[]): Promise<Required<Pick<Harness, "files" | "bindings">>> {
	const root = await realpath(cwd);
	const hashes: Record<string, string> = Object.create(null);
	const bindings: Record<string, string> = Object.create(null);
	for (const file of files) {
		if (path.isAbsolute(file)) throw new Error("Benchmark files must be relative to the project.");
		// path.resolve would collapse `link/..` lexically; a command that opens the path follows the link first.
		const absolute = await realpath(`${root}${path.sep}${file}`);
		const relative = path.relative(root, absolute);
		if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("Benchmark file escapes the project.");
		bindings[file] = relative;
		if (Object.hasOwn(hashes, relative)) continue;
		hashes[relative] = await hashHarnessFile(absolute);
	}
	return { files: hashes, bindings };
}
/** Compare entries regardless of key order, which a saved record does not keep for integer-like names. */
const sameEntries = (a: Record<string, string>, b: Record<string, string>) => isDeepStrictEqual({ ...a }, { ...b });
export async function verifyHarness(cwd: string, harness: Pick<Harness, "root" | "files" | "bindings">, messages = PINNED): Promise<void> {
	if (await realpath(cwd) !== harness.root) throw new Error(messages.moved);
	const actual = await fingerprint(cwd, Object.keys(harness.bindings ?? harness.files));
	if (!sameEntries(actual.files, harness.files) || (harness.bindings && !sameEntries(actual.bindings, harness.bindings))) throw new Error(messages.changed);
}
export function parseMetrics(output: string, names: string[]): Record<string, number> {
	const values: Record<string, number> = Object.create(null);
	for (const line of output.split(/\r?\n/)) {
		const match = /^METRIC ([a-zA-Z][a-zA-Z0-9_]*)=(\S+)\s*$/.exec(line);
		if (!match || !names.includes(match[1]!)) continue;
		if (Object.hasOwn(values, match[1]!)) throw new Error(`Duplicate metric '${match[1]}'.`);
		const value = Number(match[2]);
		if (!Number.isFinite(value)) throw new Error(`Non-finite metric '${match[1]}'.`);
		values[match[1]!] = value;
	}
	if (names.some(name => !Object.hasOwn(values, name))) throw new Error(`Benchmark must print one METRIC name=value line for every metric: ${names.join(", ")}`);
	return values;
}
const ascending = (values: number[]) => [...values].sort((a, b) => a - b);
function middle(sorted: number[]): number {
	const index = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[index]! : sorted[index - 1]! / 2 + sorted[index]! / 2;
}
export function median(samples: Record<string, number>[], names: string[]): Record<string, number> {
	const values: Record<string, number> = Object.create(null);
	for (const name of names) values[name] = middle(ascending(samples.map(sample => sample[name]!)));
	return values;
}
export interface Summary { median: number; min: number; max: number; count: number }
export type Noise = "within noise" | "outside noise" | "noise unknown";
export function summarize(samples: number[]): Summary {
	if (!samples.length) throw new Error("A benchmark summary needs at least one sample.");
	if (!samples.every(Number.isFinite)) throw new Error("Benchmark samples must be finite numbers.");
	const sorted = ascending(samples);
	return { median: middle(sorted), min: sorted[0]!, max: sorted.at(-1)!, count: sorted.length };
}
/** A coarse check: inclusive min–max ranges that overlap or touch are within noise. */
export function noise(a: number[], b: number[]): Noise {
	const x = summarize(a), y = summarize(b);
	if (x.count < 2 || y.count < 2) return "noise unknown";
	return x.min <= y.max && y.min <= x.max ? "within noise" : "outside noise";
}
/** Run a command through Pi's bash tool and return its complete output. `what` names it in errors. */
async function bash(ctx: ExtensionToolContext, command: string, timeoutSeconds: number, signal: AbortSignal | undefined, assertOwner: () => void, what: string): Promise<string> {
	assertOwner(); signal?.throwIfAborted();
	const result = await ctx.executeTool("bash", { command, timeout: timeoutSeconds }, { signal });
	assertOwner(); signal?.throwIfAborted();
	const text = result.result.content.filter(part => part.type === "text").map(part => part.text).join("\n");
	if (result.isError) throw new Error(`${what} command failed: ${text.slice(-1500)}`);
	const structured: unknown = result.result.structuredContent;
	// The Processes extension's bash returns a still-running command as a success; it has no exit status or complete output yet.
	if (record(structured) && typeof structured.background_reason === "string") {
		throw new Error(`${what} command moved to the background as process ${structured.process_name} (${structured.process_id}) because ${structured.background_reason}; it did not finish. Stop that process before measuring again.`);
	}
	const details: unknown = result.result.details;
	if (record(details) && record(details.truncation) && details.truncation.truncated === true) {
		// Bash's display tail can omit metrics or hide duplicates; parse the saved full output.
		if (!bounded(details.fullOutputPath, 4096)) throw new Error(`${what} output was truncated without a full output file.`);
		const output = await readFile(details.fullOutputPath, { encoding: "utf8", signal });
		assertOwner(); signal?.throwIfAborted();
		return output;
	}
	return text;
}
export async function measure(ctx: ExtensionToolContext, harness: Harness, names: string[], signal: AbortSignal | undefined, assertOwner: () => void, messages = PINNED): Promise<Measurement> {
	const samples: Record<string, number>[] = [];
	// Verifying before every command keeps samples of different files out of one result.
	const run = async (command: string) => {
		await verifyHarness(ctx.cwd, harness, messages);
		return bash(ctx, command, harness.timeoutSeconds, signal, assertOwner, "Benchmark/check");
	};
	for (let index = 0; index < harness.repetitions; index++) samples.push(parseMetrics(await run(harness.command), names));
	if (harness.checkCommand) await run(harness.checkCommand);
	await verifyHarness(ctx.cwd, harness, messages);
	assertOwner();
	return { samples, values: median(samples, names), timestamp: Date.now() };
}

/** One or two labeled commands run against the same pinned files. */
export interface Rounds extends Omit<HarnessBase, "command" | "checkCommand"> {
	commands: { label: string; command: string }[];
}
export interface Side { label: string; samples: Record<string, number>[] }
/** Run every command once per round, in order (A, B, A, B, …), and return each command's samples. */
export async function runRounds(ctx: ExtensionToolContext, rounds: Rounds, names: string[], signal: AbortSignal | undefined, messages = PINNED): Promise<Side[]> {
	const sides: Side[] = rounds.commands.map(({ label }) => ({ label, samples: [] }));
	for (let round = 0; round < rounds.repetitions; round++) {
		for (const [index, { label, command }] of rounds.commands.entries()) {
			await verifyHarness(ctx.cwd, rounds, messages);
			const output = await bash(ctx, command, rounds.timeoutSeconds, signal, () => {}, `Benchmark ${label}`);
			try { sides[index]!.samples.push(parseMetrics(output, names)); }
			catch (error) { throw new Error(`Benchmark ${label}: ${(error as Error).message}`, { cause: error }); }
		}
	}
	await verifyHarness(ctx.cwd, rounds, messages);
	return sides;
}

export interface MetricDefinition { name: string; label: string; unit: string; direction: "lower" | "higher" }
/** B's median relative to A's in percent, or the absolute change when A's median is zero. */
export type Change = { percent: number } | { absolute: number };
export interface MetricResult { name: string; summaries: Summary[]; change?: Change }
export interface Verdict { verdict: string; reason?: string }
export interface Comparison { metrics: MetricResult[]; verdict: Verdict }
export interface Roles { objective: string; errors?: string; work?: string }

export function change(a: number, b: number): Change {
	if (!Number.isFinite(a) || !Number.isFinite(b)) return { absolute: Number.NaN };
	if (a === b) return { percent: 0 };
	return a === 0 ? { absolute: b - a } : { percent: (b - a) / Math.abs(a) * 100 };
}
const NUMBER_FORMAT = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 6 });
export function number(value: number): string { return NUMBER_FORMAT.format(value); }
export function quantity(value: number | undefined, unit: string): string {
	return value === undefined ? "—" : `${number(value)}${unit ? ` ${unit}` : ""}`;
}
export function spread(summary: Summary, unit: string): string {
	return `${quantity(summary.median, unit)} (range ${number(summary.min)}–${quantity(summary.max, unit)}, n=${summary.count})`;
}
export function formatChange(delta: Change | undefined, unit: string): string {
	if (!delta) return "—";
	const value = "percent" in delta ? delta.percent : delta.absolute;
	if (!Number.isFinite(value)) return "—";
	const sign = value > 0 ? "+" : "";
	// Relative change is undefined at a zero baseline; show the absolute change instead.
	return "percent" in delta ? `${sign}${number(value)}%` : `${sign}${quantity(value, unit)} (absolute)`;
}
export const cell = (text: string): string => text.replaceAll("\\", "\\\\").replaceAll("|", "\\|").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
/**
 * Summarize every metric for one or two sides and judge the objective. Two sides compare B against A;
 * one side is only checked for errors and unequal work, and is otherwise "measured".
 */
export function compare(metrics: MetricDefinition[], roles: Roles, sides: Side[]): Comparison {
	const column = (side: Side, name: string) => side.samples.map(sample => sample[name]!);
	const results = metrics.map(({ name }): MetricResult => {
		const summaries = sides.map(side => summarize(column(side, name)));
		return sides.length === 2 ? { name, summaries, change: change(summaries[0]!.median, summaries[1]!.median) } : { name, summaries };
	});
	const reasons: string[] = [];
	if (roles.errors) {
		const failed = sides.map(side => ({ side, count: column(side, roles.errors!).filter(value => value > 0).length })).filter(({ count }) => count);
		if (failed.length) reasons.push(`errors reported in ${failed.map(({ side, count }) => `${count} of ${side.samples.length} runs of ${side.label}`).join(" and ")}`);
	}
	if (roles.work && new Set(sides.flatMap(side => column(side, roles.work!))).size > 1) reasons.push("work differs between runs");
	if (sides.length === 2 && sides.some(side => side.samples.length < 2)) reasons.push("fewer than 2 samples");
	const verdict = (): Verdict => {
		if (reasons.length) return { verdict: "inconclusive", reason: reasons.join("; ") };
		if (sides.length !== 2) return { verdict: "measured" };
		const [a, b] = sides as [Side, Side];
		const objective = metrics.find(metric => metric.name === roles.objective)!;
		if (noise(column(a, objective.name), column(b, objective.name)) === "within noise") return { verdict: "no measurable difference" };
		const { summaries: [x, y] } = results.find(result => result.name === objective.name)!;
		const lower = y!.median < x!.median;
		return { verdict: `${b.label} is ${lower === (objective.direction === "lower") ? "better" : "worse"} than ${a.label}` };
	};
	return { metrics: results, verdict: verdict() };
}
