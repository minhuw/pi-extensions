import type { BeforeAgentStartEvent, BeforeAgentStartEventResult, CustomEntry, ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { hasSessionLink } from "../protocol-constants.ts";
import { timedRepository } from "../project-resolver.ts";
import type { Relay } from "../relay/index.ts";
import { resolveRepository } from "../repository.ts";
import { NoAnswer, request, timing } from "./client.ts";
import dreamExtension from "./dream/index.ts";
import { type MemoryPin, PIN_ENTRY } from "./entries.ts";
import { type MemoryView, sectionText } from "./format.ts";
import { ROOM_MEMORY_TYPE, roomMemoryUpdate, type RoomMemoryView } from "./rooms.ts";
import { cwdOf, memoryForgetTool, memoryReadTool, memorySaveTool, where } from "./tools.ts";

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

const isPin = (entry: SessionEntry): entry is CustomEntry<MemoryPin> => entry.type === "custom" && entry.customType === PIN_ENTRY;
/**
 * Whether an entry shows that a provider request may have sent the session's prompt already: the messages of a run,
 * a compaction, or a branch summary. `!` commands and custom messages appended while idle precede any request.
 */
const isRequested = (entry: SessionEntry) => entry.type === "message"
	? entry.message.role === "user" || entry.message.role === "assistant" || entry.message.role === "toolResult"
	: entry.type === "compaction" || entry.type === "branch_summary";

/** Persisted children carry a session link when child-session hooks are registered; they never show a section or room memory. */
const isChild = (ctx: ExtensionContext) => hasSessionLink(ctx.sessionManager.getEntries());
/** Only top-level TUI and RPC sessions create a pin or learn room memory. Live children bind extensions with no mode, which Pi runs as print. */
const isInteractive = (ctx: ExtensionContext) => ctx.mode === "tui" || ctx.mode === "rpc";

/** The pin of the current branch, else of the session: its first run fixes the prompt on every branch. */
function readPin(ctx: ExtensionContext): MemoryPin | undefined {
	return (ctx.sessionManager.getBranch().find(isPin) ?? ctx.sessionManager.getEntries().find(isPin))?.data;
}

/**
 * memory: durable notes per user, per project, and per chatroom on the user's pika server. The index of the first two
 * is pinned in the system prompt and dreams consolidate them; a room's reaches its members in hidden messages.
 */
export default function memoryExtension(pi: ExtensionAPI, relay: Relay): void {
	pi.registerTool(memoryReadTool());
	pi.registerTool(memorySaveTool());
	pi.registerTool(memoryForgetTool());
	/** The last request for room memory got no answer. */
	let unanswered = false;

	/** Fetches the index for a fresh session's pin, within `timing.indexTimeoutMs` in all; every failure pins no index. */
	async function fetchPin(cwd: string): Promise<MemoryPin> {
		const fetchedAt = new Date().toISOString();
		const deadline = Date.now() + timing.indexTimeoutMs;
		try {
			const repository = where(await timedRepository(cwd, timing.indexTimeoutMs, { deadline, resolver: resolveRepository, full: true }));
			const view = await request<MemoryView>(cwd, "GET", `memory?${new URLSearchParams({ view: "index", ...repository })}`, { timeoutMs: Math.max(1, deadline - Date.now()) });
			const archivalCount = typeof view.archivalCount === "number" && view.archivalCount > 0 ? view.archivalCount : undefined;
			return {
				index: typeof view.index === "string" ? view.index : null,
				...(archivalCount !== undefined ? { archivalCount } : {}),
				fetchedAt,
				...repository,
			};
		} catch (error) {
			return { index: null, fetchedAt, error: errorText(error) };
		}
	}

	/** Adds the session's pinned `memory` section to the run's prompt, pinning the index first at a fresh session's first run. */
	async function addSection(event: BeforeAgentStartEvent, ctx: ExtensionContext): Promise<void> {
		try {
			if (isChild(ctx)) return;
			// An existing pin applies in every mode, so a print or JSON resume keeps the section and its cache.
			let pin = readPin(ctx);
			if (!pin) {
				if (!isInteractive(ctx)) return;
				// A session with history may have its prompt cached already, so it never gains a section.
				if (ctx.sessionManager.getEntries().some(isRequested)) return;
				pin = await fetchPin(cwdOf(ctx));
				pi.appendEntry<MemoryPin>(PIN_ENTRY, pin);
			}
			// Set on every run: Pi diffs each run's sections against the transcript, so a missing one would be removed.
			if (pin.index !== null && (pin.index || (pin.archivalCount ?? 0) > 0)) {
				event.systemPromptOptions.sections.memory = sectionText(pin.index || "(no pinned notes)", pin.archivalCount ?? 0);
			}
		} catch { /* memory never fails a turn */ }
	}

	/**
	 * What the model does not know yet of its rooms' memory, as a hidden message, fetched within `timing.indexTimeoutMs`
	 * in all. A failure, a 404 from an older server included, tells nothing, and the next run asks again. But while relay
	 * cannot say whether the session is in a room, a server that does not answer is asked no more: it would hold up every
	 * run of a session that is likely in none, and relay lists the rooms once it reaches the server.
	 */
	async function roomMessage(ctx: ExtensionContext): Promise<BeforeAgentStartEventResult["message"]> {
		try {
			if (isChild(ctx) || !isInteractive(ctx)) return undefined;
			const inRoom = relay.inRoom();
			if (inRoom === false || (inRoom === undefined && unanswered)) return undefined;
			const sessionId = ctx.sessionManager.getSessionId();
			const view = await request<RoomMemoryView>(cwdOf(ctx), "GET", `memory/rooms?${new URLSearchParams({ sessionId })}`, { timeoutMs: timing.indexTimeoutMs });
			unanswered = false;
			const update = roomMemoryUpdate(view.rooms, ctx.sessionManager.getBranch());
			return update ? { customType: ROOM_MEMORY_TYPE, content: update.content, display: false, details: update.details } : undefined;
		} catch (error) {
			unanswered = error instanceof NoAnswer;
			return undefined; // memory never fails a turn
		}
	}

	pi.on("before_agent_start", async (event, ctx) => {
		// Together, so a first run waits for the slower of the two fetches, not for both in turn.
		const [message] = await Promise.all([roomMessage(ctx), addSection(event, ctx)]);
		return message ? { message } : undefined;
	});

	dreamExtension(pi);
}
