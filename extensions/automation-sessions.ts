import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MAX_RESULT_BYTES, MAX_RESULT_LINES, truncateText } from "./automation-process.ts";

export { MAX_RESULT_LINES };

export const CHILD_SESSION_HOOKS = Symbol.for("pi-extensions.child-session-hooks");

export interface ChildSessionHook {
	name: string;
	extensionFactory: (pi: ExtensionAPI) => void;
}

export interface SharedSessionState {
	openInstances: Set<object>;
	hook?: ChildSessionHook;
}

export interface ChildSessionHookConfig {
	sharedKey: symbol;
	hookName: string;
	extensionFactory: (pi: ExtensionAPI) => void;
}

export interface SessionIdContext {
	sessionId?: string;
	sessionManager?: {
		getSessionId?: () => string | undefined;
		getSessionFile?: () => string | undefined;
	};
}

export interface SessionResultView {
	ok: boolean;
	status: string;
	exitCode: number | null;
	stdout: string;
	stderr: string;
	stdoutTruncated: boolean;
	stderrTruncated: boolean;
	argv: readonly string[];
	session: string;
	message?: string;
	image?: { mimeType: string };
}

export interface RenderSessionResultConfig {
	name: string;
	installHint: string;
}

export interface TrackedSessionCloseConfig {
	statusKey: string;
	closeArgv: (session: string) => readonly string[];
	run: (options: {
		argv: readonly string[];
		session: string;
		cwd: string;
		timeoutMs: number;
	}) => Promise<Pick<SessionResultView, "ok" | "status" | "message">>;
}

export interface CloseTrackedSessionsOptions {
	activeByPiKey: Map<string, Set<string>>;
	config: TrackedSessionCloseConfig;
	ctx?: ExtensionContext;
	lastCtx?: ExtensionContext;
	explicitTargets?: readonly string[];
}

/** `failure` is the reason a close did not succeed. */
export interface CloseOutcome {
	session: string;
	failure?: string;
}

export function getSharedState(sharedKey: symbol): SharedSessionState {
	const g = globalThis as Record<symbol, unknown>;
	let state = g[sharedKey] as SharedSessionState | undefined;
	if (!state) {
		state = {
			openInstances: new Set<object>(),
		};
		g[sharedKey] = state;
	}
	return state;
}

function getChildHooksSet(): Set<ChildSessionHook> {
	const g = globalThis as Record<symbol, unknown>;
	let hooks = g[CHILD_SESSION_HOOKS] as Set<ChildSessionHook> | undefined;
	if (!(hooks instanceof Set)) {
		hooks = new Set<ChildSessionHook>();
		g[CHILD_SESSION_HOOKS] = hooks;
	}
	return hooks;
}

export function setChildSessionHook(config: ChildSessionHookConfig, active: boolean): void {
	const state = getSharedState(config.sharedKey);
	state.hook ??= { name: config.hookName, extensionFactory: config.extensionFactory };
	const hooks = getChildHooksSet();
	if (active) {
		for (const item of [...hooks]) {
			if (item.name === config.hookName && item !== state.hook) {
				hooks.delete(item);
			}
		}
		hooks.add(state.hook);
	} else {
		for (const item of [...hooks]) {
			if (item.name === config.hookName) {
				hooks.delete(item);
			}
		}
	}
}

export function deriveSessionId(ctx?: SessionIdContext): string {
	const fromManager = ctx?.sessionManager?.getSessionId?.();
	const fromCtx = ctx?.sessionId;
	const sessionFile = ctx?.sessionManager?.getSessionFile?.();
	const fromFile = sessionFile ? path.basename(sessionFile, path.extname(sessionFile)) : undefined;

	const raw = (fromManager || fromCtx || fromFile || "").trim();
	if (!raw) return "pi-default";

	const sanitized = raw
		.replace(/[^a-zA-Z0-9_-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48)
		.replace(/-+$/g, "");

	if (!sanitized) return "pi-default";
	return `pi-${sanitized}`;
}

export function formatSessionStatus(
	label: string,
	activeSessions: ReadonlySet<string>,
): string | undefined {
	if (activeSessions.size === 0) return undefined;
	const list = [...activeSessions];
	if (list.length === 1) return `${label}: ${list[0]}`;
	return `${label}: ${list[0]} (+${list.length - 1})`;
}

export function renderSessionResult(
	result: SessionResultView,
	{ name, installHint }: RenderSessionResultConfig,
): string {
	if (result.status === "unavailable") {
		return result.message ?? installHint;
	}

	const parts: string[] = [];
	if (result.stdout.trim()) {
		parts.push(result.stdout.trimEnd());
	}
	if (result.stderr.trim()) {
		parts.push(result.stderr.trimEnd());
	}
	if (result.stdoutTruncated || result.stderrTruncated) {
		parts.push(
			`[Output truncated to ${MAX_RESULT_LINES} lines / ${Math.round(MAX_RESULT_BYTES / 1024)} KiB]`,
		);
	}
	if (!result.ok && result.message && !parts.some((p) => p.includes(result.message!))) {
		parts.push(result.message);
	}
	if (parts.length === 0) {
		if (result.image) {
			parts.push(`Captured screenshot (${result.image.mimeType}) in session ${result.session}.`);
		} else {
			parts.push(
				`${name} ${result.argv.join(" ")} completed (session: ${result.session}, exit: ${result.exitCode ?? 0}).`,
			);
		}
	}

	return truncateText(parts.join("\n\n")).text;
}

/** One line naming the closed sessions and, with each reason, the ones that did not close. */
export function formatCloseSummary(name: string, outcomes: readonly CloseOutcome[]): string {
	const closed = outcomes.filter(({ failure }) => failure === undefined).map(({ session }) => session);
	const failed = outcomes
		.filter(({ failure }) => failure !== undefined)
		.map(({ session, failure }) => `${session} (${failure})`);
	return [
		closed.length > 0 ? `Closed ${name} session(s): ${closed.join(", ")}` : "",
		failed.length > 0 ? `Failed to close ${name} session(s): ${failed.join(", ")}` : "",
	].filter(Boolean).join("; ");
}

/**
 * Close the explicit targets and every session this instance tracks, whichever Pi session opened it.
 * Only a successful close is forgotten, so a failed one can be retried.
 */
export async function closeTrackedSessions({
	activeByPiKey,
	config,
	ctx,
	lastCtx,
	explicitTargets,
}: CloseTrackedSessionsOptions): Promise<CloseOutcome[]> {
	const targetCtx = ctx ?? lastCtx;
	const targets = new Set(explicitTargets);
	for (const tracked of activeByPiKey.values()) {
		for (const session of tracked) targets.add(session);
	}

	try {
		targetCtx?.ui?.setStatus?.(config.statusKey, undefined);
	} catch {
		// Ignore UI errors in non-UI contexts.
	}

	const cwd = targetCtx?.cwd ?? process.cwd();
	return Promise.all(
		[...targets].map(async (session): Promise<CloseOutcome> => {
			try {
				const result = await config.run({
					argv: config.closeArgv(session),
					session,
					cwd,
					timeoutMs: 15_000,
				});
				if (!result.ok) return { session, failure: result.message || result.status };
			} catch (error) {
				return { session, failure: error instanceof Error ? error.message : String(error) };
			}
			for (const [piKey, tracked] of activeByPiKey) {
				tracked.delete(session);
				if (tracked.size === 0) activeByPiKey.delete(piKey);
			}
			return { session };
		}),
	);
}
