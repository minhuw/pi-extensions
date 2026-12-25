/**
 * The relay v1 wire contract as the extension speaks it (`services/pika/docs/RELAY.md`), plus the
 * texts sessions receive. Nothing here touches pi or the network.
 */

export const RELAY_VERSION = "0.1.0";

export const MESSAGE_TYPE = "relay-message";
export const NOTICE_TYPE = "relay-notice";
export const RECEIVED_TYPE = "relay-received";

/**
 * Timings, mutable so tests can shorten them. `deadAfterMs` is the liveness limit of both sides;
 * a connection that stayed online for `stableMs` starts its next backoff from the beginning.
 */
export const timing = {
	healthTimeoutMs: 5_000,
	httpTimeoutMs: 5_000,
	sentTimeoutMs: 10_000,
	deadAfterMs: 45_000,
	backoffBaseMs: 1_000,
	backoffMaxMs: 30_000,
	/** Each delay is scaled by a random factor in [1 - jitter, 1 + jitter], and never exceeds the maximum. */
	jitter: 0.2,
	stableMs: 30_000,
	/**
	 * How long a session waits for `resources_discover`, which pi emits after the last `session_start`
	 * handler, before it decides anyway; only a host that skips that event needs it.
	 */
	decideFallbackMs: 5_000,
	/**
	 * How long a session that closed its connection for a replacement waits for `session_shutdown`
	 * before it takes the replacement for failed or cancelled and reconnects.
	 */
	leaveTimeoutMs: 10_000,
	/** How long a connect waits for pika to name the session's repository before it registers the folder name. */
	projectTimeoutMs: 3_000,
	/** How often a session that held back a message checks whether a compaction or tree summary ended. */
	settlePollMs: 100,
	/**
	 * How long after a session last sent to a session or room, or its model last read a message from
	 * one, it still steers that peer's messages into a busy turn instead of queueing them after it.
	 */
	conversationMs: 30 * 60_000,
	/** How long a side request may take before it counts as failed and the sender gets a busy notice. */
	sideTimeoutMs: 120_000,
	/** How long a representative whose swarm mode went off waits for it to come back before it stops representing. */
	modesGraceMs: 500,
};

/** Close codes after which a session stops reconnecting until its credentials change or `/relay on`. */
export const TERMINAL_CLOSES: ReadonlyMap<number, string> = new Map([
	[4401, "the server revoked this device's token"],
	[4403, "this session id belongs to another device"],
	[4409, "this session is already online from another device"],
	// The process's own reconnect never sees this: it abandons the old socket before opening a new one.
	[4410, "another pi process took over this session"],
	[4503, "relay was turned off on the server"],
]);

export const CLOSE_REASONS: ReadonlyMap<number, string> = new Map([
	[4400, "the server rejected a frame"],
	[4408, "the server did not receive hello in time"],
	[4429, "the server has too many relay connections or online sessions"],
]);

export type SessionState = "idle" | "busy";

/**
 * `handle`, here and below: the session's name in chatrooms ("Milo"), which the server gives it when it first joins one
 * and never changes. Absent for a session that was never in a room, and from servers before handles.
 */
export type Sender =
	| { kind: "session"; sessionId: string; handle?: string; device: string; deviceName?: string; name?: string; title?: string; project?: string }
	| { kind: "web" };

export interface Target { sessionId: string; handle?: string; device?: string; deviceName?: string; name?: string; title?: string; project?: string }

export interface HelloSession {
	id: string;
	name?: string;
	title?: string;
	cwd: string;
	project: string;
	host: string;
	model?: string;
	state: SessionState;
	piVersion?: string;
	relayVersion: string;
}

export interface Welcome {
	type: "welcome";
	device: string;
	/** Servers older than 0.4 send no name. */
	deviceName?: string;
	serverVersion: string;
	limits: { ttlSeconds: number; heartbeatSeconds: number; maxTextBytes: number };
}

export interface MessageFrame {
	type: "message";
	id: string;
	/** The receiving session's own handle. */
	toHandle?: string;
	room?: string;
	mentions?: string[];
	from: Sender;
	text: string;
	urgent: boolean;
	replyTo?: string;
	hops: number;
	sentAt: string | number;
}

export interface StatusFrame { type: "status"; id: string; status: "delivered" | "expired"; to: Target; at: string | number }

/**
 * `unmatched`: for a room post, the mention tokens that named no one member; servers before it send none. `ambiguous`:
 * those of them that several members match.
 */
