import type { Theme } from "@earendil-works/pi-coding-agent";

const SESSION_MODES = Symbol.for("pi-extensions.session-modes");

export interface ForemanPool {
	workers: readonly { provider: string; modelId: string }[];
	thinking?: string;
	/** Arena defaults to on for each new Foreman activation. An absent flag means off. */
	arena?: true;
}

/** Foreman is active only with an explicit pool. */
export type DelegationMode = "off" | "swarm" | ForemanPool;

/** Only presentation data crosses into the TUI. The worker mapping stays in Delegation. */
export interface ForemanDisplay {
	readonly phase: "live" | "waiting" | "ready" | "reveal";
	readonly title: string;
	readonly status: string;
	rows(theme: Theme, width: number): [string, string];
	useFooter(repaint: (() => void) | undefined): void;
}

interface ForemanProgress {
	displays: Set<ForemanDisplay>;
	repaint?: () => void;
}

/** The modes active on each session's current branch, shared across extensions in this process. */
export interface SessionModesRegistry {
	modes: Map<string, Set<string>>;
	/** Called with a session id whenever its set or active Foreman pool changes. */
	listeners: Set<(sessionId: string) => void>;
	foreman?: Map<string, ForemanPool>;
	/** Two TUIs may have the same saved session open under different session managers. */
	progress?: WeakMap<object, ForemanProgress>;
	/** Pi can load multiple copies of Delegation against the same session id. */
	delegationOwners?: Map<string, symbol>;
}

const shared = globalThis as { [SESSION_MODES]?: SessionModesRegistry };

/** Reuse the registry if a consumer created it first. */
export function sessionModes(): SessionModesRegistry {
	return shared[SESSION_MODES] ??= { modes: new Map(), listeners: new Set() };
}

export function foremanProgress(manager: object): ForemanProgress {
	const sessions = sessionModes().progress ??= new WeakMap<object, ForemanProgress>();
	let progress = sessions.get(manager);
	if (!progress) {
		progress = { displays: new Set() };
		sessions.set(manager, progress);
	}
	return progress;
}

/** A session that never subscribed can tear down without creating the registry. */
export function unsubscribeModeListener(listener: (sessionId: string) => void): void {
	shared[SESSION_MODES]?.listeners.delete(listener);
}

/** Keep the existing set and notify listeners only once the entire switch is visible. */
function publish(registry: SessionModesRegistry, sessionId: string, changes: Record<string, boolean>, poolChanged = false): void {
	const modes = registry.modes.get(sessionId) ?? new Set<string>();
	let changed = poolChanged;
	for (const [mode, active] of Object.entries(changes)) {
		if (modes.has(mode) === active) continue;
		if (active) modes.add(mode);
		else modes.delete(mode);
		changed = true;
	}
	if (!changed) return;
	if (modes.size) registry.modes.set(sessionId, modes);
	else registry.modes.delete(sessionId);
	for (const listener of [...registry.listeners]) {
		try {
			const result: unknown = listener(sessionId);
			// A listener can return a promise despite the void callback type.
			if (result instanceof Promise) result.catch(() => {});
		} catch {}
	}
}

/** Update one membership, then notify the listeners present at the time of the change. */
export function publishSessionMode(sessionId: string, mode: string, active: boolean): void {
	publish(sessionModes(), sessionId, { [mode]: active });
}

/** Only the latest activation can publish or withdraw this session's coordination mode. */
export function claimDelegationMode(sessionId: string) {
	const registry = sessionModes();
	const owners = registry.delegationOwners ??= new Map<string, symbol>();
	const owner = Symbol();
	owners.set(sessionId, owner);

	function update(mode: DelegationMode | undefined): boolean {
		if (owners.get(sessionId) !== owner) return false;
		if (mode === undefined) owners.delete(sessionId);
		// Relay, Board and Subagents must see the whole switch in one notification.
		const pool = typeof mode === "object" ? mode : undefined;
		const previous = registry.foreman?.get(sessionId);
		if (pool) (registry.foreman ??= new Map()).set(sessionId, pool);
		else registry.foreman?.delete(sessionId);
		publish(registry, sessionId, { swarm: mode === "swarm", foreman: pool !== undefined }, previous !== pool);
		return true;
	}

	return { publish: (mode: DelegationMode) => update(mode), release: () => update(undefined) };
}
