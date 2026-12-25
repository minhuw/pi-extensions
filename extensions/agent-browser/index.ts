import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { runAutomationProcess } from "../automation-process.ts";
import {
	CHILD_SESSION_HOOKS,
	closeTrackedSessions,
	deriveSessionId,
	formatCloseSummary,
	setChildSessionHook,
	formatSessionStatus,
	getSharedState,
	renderSessionResult,
	type CloseOutcome,
} from "../automation-sessions.ts";

export { CHILD_SESSION_HOOKS };
export type { ChildSessionHook } from "../automation-sessions.ts";

export const AGENT_BROWSER_STATUS_KEY = "agent-browser";
export const AGENT_BROWSER_SHARED_KEY = Symbol.for("pi-extensions.agent-browser");

const DEFAULT_TIMEOUT_MS = 120_000;

export const INSTALL_HINT =
	"agent-browser CLI is not installed or not in PATH. Install it with: npm install -g agent-browser && agent-browser install";

const CHILD_SESSION_HOOK_CONFIG = {
	sharedKey: AGENT_BROWSER_SHARED_KEY,
	hookName: "agent-browser",
	extensionFactory: agentBrowserExtension,
};

export type AgentBrowserRunStatus =
	| "success"
	| "truncated"
	| "timeout"
	| "cancelled"
	| "unavailable"
	| "error";

export interface AgentBrowserImage {
	data: string;
	mimeType: string;
	path: string;
}

export interface AgentBrowserRunResult {
	ok: boolean;
	status: AgentBrowserRunStatus;
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
	stdoutTruncated: boolean;
	stderrTruncated: boolean;
	binary: string;
	cwd: string;
	argv: readonly string[];
	session: string;
	subcommand?: string;
	message?: string;
	image?: AgentBrowserImage;
}

export interface RunAgentBrowserOptions {
	argv: readonly string[];
	cwd?: string;
	session?: string;
	timeoutMs?: number;
	binary?: string;
	env?: NodeJS.ProcessEnv;
	signal?: AbortSignal;
}

export interface ParsedAgentBrowserArgv {
	explicitSession?: string;
	subcommand?: string;
	screenshotPath?: string;
	screenshotBase64: boolean;
}

/**
 * Every `agent-browser --help` global option that takes a value, plus `-s` (a selector, never a
 * session). `--restore [name]` and `--hide-scrollbars <bool>` take an optional value and are
 * handled separately. Kept equal to `AGENT_BROWSER_GLOBAL_VALUE_FLAGS` in
 * `extensions/workspace/policy.ts`.
 */
const GLOBAL_VALUE_FLAGS = new Set([
	"--session",
	"-s",
	"--session-name",
	"--restore-save",
	"--restore-check-url",
	"--restore-check-text",
	"--restore-check-fn",
	"--cdp",
	"--cdp-headers",
	"--provider",
	"-p",
	"--device",
	"--engine",
	"--config",
	"--namespace",
	"--profile",
	"--state",
	"--headers",
	"--executable-path",
	"--extension",
	"--extensions",
	"--init-script",
	"--enable",
	"--args",
	"--user-agent",
	"--proxy",
	"--proxy-bypass",
	"--ca-cert",
	"--allowed-domains",
	"--idle-timeout",
	"--max-output",
	"--capture",
	"--action-policy",
	"--confirm-actions",
	"--color-scheme",
	"--input-mode",
	"--screenshot-dir",
	"--screenshot-quality",
	"--screenshot-format",
	"--download-path",
	"--model",
]);

const SCREENSHOT_VALUE_FLAGS = new Set([
	"--selector",
	"-S",
	"--format",
	"--quality",
	"--clip",
	"--threshold",
]);

/**
 * Commands `--restore [name]` never swallows: the ones with a guarded output path and the meta
 * subcommands. Kept equal to `AGENT_BROWSER_RESTORE_COMMANDS` in `extensions/workspace/policy.ts`.
 */
const RESTORE_COMMANDS = new Set([
	"screenshot",
	"pdf",
	"trace",
	"state",
	"download",
	"record",
	"network",
	"profiler",
	"diff",
	"close",
	"skills",
	"doctor",
	"install",
	"upgrade",
	"help",
	"version",
]);

