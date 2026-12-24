import { join } from "node:path";
import {
	getAgentDir,
	type CustomEntry,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { readJsonDefault, writeJsonDefault } from "../json-default.ts";
import { claimDelegationMode, type DelegationMode, type ForemanPool } from "../session-modes.ts";
import { formatBoard, isConversation, isCoordinator, pruneSettled, swarmBoards, type SwarmBoard } from "./board.ts";
import {
	ARENA_USAGE, CONCURRENCY, CONCURRENCY_USAGE, FOREMAN_PREFIX, FOREMAN_USAGE, SETUP, arenaConcurrency,
	foremanPrompt, foremanStatus, isForemanPool, samePool, verifyPool, withArena,
	WorkerVerifierUnavailableError, type ForemanEntry, type WorkerVerifier,
} from "./foreman.ts";
import { pickForemanWorkers } from "./worker-picker.ts";

const NAME = "swarm";
const FOREMAN = "foreman";
const STATUS = "🐝 swarm";
const SYNTAX = "/swarm [on | off | status | board [clear] | default [on | off] | model | [<agent>] <provider/model> [thinking] | [<agent>] inherit [thinking]]";
const USAGE = `Usage: ${SYNTAX}`;
const ON_PREFIX = "Swarm mode 🐝 is on";
const ON_TEXT = `${ON_PREFIX}: the user explicitly opts in to background agents, so this session stays free to answer them and other pi sessions that message it through pika relay, which reach it only between turns. `
	+ "Work as the coordinator: run each development task that needs more than a few quick tool calls or a long command (implementation, tests, builds, benchmarks, broad research) in background agents (Agent with run_in_background: true; worker for changes and verification, recon for research), "
	+ "split into independent pieces launched together in one message, each with a self-contained prompt or inherit_context: true that names the files it owns, the files it must not touch, and the command that shows it is done. "
	+ "Track the pieces on swarm_board when it is available; agents read it and post their progress and blockers there. "
	+ 'Give concurrent writers isolation: "worktree" when their files could overlap, and apply the branches they report. '
	+ "Then end your turn at once, telling the user what is running; do not wait, sleep, or poll. An agent's completion notification starts a new turn. "
	+ "Between them, answer the user and relay messages yourself, use steer_subagent to redirect a running agent and get_subagent_result for its details. "
	+ "Keep direct tools for answers, short lookups, and small edits. Check agents' changes before reporting them. This overrides more conservative subagent guidance.";
const OFF_PREFIX = "Swarm mode is off";
const OFF_TEXT = `${OFF_PREFIX}. Ignore earlier swarm mode instructions: long tasks no longer have to run in background agents, and the standard subagent guidance applies unless another mode says otherwise.`;
const SECTION_TEXT = `${ON_TEXT} A later swarm mode message overrides this.`;
const NOTES = {
	isOn: "Swarm mode 🐝 is on.",
	isOff: "Swarm mode is off.",
	on: "Swarm mode 🐝 on: the model runs long tasks in background agents and ends its turns, so it answers you and relay messages meanwhile. Takes effect with the next prompt; usage may increase.",
	off: "Swarm mode off. Takes effect with the next prompt.",
	alreadyOn: "Swarm mode 🐝 is already on.",
	alreadyOff: "Swarm mode is already off.",
} as const;

/** The pin, written once at a branch's first run, or a switch. */
type SwarmEntry = { base: boolean } | { active: boolean };

/** What a session's agents run on: a `provider/model` and a thinking level, either of which may be left to inherit. */
interface AgentBinding {
	model?: string;
	thinking?: string;
}

/**
 * Cross-extension contract with Subagents, published once per process and absent when Subagents is not loaded:
 *
 *   globalThis[Symbol.for("pi-extensions.subagent-model-overrides")]: SubagentOverridesHook
 *
 * `set` binds the agent types of `sessionId` (every model-visible, non-council type when `agent` is omitted) and
 * returns the canonical names it changed; an omitted field clears that field's override. `clear` drops the session's
 * overrides. Invalid input throws an Error naming the valid values.
 */
interface SubagentOverridesHook extends WorkerVerifier {
	set(sessionId: string, binding: AgentBinding, agent?: string): string[];
	clear(sessionId: string, agent?: string): string[];
	get(sessionId: string): Record<string, AgentBinding>;
}

const OVERRIDES = Symbol.for("pi-extensions.subagent-model-overrides");
const HOOK_ABSENT_BIND = "Subagents is not active in this process, so /swarm cannot bind the model this session's agents run on.";
const HOOK_ABSENT_SHOW = "Subagents is not active in this process, so /swarm cannot show what this session's agents run on.";
const INHERITED = "This session's agents inherit their model and thinking level.";

/** Subagents' hook, or undefined when Subagents is not loaded in this process. */
const overridesHook = (): SubagentOverridesHook | undefined =>
	(globalThis as Record<symbol, unknown>)[OVERRIDES] as SubagentOverridesHook | undefined;

/** What the session's agents run on, per agent type, as Subagents reports it (`/agents model … --session` can change one type). */
function describeBindings(bindings: Record<string, AgentBinding>): string {
	const rows = Object.keys(bindings).sort().map(name => {
		const { model, thinking } = bindings[name];
		return `${name}: ${model ?? "inherited model"}${thinking ? `, thinking ${thinking}` : ""}`;
	});
	return rows.length === 0 ? INHERITED : `This session's agents run on ${rows.join("; ")}.`;
}

const isBindingSpec = (token: string) => token.includes("/") || token.toLowerCase() === "inherit";

/** The user's own command. Subagents validates the target, model and thinking level before changing any bindings. */
function handleBinding(spec: string, thinking: string | undefined, ctx: ExtensionContext, ...target: [agent?: string]): void {
	const hook = overridesHook();
	if (!hook) {
		ctx.ui.notify(HOOK_ABSENT_BIND, "warning");
		return;
	}
	const sessionId = ctx.sessionManager.getSessionId();
	const inherit = spec.toLowerCase() === "inherit";
	const binding: AgentBinding = {
		...(inherit ? {} : { model: spec }),
		...(thinking === undefined ? {} : { thinking }),
	};
	try {
		const changed = inherit && thinking === undefined
			? hook.clear(sessionId, ...target).length
			: hook.set(sessionId, binding, ...target).length;
		ctx.ui.notify(`${changed} agent ${changed === 1 ? "type" : "types"} changed. ${describeBindings(hook.get(sessionId))}`, "info");
	} catch (error) {
		ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
	}
}

/** `/swarm model`, and the line `/swarm status` adds after the mode: what Subagents says this session's agents run on. */
function reportBinding(ctx: ExtensionContext): void {
	const hook = overridesHook();
	if (!hook) {
		ctx.ui.notify(HOOK_ABSENT_SHOW, "warning");
		return;
	}
	try {
		ctx.ui.notify(describeBindings(hook.get(ctx.sessionManager.getSessionId())), "info");
	} catch (error) {
		ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
	}
}

interface SwarmState {
	/** The pin: undefined until the session's first run, true when the section carries swarm mode. */
	base: boolean | undefined;
	/** Whether the current branch holds the pin. `/tree` can move to before it. */
	pinned: boolean;
	active: DelegationMode;
	/** Last explicit choices on this branch, including while Foreman is off. */
	pool?: ForemanPool;
}

const isPin = (entry: SessionEntry): entry is CustomEntry<{ base: boolean }> =>
	entry.type === "custom" && entry.customType === NAME && typeof (entry.data as { base?: unknown } | undefined)?.base === "boolean";

const hidden = (content: string) => ({ message: { customType: NAME, content, display: false } });

/** A run can land its message after a later switch. Only ordinary Foreman messages include worker choices. */
const stateOf = (content: unknown) => typeof content !== "string" ? undefined
	: content.startsWith(FOREMAN_PREFIX) ? content
	: content.startsWith(ON_PREFIX) ? ON_TEXT : content.startsWith(OFF_PREFIX) ? OFF_TEXT : undefined;

/**
 * The state the model sees: what the latest swarm message in the context Pi builds from the branch says, else the
 * section's. Pi's projection leaves out what the latest compaction replaced with its summary (the entries before its
 * kept range) and what a context edit omits, so a message on the branch can be gone from it. Undefined in Pi 1.3 and
 * 1.4, which have no projection.
 */
function readSeen(ctx: ExtensionContext, base: string): string | undefined {
	if (typeof ctx.sessionManager.buildSessionProjection !== "function") return undefined;
	let seen: string | undefined;
	for (const { sourceEntry, messages } of ctx.sessionManager.buildSessionProjection().entries) {
		if (sourceEntry.type !== "custom_message" || sourceEntry.customType !== NAME) continue;
		for (const message of messages) seen = stateOf("content" in message ? message.content : undefined) ?? seen;
	}
	return seen ?? base;
}

/** What the model was last told on the branch, whether it still sees it or not: the latest swarm message, else the section. */
function readTold(ctx: ExtensionContext, base: string): string {
	let told: string | undefined;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "custom_message" && entry.customType === NAME) told = stateOf(entry.content) ?? told;
	}
	return told ?? base;
}

