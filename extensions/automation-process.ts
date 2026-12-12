import { spawn, type ChildProcess } from "node:child_process";
import { stat } from "node:fs/promises";

const EXIT_STDIO_GRACE_MS = 100;
const KILL_DELAY_MS = 500;
const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;
export const MAX_RESULT_BYTES = 50 * 1024;
export const MAX_RESULT_LINES = 2000;

interface AutomationProcessOptions {
	name: string;
	installHint: string;
	binary: string;
	argv: readonly string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	timeoutMs: number;
	signal?: AbortSignal;
	// An empty string requests a pipe with immediate EOF. Omission ignores stdin.
	stdin?: string;
	// A CLI can report failure in its output even when it exits with code zero.
	inspectStdout?: (rawStdout: string) => { failed: boolean; errorMessage?: string };
}

interface ProcessResult {
	ok: boolean;
	status: "success" | "truncated" | "error" | "timeout" | "cancelled";
	message?: string;
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
	stdoutTruncated: boolean;
	stderrTruncated: boolean;
}

interface SpawnFailure {
	ok: false;
	status: "error" | "unavailable";
	message: string;
	stderr: string;
}

class BoundedOutput {
	private readonly chunks: Buffer[] = [];
	private totalBytes = 0;

	push(chunk: Buffer): void {
		const remaining = MAX_CAPTURE_BYTES - this.totalBytes;
		this.totalBytes += chunk.length;
		if (remaining <= 0) return;
		this.chunks.push(chunk.length <= remaining ? chunk : chunk.subarray(0, remaining));
	}

	get truncated(): boolean {
		return this.totalBytes > MAX_CAPTURE_BYTES;
	}

	text(): string {
		return Buffer.concat(this.chunks).toString("utf8");
	}
}

export function truncateText(input: string): { text: string; truncated: boolean } {
	const lines = input.split("\n", MAX_RESULT_LINES + 1);
	const truncated = lines.length > MAX_RESULT_LINES;
	const text = truncated ? lines.slice(0, MAX_RESULT_LINES).join("\n") : input;
	const buf = Buffer.from(text, "utf8");
	if (buf.length > MAX_RESULT_BYTES) {
		return {
			text: buf.subarray(0, MAX_RESULT_BYTES).toString("utf8").replace(/\uFFFD+$/, ""),
			truncated: true,
		};
	}
	return { text, truncated };
}

async function checkWorkingDirectoryError(cwd: string): Promise<string | undefined> {
	try {
		const st = await stat(cwd);
		if (!st.isDirectory()) {
			return `Working directory is not a directory: ${cwd}`;
		}
		return undefined;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ENOENT") {
			return `Working directory does not exist: ${cwd}`;
		}
		if (code === "ENOTDIR") {
			return `Working directory is not a directory: ${cwd}`;
		}
		const detail = err instanceof Error ? err.message : String(err);
		return `Working directory is not accessible (${cwd}): ${detail}`;
	}
}

async function diagnoseSpawnError(
	err: NodeJS.ErrnoException,
	{ binary, cwd, installHint }: AutomationProcessOptions,
): Promise<SpawnFailure> {
	if (err.code === "ENOENT" || err.code === "ENOTDIR") {
		const cwdError = await checkWorkingDirectoryError(cwd);
		if (cwdError) {
			return { ok: false, status: "error", stderr: cwdError, message: cwdError };
		}
		if (err.code === "ENOENT") {
			return { ok: false, status: "unavailable", stderr: installHint, message: installHint };
		}
	}
	const message = `Failed to execute ${binary}: ${err.message}`;
	return { ok: false, status: "error", stderr: message, message };
}

function terminateChild(child: ChildProcess): void {
	try {
		child.kill("SIGTERM");
	} catch {
		// The child may have already exited.
	}
	const killTimer = setTimeout(() => {
		try {
			child.kill("SIGKILL");
		} catch {
			// The child may have already exited.
		}
	}, KILL_DELAY_MS);
	killTimer.unref?.();
}