const SCREENSHOT_IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".webp"];

/**
 * `screenshot [selector] [path]`, as the CLI reads it: with two positionals the second one is the
 * path. With one, it is a selector (and the screenshot goes to a temporary directory) when it
 * starts with `.`, `#` or `@` without being a relative path, or when it cannot be a path.
 */
function screenshotPathFromPositionals(positionals: readonly string[]): string | undefined {
	const first = positionals[0];
	if (first === undefined) return undefined;
	const second = positionals[1];
	if (second !== undefined) return second;
	const isRelativePath = first.startsWith("./") || first.startsWith("../");
	const isSelector =
		!isRelativePath && (first.startsWith(".") || first.startsWith("#") || first.startsWith("@"));
	const isPath =
		isRelativePath ||
		first.includes("/") ||
		SCREENSHOT_IMAGE_EXTENSIONS.some((ext) => first.toLowerCase().endsWith(ext));
	return isSelector || !isPath ? undefined : first;
}

const META_SUBCOMMANDS = new Set([
	"close",
	"skills",
	"doctor",
	"install",
	"upgrade",
	"help",
	"--help",
	"-h",
	"--version",
	"-V",
	"version",
]);

const boundApis = new WeakSet<ExtensionAPI>();

export const deriveBrowserSessionId = deriveSessionId;

export function parseAgentBrowserArgv(argv: readonly string[]): ParsedAgentBrowserArgv {
	let explicitSession: string | undefined;
	let subcommand: string | undefined;
	let screenshotBase64 = false;
	let endOfFlags = false;
	let isHelp = false;
	const screenshotPositionals: string[] = [];

	for (let i = 0; i < argv.length; i++) {
		const token = argv[i]!;

		if (!endOfFlags) {
			if (token === "--") {
				endOfFlags = true;
				// The CLI keeps `--` itself as a positional of the command that precedes it.
				if (subcommand === "screenshot") screenshotPositionals.push(token);
				continue;
			}
			if (token === "--session") {
				const next = argv[i + 1]?.trim();
				if (next) {
					explicitSession = next;
				}
				i++;
				continue;
			}
			if (token.startsWith("--session=")) {
				const val = token.slice("--session=".length).trim();
				if (val.length > 0) explicitSession = val;
				continue;
			}
			if (GLOBAL_VALUE_FLAGS.has(token)) {
				i++;
				continue;
			}
			if (subcommand === "screenshot" && SCREENSHOT_VALUE_FLAGS.has(token)) {
				i++;
				continue;
			}
			if (token === "--help" || token === "-h") {
				isHelp = true;
				subcommand = token;
				screenshotPositionals.length = 0;
				screenshotBase64 = false;
				continue;
			}
			if (subcommand === undefined && (token === "--version" || token === "-V")) {
				subcommand = token;
				continue;
			}
			if (subcommand === "screenshot" && (token === "--base64" || token === "--base64=true")) {
				screenshotBase64 = true;
				continue;
			}
			if (token === "--restore") {
				// `--restore [name]`: the name is optional and never swallows a command.
				const next = argv[i + 1];
				if (
					subcommand === undefined &&
					typeof next === "string" &&
					!next.startsWith("-") &&
					!RESTORE_COMMANDS.has(next)
				) {
					i++;
				}
				continue;
			}
			if (token.startsWith("-")) {
				// Boolean flags accept an optional `true`/`false` value.
				const next = argv[i + 1];
				if (next === "true" || next === "false") i++;
				continue;
			}
		}

		if (isHelp) {
			continue;
		}

		if (subcommand === undefined) {
			subcommand = token;
			continue;
		}

		if (subcommand === "screenshot") {
			screenshotPositionals.push(token);
		}
	}

	return {
		explicitSession,
		subcommand,
		screenshotPath: screenshotPathFromPositionals(screenshotPositionals),
		screenshotBase64,
	};
}

function detectImageMimeType(filePath: string): string {
	const ext = path.extname(filePath).toLowerCase();
	if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
	if (ext === ".webp") return "image/webp";
	if (ext === ".gif") return "image/gif";
	return "image/png";
}