export type SentFrame =
	| {
		type: "sent"; clientId: string; id: string; status: "delivered" | "queued"; to: Target; room?: string; notified?: Target[]; unmatched?: string[];
		ambiguous?: { token: string; members: Target[] }[];
	}
	| { type: "sent"; clientId: string; status: "rejected"; reason: string };

export interface RoomMember {
	sessionId: string;
	handle?: string;
	device?: string;
	deviceName?: string;
	name?: string;
	title?: string;
	project?: string;
	model?: string;
	state: "idle" | "busy" | "offline";
	online: boolean;
	joinedAt: string | number;
}

export interface RoomMessage {
	id: string;
	seq: number;
	room: string;
	from: Sender;
	text: string;
	mentions: string[];
	notified: Target[];
	urgent: boolean;
	replyTo?: string;
	hops: number;
	at: string | number;
}

export interface RelayRoom {
	name: string;
	topic?: string;
	createdAt: string | number;
	updatedAt: string | number;
	messageCount: number;
	members: RoomMember[];
	lastMessage?: RoomMessage;
	/** The session id of the member that represents the user in the room; absent when none does. */
	representative?: string;
}

/** Pushed to every online member when a room's representative changes; servers before representatives send none. */
export interface RoomFrame { type: "room"; room: string; representative?: string; at: string | number }

export interface RelayRoomDetail {
	room: RelayRoom;
	messages: RoomMessage[];
}

export interface OnlineSession {
	id: string;
	handle?: string;
	/** The device id; `deviceName` is its display name, which servers older than 0.4 do not send. */
	device: string;
	deviceName?: string;
	host: string;
	name?: string;
	title?: string;
	cwd: string;
	project: string;
	model?: string;
	state: SessionState;
	piVersion?: string;
	connectedAt: string | number;
	stateSince: string | number;
	lastSeenAt: string | number;
	recorded: boolean;
}

/** `{base}{path}` with `http` mapped to `ws` and `https` to `wss`; the base path is kept. */
export function wsUrl(base: string, path: string): string {
	const url = new URL(`${base.replace(/\/+$/, "")}${path}`);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	return url.toString();
}

export const cut = (text: string | undefined, max: number): string | undefined => text === undefined ? undefined : [...text].slice(0, max).join("");

// ESC and 8-bit C1 sequences: strings (OSC, DCS, SOS, PM, APC) up to BEL or ST, CSI, then any other escape.
// A string's body stops at the first ESC or C1 character, so each one is scanned once and the whole
// replacement stays linear; an unterminated string loses only its introducer, and CONTROLS the rest.
const SEQUENCES = /(?:\x1b[\]PX^_]|[\x90\x98\x9d\x9e\x9f])[^\x07\x1b\x80-\x9f]*(?:\x07|\x1b\\|\x9c)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]?/g;
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
// Zero-width characters and bidirectional controls, which can hide or reorder text on one line.
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Text from another device without terminal sequences or control characters other than newline and tab. */
export const sanitize = (text: unknown): string => typeof text === "string" ? text.replace(SEQUENCES, "").replace(CONTROLS, "") : "";

/**
 * A field from another device on one line, without double quotes, zero-width characters, or bidi
 * controls, so it cannot forge a header or disguise what it says.
 */