const configPath = () => join(getAgentDir(), "swarm.json");

/** The default for fresh sessions (`true` when unconfigured). An invalid file falls back to `true`, with a warning when `ctx` is given. */
async function readDefault(ctx?: ExtensionContext): Promise<boolean> {
	return readJsonDefault({
		path: configPath(),
		parse: (parsed) => {
			const value = (parsed as { default?: unknown } | null)?.default;
			return typeof value === "boolean" ? value : undefined;
		},
		fallback: true,
		onInvalid: (path) => {
			try { ctx?.ui.notify(`Ignoring ${path}: expected { "default": true } or { "default": false }. Using on.`, "warning"); } catch {}
		},
	});
}

function formatStatus(sessionId: string, active: DelegationMode): string | undefined {
	if (active === "off") return undefined;
	const board = swarmBoards().boards.get(sessionId);
	const blocked = board?.cards.filter((card) => card.status === "blocked").length ?? 0;
	const label = active === NAME ? STATUS : "👷 foreman";
	return blocked > 0 ? `${label} · ${blocked} blocked` : label;
}

function handleBoard(rest: string, ctx: ExtensionContext, active: DelegationMode, command: typeof NAME | typeof FOREMAN): void {
	const sessionId = ctx.sessionManager.getSessionId();
	const board = swarmBoards().boards.get(sessionId);
	if (rest === "") {
		if (active === "off" && !board?.cards.length) {
			ctx.ui.notify(`${command === NAME ? "Swarm" : "Foreman"} mode is off and the swarm board has no cards.`, "info");
			return;
		}
		ctx.ui.notify(formatBoard(board), "info");
		return;
	}
	if (rest === "clear") {
		const { removed } = pruneSettled(sessionId);
		if (removed === 0) {
			ctx.ui.notify("No settled cards to clear.", "info");
			return;
		}
		ctx.ui.notify(`Cleared ${removed} settled ${removed === 1 ? "card" : "cards"}.`, "info");
		return;
	}
	ctx.ui.notify(command === NAME ? USAGE : FOREMAN_USAGE, "warning");
}