export function formatBrowserStatus(activeSessions: ReadonlySet<string>): string | undefined {
	return formatSessionStatus("browser", activeSessions);
}

export async function runAgentBrowser(options: RunAgentBrowserOptions): Promise<AgentBrowserRunResult> {
	const binary =
		options.binary?.trim() ||
		process.env.AGENT_BROWSER_BIN?.trim() ||
		"agent-browser";
	const normalizedCwd = options.cwd?.trim() || undefined;
	const cwd = path.resolve(normalizedCwd ?? process.cwd());

	const parsed =
		Array.isArray(options.argv) &&
		options.argv.length > 0 &&
		options.argv.every((arg) => typeof arg === "string" && arg.length > 0)
			? parseAgentBrowserArgv(options.argv)
			: undefined;
	const session = parsed
		? (parsed.explicitSession ??
			(options.session?.trim() || undefined) ??
			(options.env?.AGENT_BROWSER_SESSION?.trim() || undefined) ??
			"pi-default")
		: options.session?.trim() || "pi-default";

	const makeResult = (
		overrides: Partial<AgentBrowserRunResult> & { status: AgentBrowserRunStatus },
	): AgentBrowserRunResult => ({
		ok: false,
		exitCode: null,
		signal: null,
		stdout: "",
		stderr: "",
		stdoutTruncated: false,
		stderrTruncated: false,
		binary,
		cwd,
		argv: options.argv ?? [],
		session,
		...(parsed ? { subcommand: parsed.subcommand } : {}),
		...overrides,
	});

	if (!parsed) {
		const message = "argv must be a non-empty array of non-empty strings.";
		return makeResult({ status: "error", stderr: message, message });
	}

	let tempDir: string | undefined;
	let tempScreenshotPath: string | undefined;

	try {
		let finalArgv = [...options.argv];
		if (parsed.subcommand === "screenshot" && !parsed.screenshotPath && !parsed.screenshotBase64) {
			tempDir = await mkdtemp(path.join(os.tmpdir(), "pi-agent-browser-shot-"));
			tempScreenshotPath = path.join(tempDir, "screenshot.png");
			finalArgv = [...options.argv, tempScreenshotPath];
		} else if (parsed.subcommand === "close" && !parsed.explicitSession) {
			finalArgv = ["--session", session, ...options.argv];
		}

		if (options.signal?.aborted) {
			return makeResult({
				status: "cancelled",
				message: "agent-browser invocation was cancelled before spawn.",
			});
		}

		const result = await runAutomationProcess({
			name: "agent-browser",
			installHint: INSTALL_HINT,
			binary,
			argv: finalArgv,
			cwd,
			env: {
				...process.env,
				...options.env,
				AGENT_BROWSER_SESSION: session,
			},
			timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
			signal: options.signal,
		});

		let image: AgentBrowserImage | undefined;
		if (parsed.subcommand === "screenshot" && result.ok && !parsed.screenshotBase64) {
			const targetShotPath =
				tempScreenshotPath ??
				(parsed.screenshotPath ? path.resolve(cwd, parsed.screenshotPath) : undefined);
			if (targetShotPath) {
				try {
					const st = await stat(targetShotPath);
					if (st.isFile()) {
						const bytes = await readFile(targetShotPath);
						image = {
							data: bytes.toString("base64"),
							mimeType: detectImageMimeType(targetShotPath),
							path: targetShotPath,
						};
					}
				} catch {
					// If the command did not write a file, proceed with text output only.
				}
			}
		}

		return makeResult({ ...result, ...(image ? { image } : {}) });
	} finally {
		if (tempDir) {
			await rm(tempDir, { recursive: true, force: true }).catch(() => {});
		}
	}
}

function prepareAgentBrowserArguments<T>(raw: unknown): T {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw as T;
	const args = { ...(raw as Record<string, unknown>) };
	for (const name of ["session", "cwd", "timeoutMs"]) {
		const value = args[name];
		if (typeof value === "string" && !value.trim() || name === "timeoutMs" && value === 0) delete args[name];
	}
	return args as T;
}

