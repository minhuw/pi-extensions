const SESSION_MODES = Symbol.for("pi-extensions.session-modes");

/** The modes active on each session's current branch, shared across extensions in this process. */
export interface SessionModesRegistry {
	modes: Map<string, Set<string>>;
	/** Called with a session id whenever its set changes. */
	listeners: Set<(sessionId: string) => void>;
}

const shared = globalThis as { [SESSION_MODES]?: SessionModesRegistry };

/** Reuse the registry if a consumer created it first. */
export function sessionModes(): SessionModesRegistry {
	return shared[SESSION_MODES] ??= { modes: new Map(), listeners: new Set() };
}

/** A session that never subscribed can tear down without creating the registry. */
export function unsubscribeModeListener(listener: (sessionId: string) => void): void {
	shared[SESSION_MODES]?.listeners.delete(listener);
}

/** Update one membership, then notify the listeners present at the time of the change. */
export function publishSessionMode(sessionId: string, mode: string, active: boolean): void {
	const registry = sessionModes();
	const modes = registry.modes.get(sessionId);
	if (active === (modes?.has(mode) ?? false)) return;
	if (active) {
		if (modes) modes.add(mode);
		else registry.modes.set(sessionId, new Set([mode]));
	} else if (modes) {
		modes.delete(mode);
		if (modes.size === 0) registry.modes.delete(sessionId);
	}
	for (const listener of [...registry.listeners]) {
		try {
			const result: unknown = listener(sessionId);
			// A listener can return a promise despite the void callback type.
			if (result instanceof Promise) result.catch(() => {});
		} catch {}
	}
}
