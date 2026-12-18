// Shared wire types only. Workspace and Processes meet on the loader's event bus.
export const SANDBOX_EVENT = "pi-extensions.sandbox.v1";
export const SANDBOX_ENTRY = "pi-extensions.sandbox";

export interface SandboxPolicy {
	writableDirectories: string[];
	writableFiles: string[];
	/** Read-only even inside a writable tree. A more specific grant may reopen a subtree. */
	readOnly: string[];
	/** Preserve these directory entries without denying writes beneath them. */
	fixed: string[];
}

export interface SandboxOperation {
	kind: "bash" | "start" | "restart";
	command: string;
	cwd: string;
}

export interface ShellLaunch {
	file: string;
	args: string[];
	env: NodeJS.ProcessEnv;
}

/** The caller owns the group, including descendants that outlive the shell. */
export interface GroupHold {
	started(pid: number): Promise<void>;
	finish(outcome: "not-started" | "gone" | "unknown"): Promise<void>;
}

export interface SandboxPermit {
	policy: SandboxPolicy;
	/** Revalidate under the registry lock and run spawn synchronously inside it. */
	commit<T>(spawn: (hold?: GroupHold) => T): Promise<T>;
}

export interface SandboxAuthority {
	/** Stable across a genuine resume. Separate from the transient runtime binding. */
	owner: string;
	required(): boolean;
	authorize(operation: SandboxOperation): Promise<SandboxPermit>;
}

export interface SandboxExecutor {
	/** Throws when protection is unavailable, including an incompatible live manager. */
	probe(): Promise<void>;
	running(): string[];
}

export type SandboxRequest =
	| { target: "workspace"; session: object; reply(authority: SandboxAuthority): void }
	| { target: "processes"; session: object; reply(executor: SandboxExecutor): void };

/** A per-invocation adapter. The manager never keeps these callbacks for a restart. */
export interface LaunchGate {
	owner: string;
	prepare(operation: SandboxOperation, shell: ShellLaunch): Promise<PreparedLaunch>;
}

export interface PreparedLaunch {
	/** Covers the effective policy and mode for reuse checks. */
	key: string;
	launch: ShellLaunch;
	commit<T>(spawn: (hold?: GroupHold) => T): Promise<T>;
}