const AgentBrowserToolParameters = Type.Object({
	argv: Type.Array(Type.String({ minLength: 1 }), {
		minItems: 1,
		maxItems: 64,
		description:
			"Direct agent-browser CLI arguments, e.g. ['open', 'https://example.com'], ['snapshot', '-i'], ['click', '@e1'], ['screenshot'], or ['close'].",
	}),
	session: Type.Optional(
		Type.String({
			maxLength: 64,
			description: "Optional browser session name override; defaults to an isolated session per Pi session.",
		}),
	),
	cwd: Type.Optional(
		Type.String({
			description: "Optional working directory (defaults to session cwd).",
		}),
	),
	timeoutMs: Type.Optional(
		Type.Integer({
			minimum: 1_000,
			maximum: 600_000,
			description: `Wall-clock timeout in ms (default ${DEFAULT_TIMEOUT_MS}).`,
		}),
	),
});

export default function agentBrowserExtension(pi: ExtensionAPI): void {
	if (boundApis.has(pi)) return;
	boundApis.add(pi);

	// Deduplicate if loaded both by path and via CHILD_SESSION_HOOKS in the same ResourceLoader pass.
	let inLoadPass = true;
	if (pi.events && typeof pi.events.emit === "function" && typeof pi.events.on === "function") {
		const probe = { alreadyLoaded: false };
		pi.events.emit("pi-extensions.agent-browser.load-probe", probe);
		if (probe.alreadyLoaded) return;
		pi.events.on("pi-extensions.agent-browser.load-probe", (data) => {
			if (inLoadPass && data && typeof data === "object") {
				(data as { alreadyLoaded: boolean }).alreadyLoaded = true;
			}
		});
	}

	const instanceToken = {};
	const state = getSharedState(AGENT_BROWSER_SHARED_KEY);
	state.openInstances.add(instanceToken);
	setChildSessionHook(CHILD_SESSION_HOOK_CONFIG, true);

	const activeByPiKey = new Map<string, Set<string>>();
	let lastCtx: ExtensionContext | undefined;
	let lastPiKey: string | undefined;

	function getActiveSet(piKey: string): Set<string> {
		let set = activeByPiKey.get(piKey);
		if (!set) {
			set = new Set<string>();
			activeByPiKey.set(piKey, set);
		}
		return set;
	}

	function setUiStatus(ctx: ExtensionContext | undefined, piKey: string): void {
		const activeSet = activeByPiKey.get(piKey);
		const text = activeSet ? formatBrowserStatus(activeSet) : undefined;
		try {
			(ctx ?? lastCtx)?.ui?.setStatus?.(AGENT_BROWSER_STATUS_KEY, text);
		} catch {
			// Ignore UI errors in non-UI contexts.
		}
	}

	async function closeTrackedBrowserSessions(
		ctx?: ExtensionContext,
		explicitTargets?: readonly string[],
	): Promise<CloseOutcome[]> {
		return closeTrackedSessions({
			activeByPiKey,
			ctx,
			lastCtx,
			explicitTargets,
			config: {
				statusKey: AGENT_BROWSER_STATUS_KEY,
				closeArgv: (session) => ["--session", session, "close"],
				run: runAgentBrowser,
			},
		});
	}

	pi.on("session_start", async (_event, ctx) => {
		inLoadPass = false;
		state.openInstances.add(instanceToken);
		setChildSessionHook(CHILD_SESSION_HOOK_CONFIG, true);
		const nextPiKey = deriveBrowserSessionId(ctx);
		if (lastPiKey && lastPiKey !== nextPiKey && (activeByPiKey.get(lastPiKey)?.size ?? 0) > 0) {
			await closeTrackedBrowserSessions(ctx);
		}
		lastCtx = ctx;
		lastPiKey = nextPiKey;
		setUiStatus(ctx, nextPiKey);
	});

	// Not session_before_switch: another handler can still cancel the switch there.
	pi.on("session_shutdown", async (_event, ctx) => {
		await closeTrackedBrowserSessions(ctx);
		state.openInstances.delete(instanceToken);
		if (state.openInstances.size === 0) {
			setChildSessionHook(CHILD_SESSION_HOOK_CONFIG, false);
		}
	});

	pi.registerTool({
		name: "agent_browser",
		label: "Agent Browser",
		description:
			"Run the agent-browser CLI directly (no shell) to drive an isolated headless or headed Chrome/Chromium browser over CDP: open pages, inspect compact accessibility-tree snapshots with @eN element refs, click/fill/interact with elements, capture inline screenshot images, and close the browser session.",
		promptSnippet:
			"Drive an isolated browser session with agent-browser CLI (open, snapshot, click/fill @ref, inline screenshot, close).",
		parameters: AgentBrowserToolParameters,
		prepareArguments: prepareAgentBrowserArguments,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			lastCtx = ctx;
			const piKey = deriveBrowserSessionId(ctx);
			lastPiKey = piKey;

			const parsed = parseAgentBrowserArgv(params.argv);
			const targetSession =
				parsed.explicitSession ?? (params.session?.trim() || undefined) ?? piKey;
			const normalizedCwd = params.cwd?.trim() || undefined;
			const targetCwd = normalizedCwd ? path.resolve(ctx.cwd, normalizedCwd) : ctx.cwd;

			const result = await runAgentBrowser({
				argv: params.argv,
				session: targetSession,
				cwd: targetCwd,
				timeoutMs: params.timeoutMs,
				signal,
			});

			const activeSet = getActiveSet(piKey);
			if (parsed.subcommand === "close") {
				if (result.ok) activeSet.delete(result.session);
				if (activeSet.size === 0) activeByPiKey.delete(piKey);
				setUiStatus(ctx, piKey);
			} else if (result.ok && parsed.subcommand && !META_SUBCOMMANDS.has(parsed.subcommand)) {
				activeSet.add(result.session);
				setUiStatus(ctx, piKey);
			}

			const text = renderSessionResult(result, {
				name: "agent-browser",
				installHint: INSTALL_HINT,
			});
			const content: Array<
				| { type: "text"; text: string }
				| { type: "image"; data: string; mimeType: string }
			> = [{ type: "text", text }];

			if (result.image) {
				content.push({
					type: "image",
					data: result.image.data,
					mimeType: result.image.mimeType,
				});
			}

			return {
				content,
				details: result,
			};
		},
	});

	pi.registerCommand("agent-browser", {
		description:
			"Inspect or control the session's agent-browser daemon: /agent-browser [status | close | doctor]",
		handler: async (args, ctx) => {
			pi.appendEntry("pi-extensions.command", { command: "agent-browser", kind: "extension", extension: "agent-browser" });
			lastCtx = ctx;
			const piKey = deriveBrowserSessionId(ctx);
			lastPiKey = piKey;

			const trimmed = args.trim();
			const tokens = trimmed ? trimmed.split(/\s+/) : [];
			const subcommand = (tokens[0] ?? "status").toLowerCase();

			if (!trimmed || subcommand === "status") {
				const active = [...(activeByPiKey.get(piKey) ?? [])];
				const statusMsg =
					active.length === 0
						? `Agent Browser: idle (default session: ${piKey}, active sessions: none)`
						: `Agent Browser: active (${active.join(", ")}; default session: ${piKey})`;
				ctx.ui.notify(statusMsg, "info");
				return;
			}

			if (subcommand === "close") {
				const active = [...(activeByPiKey.get(piKey) ?? [])];
				const targets = active.length > 0 ? active : [piKey];
				const outcomes = await closeTrackedBrowserSessions(ctx, targets);
				setUiStatus(ctx, piKey);
				const failed = outcomes.some(({ failure }) => failure !== undefined);
				ctx.ui.notify(formatCloseSummary("agent-browser", outcomes), failed ? "warning" : "info");
				return;
			}

			if (subcommand === "doctor") {
				const result = await runAgentBrowser({
					argv: ["doctor"],
					session: piKey,
					cwd: ctx.cwd,
					timeoutMs: 30_000,
				});
				if (result.status === "unavailable") {
					ctx.ui.notify(result.message ?? INSTALL_HINT, "warning");
					return;
				}
				const output =
					[result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n") ||
					`agent-browser doctor exited with code ${result.exitCode ?? 0}`;
				ctx.ui.notify(output, result.ok ? "info" : "warning");
				return;
			}

			ctx.ui.notify("Usage: /agent-browser [status | close | doctor]", "warning");
		},
	});
}