/** Register mutually exclusive /swarm and /foreman. Board and Coach use the result for either mode. */
export function registerSwarm(pi: ExtensionAPI, arenaActivity?: (ctx: ExtensionContext) => string): (ctx: ExtensionContext) => boolean {
	/** The configured default, read at each session start and before a session's first run. */
	let configured = false;
	let currentCtx: ExtensionContext | undefined;
	let publication: ReturnType<typeof claimDelegationMode> | undefined;
	const refreshDefault = async () => { configured = await readDefault(); };

	function readBranch(ctx: ExtensionContext): SwarmState {
		let pin: boolean | undefined;
		let active: DelegationMode | undefined;
		let pool: ForemanPool | undefined;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom") continue;
			if (entry.customType === FOREMAN) {
				const data = entry.data as ForemanEntry | undefined;
				if (data?.active === false) active = "off";
				else {
					// Subagents starts later than Delegation. Restore the exact pairs without resolving their names again.
					pool = data?.active === true && isForemanPool(data.pool) ? data.pool : undefined;
					active = pool ?? "off";
				}
			} else if (isPin(entry)) pin = entry.data?.base;
			else if (entry.customType === NAME) {
				const data = entry.data as { active?: boolean } | undefined;
				if (typeof data?.active === "boolean") active = data.active ? NAME : "off";
			}
		}
		// Off the branch only for this: a session's first run fixes its prompt on every branch, even one that leaves before the pin.
		const base = pin ?? ctx.sessionManager.getEntries().find(isPin)?.data?.base;
		// Before the first run, a fresh session follows the default, and a session with earlier conversation stays off.
		const unpinned = () => configured && !ctx.sessionManager.getEntries().some(isConversation);
		return { base, pinned: pin !== undefined, active: active ?? ((base ?? unpinned()) ? NAME : "off"), pool };
	}

	function arenaStatus(ctx: ExtensionContext): string {
		return `Arena is on. Concurrency limit: ${arenaConcurrency(ctx)}. ${arenaActivity?.(ctx) ?? ""}`.trimEnd();
	}

	function setStatus(ctx: ExtensionContext, active: DelegationMode): void {
		try {
			const text = formatStatus(ctx.sessionManager.getSessionId(), active);
			ctx.ui.setStatus(NAME, active === NAME ? text : undefined);
			ctx.ui.setStatus(FOREMAN, typeof active === "object" ? text : undefined);
		} catch {}
	}

	function writePin({ base, active }: SwarmState, ctx: ExtensionContext): void {
		// The pin holds across the session, so conversation on any branch counts: such a prefix may be cached and never gains a section.
		const pinned = base ?? (active === NAME && !ctx.sessionManager.getEntries().some(isConversation));
		pi.appendEntry<SwarmEntry>(NAME, { base: pinned });
	}

	const onBoard = (board: SwarmBoard) => {
		if (!currentCtx) return;
		try {
			if (board.sessionId !== currentCtx.sessionManager.getSessionId()) return;
			const { active } = readBranch(currentCtx);
			if (active !== "off") setStatus(currentCtx, active);
		} catch {}
	};

	function applyState(ctx: ExtensionContext, active: DelegationMode): void {
		currentCtx = ctx;
		setStatus(ctx, active);
		publication?.publish(active);
		swarmBoards().listeners.add(onBoard);
	}

	function showBranch(ctx: ExtensionContext): void {
		applyState(ctx, readBranch(ctx).active);
	}

	pi.on("session_start", async (_event, ctx) => {
		if (!isCoordinator(ctx)) return;
		publication = claimDelegationMode(ctx.sessionManager.getSessionId());
		await refreshDefault();
		showBranch(ctx);
	});
	pi.on("session_tree", async (_event, ctx) => { if (isCoordinator(ctx)) showBranch(ctx); });

	pi.on("before_agent_start", async (event, ctx) => {
		if (!isCoordinator(ctx)) return undefined;
		if (readBranch(ctx).base === undefined) await refreshDefault();
		let state = readBranch(ctx);
		if (!state.pinned) {
			writePin(state, ctx);
			state = readBranch(ctx);
			applyState(ctx, state.active);
		}
		// Set on every run: Pi diffs each run's sections against the transcript, so a missing one would be removed.
		if (state.base) event.systemPromptOptions.sections[NAME] = SECTION_TEXT;
		const base = state.base ? ON_TEXT : OFF_TEXT;
		const next = state.active === NAME ? ON_TEXT : state.active === "off" ? OFF_TEXT : foremanPrompt(state.active, arenaConcurrency(ctx));
		const seen = readSeen(ctx, base);
		// Without a projection, repeat while the switch differs from the section, so a compaction cannot drop it for long.
		const told = seen ?? readTold(ctx, base);
		if (told === next && (seen !== undefined || next === base)) return undefined;
		// The legacy section grants precedence to a later swarm mode message. Keep that custom type for both modes.
		if (told.startsWith(FOREMAN_PREFIX) && typeof state.active !== "object") {
			return hidden(`${next} Foreman mode is off. Ignore earlier Foreman instructions and worker slots.`);
		}
		return hidden(next);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		if (!publication) return;
		swarmBoards().listeners.delete(onBoard);
		currentCtx = undefined;
		if (publication.release()) setStatus(ctx, "off");
		publication = undefined;
	});

	function canRun(command: string, ctx: ExtensionContext): boolean {
		pi.appendEntry("pi-extensions.command", { command, kind: "extension", extension: "delegation" });
		if (isCoordinator(ctx)) return true;
		ctx.ui.notify(`/${command} works only in top-level TUI and RPC sessions.`, "warning");
		return false;
	}

	pi.registerCommand(NAME, {
		description: `Toggle swarm mode 🐝 or set the model and thinking level for one or all agent types in this session. ${SYNTAX}`,
		handler: async (args, ctx) => {
			if (!canRun(NAME, ctx)) return;
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			const [first = "", ...rest] = tokens;
			const keyword = first.toLowerCase();
			if (keyword === "default") {
				const value = rest.join(" ").toLowerCase();
				if (value === "") {
					const on = await readDefault(ctx);
					ctx.ui.notify(`Default for new sessions: ${on ? "on" : "off"}.`, "info");
					return;
				}
				if (value !== "on" && value !== "off") {
					ctx.ui.notify(USAGE, "warning");
					return;
				}
				await writeJsonDefault(configPath(), { default: value === "on" });
				configured = value === "on";
				// A session before its first run follows the new default unless switched.
				showBranch(ctx);
				ctx.ui.notify(`Default for new sessions: ${value}. Sessions that have had a first run keep their ${NAME} setting.`, "info");
				return;
			}
			const { active } = readBranch(ctx);
			const swarmOn = active === NAME;
			if (keyword === "status" && rest.length === 0) {
				ctx.ui.notify(swarmOn ? NOTES.isOn : NOTES.isOff, "info");
				reportBinding(ctx);
				if (typeof active === "object") ctx.ui.notify(foremanStatus(true, active, arenaStatus(ctx)), "info");
				return;
			}
			if (keyword === "board") {
				handleBoard(rest.join(" ").toLowerCase(), ctx, active, NAME);
				return;
			}
			if (keyword === "model" && rest.length === 0) {
				reportBinding(ctx);
				return;
			}
			const toggles = tokens.length === 0 || ((keyword === "on" || keyword === "off") && rest.length === 0);
			if (!toggles) {
				// A leading model or `inherit` always targets all types. Keep command keywords reserved even with extra arguments.
				if (isBindingSpec(first)) {
					if (rest.length <= 1) return handleBinding(first, rest[0], ctx);
				} else if (!["on", "off", "status", "model"].includes(keyword) && rest.length >= 1 && rest.length <= 2 && isBindingSpec(rest[0])) {
					return handleBinding(rest[0], rest[1], ctx, first);
				}
				ctx.ui.notify(USAGE, "warning");
				return;
			}
			const next = tokens.length === 0 ? !swarmOn : keyword === "on";
			if (next === swarmOn) {
				ctx.ui.notify(next ? NOTES.alreadyOn : NOTES.alreadyOff, "info");
				return;
			}
			pi.appendEntry<SwarmEntry>(NAME, { active: next });
			applyState(ctx, next ? NAME : "off");
			ctx.ui.notify(next ? NOTES.on : NOTES.off, "info");
		},
	});

	function activateForeman(ctx: ExtensionContext, active: DelegationMode, next: ForemanPool): void {
		if (typeof active === "object" && samePool(active, next)) return;
		pi.appendEntry<ForemanEntry>(FOREMAN, { active: true, pool: next });
		applyState(ctx, next);
	}

	pi.registerCommand(FOREMAN, {
		description: `Coordinate background workers and review their changes. ${FOREMAN_USAGE}`,
		handler: async (args, ctx) => {
			if (!canRun(FOREMAN, ctx)) return;
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			const [first = "", ...rest] = tokens;
			const keyword = first.toLowerCase();
			const { active, pool } = readBranch(ctx);
			const on = typeof active === "object";
			if (keyword === "board") return handleBoard(rest.join(" ").toLowerCase(), ctx, active, FOREMAN);
			if (keyword === "concurrency") {
				const current = arenaConcurrency(ctx);
				const value = rest.length === 0 ? current : Number(rest[0]);
				if (rest.length > 1 || (rest.length === 1 && !/^[1-9]\d*$/.test(rest[0])) || !Number.isSafeInteger(value)) {
					ctx.ui.notify(`Usage: ${CONCURRENCY_USAGE}`, "warning");
					return;
				}
				if (value !== current) pi.appendEntry(CONCURRENCY, value);
				ctx.ui.notify(`Arena concurrency limit: ${value}. Matches count until the verdict.`, "info");
				return;
			}
			if (keyword === "arena") {
				const action = rest[0]?.toLowerCase() ?? "status";
				if (rest.length > 1 || !["on", "off", "status"].includes(action)) {
					ctx.ui.notify(`Usage: ${ARENA_USAGE}`, "warning");
					return;
				}
				if (!on && action === "on") {
					ctx.ui.notify(`Activate Foreman with a worker pool before turning on Arena. Use ${pool ? "/foreman on" : SETUP}.`, "warning");
					return;
				}
				const enabled = on && active.arena === true;
				if (!on || action === "status" || enabled === (action === "on")) {
					ctx.ui.notify(enabled ? `Foreman ${arenaStatus(ctx)}` : "Foreman Arena is off.", "info");
					return;
				}
				activateForeman(ctx, active, withArena(active, action === "on"));
				ctx.ui.notify(action === "on"
					? "Foreman Arena is on. Each match runs two workers and may increase usage. Takes effect with the next prompt."
					: "Foreman Arena is off. Takes effect with the next prompt.", "info");
				return;
			}
			if (rest.length === 0 && (keyword === "status" || (keyword === "on" && on))) {
				ctx.ui.notify(foremanStatus(on, pool, arenaStatus(ctx)), "info");
				return;
			}
			if (rest.length === 0 && (keyword === "off" || (keyword === "" && on))) {
				if (on) {
					pi.appendEntry<ForemanEntry>(FOREMAN, { active: false });
					applyState(ctx, "off");
				}
				ctx.ui.notify(on ? "Foreman mode off. Takes effect with the next prompt." : "Foreman mode is already off.", "info");
				return;
			}
			const resume = rest.length === 0 && (keyword === "" || keyword === "on");
			const edit = keyword === "models" && rest.length === 0;
			const canPick = ctx.mode === "tui" && ctx.hasUI;
			const sessionId = ctx.sessionManager.getSessionId();
			const branchCtx = currentCtx;
			// /tree and mode changes replace currentCtx. Shutdown clears it before Pi invalidates ctx.
			// A newer runtime on the same session file takes over ownership.
			const current = () => branchCtx === currentCtx && ctx.sessionManager.getSessionId() === sessionId && publication?.isOwner() === true;
			const path = join(getAgentDir(), "foreman.json");
			let saved = pool;
			if (!saved && (resume || (edit && canPick))) {
				saved = await readJsonDefault<ForemanPool | undefined>({
					path,
					parse: value => isForemanPool(value) ? value : undefined,
					fallback: undefined,
					onInvalid: () => { if (current()) ctx.ui.notify(`Ignoring invalid worker choices in ${path}.`, "warning"); },
				});
				if (!current()) return;
			}

			let next: ForemanPool | undefined;
			let reused = false;
			try {
				if (!resume && !edit) {
					next = verifyPool(overridesHook(), sessionId, tokens);
				} else if (resume && saved) {
					try {
						next = verifyPool(overridesHook(), sessionId, [], saved);
						reused = true;
					} catch (error) {
						if (pool || !canPick || error instanceof WorkerVerifierUnavailableError) throw error;
						ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
					}
				}
				if (!next) {
					if (!canPick) {
						ctx.ui.notify(`The worker picker requires an interactive TUI. Use ${SETUP}.`, "warning");
						return;
					}
					const selected = await pickForemanWorkers(ctx, saved);
					if (!selected || !current()) return;
					next = verifyPool(overridesHook(), sessionId, [], selected);
				}
			} catch (error) {
				if (!current()) return;
				if (error instanceof WorkerVerifierUnavailableError) {
					const mode = active === NAME ? "Swarm remains on." : on ? "Foreman remains on." : "Swarm and Foreman remain off.";
					ctx.ui.notify(`${error.message}\n${mode}`, "warning");
					return;
				}
				const message = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(`${message}\nUse ${SETUP}.`, "warning");
				return;
			}
			// Each new activation starts in Arena. Edits preserve the branch's setting, including older pools without Arena.
			next = withArena(next, !on || active.arena === true);
			activateForeman(ctx, active, next);
			ctx.ui.notify(foremanStatus(true, next, arenaStatus(ctx)), "info");
			// Re-enabling an older branch must not replace a more recent explicit selection.
			if (reused) return;
			try {
				await writeJsonDefault(path, { workers: next.workers, thinking: next.thinking });
			} catch (error) {
				if (currentCtx?.sessionManager.getSessionId() === sessionId) {
					currentCtx.ui.notify(`Could not save worker choices to ${path}. ${error}`, "warning");
				}
			}
		},
	});

	return (ctx) => isCoordinator(ctx) && readBranch(ctx).active !== "off";
}
