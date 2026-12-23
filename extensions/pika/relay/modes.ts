/** Delegation publishes each session's active modes here. Either extension can create the registry first. */
const SESSION_MODES = Symbol.for("pi-extensions.session-modes");

interface SessionModesRegistry {
	/** Mode names active on each top-level session's current branch, by session id. */
	modes: Map<string, Set<string>>;
	/** Called with a session id whenever its set changes. */
	listeners: Set<(sessionId: string) => void>;
}

const global = globalThis as { [SESSION_MODES]?: SessionModesRegistry };

export const sessionModes = (): SessionModesRegistry => global[SESSION_MODES] ??= { modes: new Map(), listeners: new Set() };

/** Whether the registry shows `mode` on for the session. */
export const hasMode = (sessionId: string | undefined, mode: string): boolean =>
	sessionId !== undefined && sessionModes().modes.get(sessionId)?.has(mode) === true;

/** Both coordinator modes keep the representative free to respond while agents work. */
export const hasCoordinatorMode = (sessionId: string | undefined): boolean =>
	hasMode(sessionId, "swarm") || hasMode(sessionId, "foreman");