export const headerField = (text: unknown): string => sanitize(text).replace(INVISIBLE, "").replace(/"/g, "").replace(/\s+/g, " ").trim();

/** A time the server sent, as milliseconds since the epoch; NaN when it cannot be read. */
const millis = (at: string | number | undefined): number => typeof at === "number" ? at : typeof at === "string" ? Date.parse(at) : Number.NaN;

/** How a device is shown: its name, else its id. */
export const deviceLabel = (device: { device?: unknown; deviceName?: unknown } | undefined): string => headerField(device?.deviceName) || headerField(device?.device);

interface NamedSession { sessionId: string; handle?: string; name?: string; title?: string }

/** A session as the model reads it: `Milo (pi session <id>, "<title>")`, or `pi session <id> ("<title>")` without a handle. */
export function sessionLabel(session: NamedSession, title = headerField(session.name) || headerField(session.title)): string {
	const id = headerField(session.sessionId);
	const handle = headerField(session.handle);
	if (handle) return `${handle} (pi session ${id}${title ? `, "${title}"` : ""})`;
	return `pi session ${id}${title ? ` ("${title}")` : ""}`;
}

/** Where a message of a session comes from: the session, its device, and its project. */
export function originLabel(from: Extract<Sender, { kind: "session" }>): string {
	const project = headerField(from.project);
	return `${sessionLabel(from)} on ${deviceLabel(from)}${project ? `, project ${project}` : ""}`;
}

/** How a target is named in tool results and notices. */
export function targetLabel(target: Target | undefined, fallbackId?: string): string {
	const id = headerField(target?.sessionId ?? fallbackId) || "an unknown session";
	if (id.startsWith("#")) return `room ${id}`;
	const device = deviceLabel(target);
	return `${sessionLabel({ ...target, sessionId: id })}${device ? ` on ${device}` : ""}`;
}

/** "5 minutes" for the default TTL. */
function ttlText(seconds: number): string {
	if (seconds % 60 === 0) return `${seconds / 60} minute${seconds === 60 ? "" : "s"}`;
	return `${seconds} second${seconds === 1 ? "" : "s"}`;
}

/** Closes every message from another session: two sessions that write at once can each miss the other's message. */
const CROSSED = "Messages can cross on the way: if this one adds nothing to what you already sent, do not reply just to say so.";

/**
 * Closes what starts a turn, or follows one, without the user: the model would take its last answer for read and
 * end the new turn with a summary of it, leaving what the user never saw above the relay exchange.
 */
export const UNANSWERED = "Your user has not written since your last answer to them, so do not take that answer as read. If it still holds something they need (a question, a decision, a result), repeat that in full, not as a summary, in the answer that ends this turn, then say what changed since.";

/** What the receiving session's model reads for a message; `unanswered` when it follows an answer the user has not replied to. */
export function messageContent(message: MessageFrame, unanswered = false): string {
	const urgent = message.urgent ? ", marked urgent" : "";
	const id = headerField(message.id);
	const room = headerField(message.room);
	const text = sanitize(message.text);
	const me = headerField(message.toHandle);
	if (message.from.kind === "web") {
		if (room) {
			return `[relay] Message ${id} in room #${room} from your user in the pika web UI${urgent}:\n\n${text}\n\n${me ? `You (${me}) were @mentioned in room #${room}. ` : ""}To read the full room history, call relay_room with action "history" and room "${room}". To reply in the room, call relay_send with room "${room}".`;
		}
		return `[relay] Message ${id} from your user in the pika web UI${urgent}:\n\n${text}`;
	}
	const from = message.from;
	const address = headerField(from.handle) || headerField(from.sessionId);
	const replyTo = headerField(message.replyTo);
	const header = `[relay] Message ${id}${room ? ` in room #${room}` : ""} from ${originLabel(from)}${replyTo ? `, replying to ${replyTo}` : ""}${urgent}:`;
	const closing = `${CROSSED}${unanswered ? `\n\n${UNANSWERED}` : ""}`;
	if (room) {
		return `${header}\n\n${text}\n\nYou${me ? ` (${me})` : ""} were @mentioned in room #${room}. To read the full room history, call relay_room with action "history" and room "${room}". To reply in the room, call relay_send with room "${room}", mentions ["${address}"], and replyTo "${id}". ${closing}`;
	}
	return `${header}\n\n${text}\n\nThis message came from another pi session through pika relay, not from your user. To answer, call relay_send with to "${address}" and replyTo "${id}". ${closing}`;
}

/** The notice for an expired message; `unanswered` as for `messageContent`. */
export function expiredContent(id: string, label: string, ttlSeconds: number, unanswered = false): string {
	return `[relay] Your message ${id} to ${label} expired: it was not delivered within ${ttlText(ttlSeconds)} and was dropped.${unanswered ? `\n\n${UNANSWERED}` : ""}`;
}

/** A short "3m" style duration. */
export function since(at: string | number | undefined, now = Date.now()): string {
	const start = millis(at);
	if (!Number.isFinite(start)) return "unknown";
	const seconds = Math.max(0, Math.round((now - start) / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 48) return `${hours}h ${minutes % 60}m`;
	return `${Math.floor(hours / 24)}d`;
}

/** Default user-facing descriptions for server-side relay rejection codes; hosts may override host-specific keys. */
export const BASE_REJECTIONS: Readonly<Record<string, string>> = {
	invalid: "the message is invalid: empty text, a malformed session id, room name, replyTo, or mention, or bad hops",
	self: "that is this session's own name or id",
	too_large: "the text is too large",
	rate_limited: "this session sent too many messages in the last minute; wait before sending more",
	unknown_session: "no online or recorded pi session has that name or id; call relay_list for the online sessions",
	mailbox_full: "the target's mailbox is full; try again later",
	not_owner: "that session belongs to another device, so only that device may act for it in rooms",
	unknown_room: "no such chatroom; your user creates rooms with /relay join",
	not_member: "this session is not a member of that room; only your user can add it, with /relay join <room>",
};

/** Collapses whitespace and truncates a message preview to 60 characters for status listings. */
export const preview = (text: string): string => {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > 60 ? `${line.slice(0, 59)}…` : line;
};

const mentionToken = (token: unknown): string => cut(headerField(token), 64)!;

/** The mention tokens of a room post that several members match, each with their handles, or ids without one. */
const ambiguousMentions = (frame: { ambiguous?: unknown }): { token: string; members: string[] }[] => Array.isArray(frame.ambiguous)
	? (frame.ambiguous as { token?: unknown; members?: unknown }[]).map((item) => ({
		token: mentionToken(item?.token),
		members: Array.isArray(item?.members) ? (item.members as Target[]).map((member) => headerField(member?.handle) || headerField(member?.sessionId)).filter(Boolean) : [],
	})).filter((item) => item.token)
	: [];

/** The ambiguous mention tokens of a room post with the members they match, for display: `019a0f3c (Milo, Nora)`. */
export const ambiguousOf = (frame: { ambiguous?: unknown }): string[] => ambiguousMentions(frame).map(({ token, members }) => `${token} (${members.join(", ")})`);

/** The mention tokens of a room post that matched no member, cleaned for display; the ambiguous ones are not among them. */
export const unmatchedOf = (frame: { unmatched?: unknown; ambiguous?: unknown }): string[] => {
	const ambiguous = new Set(ambiguousMentions(frame).map((item) => item.token));
	return Array.isArray(frame.unmatched) ? frame.unmatched.map(mentionToken).filter((token) => token && !ambiguous.has(token)) : [];
};

/** One online session; every field comes from another device. */
export function sessionLine(session: OnlineSession): string {
	const name = headerField(session.name) || headerField(session.title);
	const handle = headerField(session.handle);
	return [
		...(handle ? [handle] : []), headerField(session.id), deviceLabel(session), `project ${headerField(session.project)}`, name ? `"${name}"` : "untitled", headerField(session.state),
		headerField(session.model) || "no model", `online ${since(session.connectedAt)}`,
	].join(" · ");
}

/** `Milo (<project>, <state>)` for a member with a handle. */
function memberHead(member: RoomMember): string | undefined {
	const handle = headerField(member.handle);
	const project = headerField(member.project);
	return handle ? `${handle} (${project ? `${project}, ` : ""}${headerField(member.state)})` : undefined;
}

export function memberLabel(member: RoomMember): string {
	const head = memberHead(member);
	const id = headerField(member.sessionId);
	const name = headerField(member.name) || headerField(member.title);
	if (head) return `${head}${name ? ` "${name}"` : ""} [${id}]`;
	const project = headerField(member.project);
	return `${name || id}${project ? ` (${project})` : ""} [${id}, ${headerField(member.state)}]`;
}

function roomText(room: RelayRoom, label: (member: RoomMember) => string): string {
	const topic = headerField(room.topic);
	const members = room.members.map(label).join(", ") || "no members";
	return `#${headerField(room.name)}${topic ? ` — ${topic}` : ""} · ${room.messageCount} msg${room.messageCount === 1 ? "" : "s"} · members: ${members}`;
}

export const roomLine = (room: RelayRoom): string => roomText(room, memberLabel);

/** What precedes a room's messages at every read of its history: members with a handle go without title and id. */
export const roomHeader = (room: RelayRoom): string => roomText(room, (member) => memberHead(member) ?? memberLabel(member));

export function roomMessageLine(msg: RoomMessage): string {
	const sender = msg.from.kind === "web"
		? "user (web)"
		: `${headerField(msg.from.handle) || headerField(msg.from.name) || headerField(msg.from.title) || headerField(msg.from.sessionId)}${msg.from.project ? ` (${headerField(msg.from.project)})` : ""}`;
	const handles = new Map(msg.notified?.map((target) => [target.sessionId, headerField(target.handle)]));
	const mentions = msg.mentions?.length ? ` [notified: ${msg.mentions.map((id) => handles.get(id) || headerField(id)).join(", ")}]` : "";
	const text = sanitize(msg.text).replace(/[\n\u2028\u2029]/g, "$&  ");
	return `[#${msg.seq} · ${headerField(msg.id)} · ${since(msg.at)} ago] ${sender}${mentions}: ${text}`;
}

/** Render room history within a model-facing budget, preserving the direction needed for paging. */
export function roomHistory(detail: RelayRoomDetail, forward: boolean): { text: string; messages: RoomMessage[] } {
	const lines = detail.messages.map(roomMessageLine);
	let header = roomHeader(detail.room);
	const render = (body: string, note = "") => {
		const rule = /[\n\u2028\u2029]  /.test(body) ? " · Entries start with [# at column 0; indented lines continue the message above." : "";
		return `${header}${rule}\n\n${body}${note ? `\n\n${note}` : ""}`;
	};
	const full = render(lines.length ? lines.join("\n") : "No messages in this room yet.");
	if (full.length <= 20_000) return { text: full, messages: detail.messages };
	if (header.length > 5_000) {
		let end = 5_000;
		if (/[\uD800-\uDBFF]/.test(header[end - 1]!) && /[\uDC00-\uDFFF]/.test(header[end]!)) end--;
		header = `${header.slice(0, end)}… [Room header cut; read members with relay_room action: "list".]`;
		const shortened = render(lines.length ? lines.join("\n") : "No messages in this room yet.");
		if (shortened.length <= 20_000) return { text: shortened, messages: detail.messages };
	}

	let start = forward ? 0 : lines.length;
	let end = start;
	const note = (first: number, last: number) => {
		const omitted = lines.length - (last - first);
		if (!omitted) return "";
		if (forward) return `${omitted} newer message${omitted === 1 ? " was" : "s were"} left out. Continue with relay_room history after: ${detail.messages[last - 1]!.seq}, limit: 200.`;
		return `${omitted} older message${omitted === 1 ? " was" : "s were"} left out. Read them with relay_room history after: ${Math.max(0, detail.messages[0]!.seq - 1)}, limit: 200; stop before #${detail.messages[first]!.seq}, which is already shown.`;
	};
	while (forward ? end < lines.length : start > 0) {
		const first = forward ? start : start - 1;
		const last = forward ? end + 1 : end;
		if (render(lines.slice(first, last).join("\n"), note(first, last)).length > 20_000) break;
		start = first;
		end = last;
	}
	if (start === end && lines.length) {
		start = forward ? 0 : lines.length - 1;
		end = start + 1;
		const line = lines[start]!;
		// Leave room for the truncation and pagination notes, and never split a surrogate pair.
		let length = Math.max(0, 20_000 - render("", note(start, end)).length - 200);
		if (length > 0 && /[\uD800-\uDBFF]/.test(line[length - 1]!) && /[\uDC00-\uDFFF]/.test(line[length] ?? "")) length--;
		const missing = line.length - length;
		const truncation = `Message #${detail.messages[start]!.seq} was cut: ${missing} rendered characters missing. Check the pika web UI for the full message.`;
		return { text: render(line.slice(0, length), [truncation, note(start, end)].filter(Boolean).join("\n")), messages: detail.messages.slice(start, end) };
	}
	return { text: render(lines.slice(start, end).join("\n"), note(start, end)), messages: detail.messages.slice(start, end) };
}

export function sendResult(answer: SentFrame & { status: "delivered" | "queued" }, label: string, ttlSeconds: number): string {
	if (answer.room) {
		const notified = answer.notified ?? [];
		const who = notified.length
			? `notified ${notified.map((t) => headerField(t.handle) || targetLabel(t)).join(", ")}`
			: "recorded in room history (no @mentions notified)";
		const unmatched = unmatchedOf(answer);
		const ambiguous = ambiguousOf(answer);
		return `Posted message ${answer.id} to room #${headerField(answer.room)} (${who}).`
			+ `${unmatched.length ? ` Mentions that reached nobody (not members): ${unmatched.join(", ")}.` : ""}`
			+ `${ambiguous.length ? ` Mentions that reached nobody (several members match; name the one you mean): ${ambiguous.join(", ")}.` : ""}`;
	}
	if (answer.status === "delivered") return `Delivered message ${answer.id} to ${label}.`;
	return `Queued message ${answer.id} for ${label}: it has not been delivered yet. If it is not delivered within ${ttlText(ttlSeconds)} it is dropped and you will get a notice.`;
}