export async function runAutomationProcess(
	options: AutomationProcessOptions,
): Promise<ProcessResult | SpawnFailure> {
	const { binary, argv, cwd, env, stdin, signal, timeoutMs, name } = options;
	let child: ChildProcess;
	try {
		child = spawn(binary, argv, {
			cwd,
			shell: false,
			windowsHide: true,
			stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
			env,
		});
	} catch (err) {
		return diagnoseSpawnError(err as NodeJS.ErrnoException, options);
	}

	if (stdin !== undefined && child.stdin) {
		// The CLI may exit without reading its input.
		child.stdin.on("error", () => {});
		child.stdin.end(stdin, "utf8");
	}

	const stdoutCapture = new BoundedOutput();
	const stderrCapture = new BoundedOutput();
	child.stdout?.on("data", (chunk: Buffer) => stdoutCapture.push(chunk));
	child.stderr?.on("data", (chunk: Buffer) => stderrCapture.push(chunk));

	let spawnError: NodeJS.ErrnoException | undefined;
	let childExited = false;
	let graceTimer: NodeJS.Timeout | undefined;
	const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
		child.on("error", (err: NodeJS.ErrnoException) => {
			spawnError = err;
			resolve({ code: null, signal: null });
		});
		child.on("close", (code, sig) => {
			resolve({ code, signal: sig });
		});
		// Give trailing output time to drain, even if descendants keep the pipes open.
		child.on("exit", (code, sig) => {
			childExited = true;
			graceTimer = setTimeout(() => resolve({ code, signal: sig }), EXIT_STDIO_GRACE_MS);
		});
	});

	let reason: "timeout" | "cancelled" | undefined;
	function terminateOnce(request: "timeout" | "cancelled"): void {
		if (reason !== undefined || childExited) return;
		reason = request;
		terminateChild(child);
	}
	const onAbort = () => terminateOnce("cancelled");
	signal?.addEventListener("abort", onAbort, { once: true });
	const timer = setTimeout(() => terminateOnce("timeout"), timeoutMs);
	timer.unref?.();

	const exit = await exited;
	clearTimeout(timer);
	clearTimeout(graceTimer);
	signal?.removeEventListener("abort", onAbort);
	child.stdin?.destroy();
	child.stdout?.destroy();
	child.stderr?.destroy();
	if (spawnError) return diagnoseSpawnError(spawnError, options);

	const rawStdout = stdoutCapture.text();
	const inspection = reason === undefined ? options.inspectStdout?.(rawStdout) : undefined;
	const stdout = truncateText(rawStdout);
	const stderr = truncateText(stderrCapture.text());
	const output = {
		exitCode: exit.code,
		signal: exit.signal,
		stdout: stdout.text,
		stderr: stderr.text,
		stdoutTruncated: stdoutCapture.truncated || stdout.truncated,
		stderrTruncated: stderrCapture.truncated || stderr.truncated,
	};
	if (reason === "timeout") {
		const message = `${name} timed out after ${timeoutMs} ms.`;
		return { ...output, ok: false, status: "timeout", message, stderr: output.stderr || message };
	}
	if (reason === "cancelled") {
		const message = `${name} invocation was cancelled.`;
		return { ...output, ok: false, status: "cancelled", message };
	}
	if (exit.code !== 0 || inspection?.failed) {
		const fallback = exit.signal
			? `${name} terminated by signal ${exit.signal}.`
			: `${name} exited with code ${exit.code ?? "null"}.`;
		return { ...output, ok: false, status: "error", message: inspection?.errorMessage ?? fallback };
	}
	if (output.stdoutTruncated || output.stderrTruncated) {
		const message = `Output exceeded ${MAX_RESULT_LINES} lines or ${Math.round(MAX_RESULT_BYTES / 1024)} KiB and was truncated.`;
		return { ...output, ok: true, status: "truncated", message };
	}
	return { ...output, ok: true, status: "success", message: undefined };
}
