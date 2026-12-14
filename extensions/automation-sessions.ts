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
	deriveSessionId: (ctx?: SessionIdContext) => string;
	run: (options: {
		argv: readonly string[];
		session: string;
		cwd: string;
		timeoutMs: number;
	}) => Promise<unknown>;
}

export interface CloseTrackedSessionsOptions {
	activeByPiKey: Map<string, Set<string>>;
	config: TrackedSessionCloseConfig;
	ctx?: ExtensionContext;
	lastCtx?: ExtensionContext;
	lastPiKey?: string;
	explicitTargets?: readonly string[];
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

export async function closeTrackedSessions({
	activeByPiKey,
	config,
	ctx,
	lastCtx,
	lastPiKey,
	explicitTargets,
}: CloseTrackedSessionsOptions): Promise<string[]> {
	const targetCtx = ctx ?? lastCtx;
	const piKey = targetCtx
		? config.deriveSessionId(targetCtx)
		: (lastPiKey ?? "pi-default");
	const sessionsToClose = new Set<string>(explicitTargets ?? []);

	const currentSet = activeByPiKey.get(piKey);
	if (currentSet) {
		for (const s of currentSet) sessionsToClose.add(s);
		currentSet.clear();
		activeByPiKey.delete(piKey);
	}

	if (lastPiKey && lastPiKey !== piKey) {
		const prevSet = activeByPiKey.get(lastPiKey);
		if (prevSet) {
			for (const s of prevSet) sessionsToClose.add(s);
			prevSet.clear();
			activeByPiKey.delete(lastPiKey);
		}
	}

	try {
		targetCtx?.ui?.setStatus?.(config.statusKey, undefined);
	} catch {
		// Ignore UI errors in non-UI contexts.
	}

	const closed = [...sessionsToClose];
	if (closed.length > 0) {
		const runCwd = targetCtx?.cwd ?? process.cwd();
		await Promise.all(
			closed.map((s) =>
				config
					.run({
						argv: config.closeArgv(s),
						session: s,
						cwd: runCwd,
						timeoutMs: 15_000,
					})
					.catch(() => undefined),
			),
		);
	}
	return closed;
}
