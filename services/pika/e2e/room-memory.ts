// Chatroom memory end to end (spec "Memory"), between the two pi processes of the relay check: both join a room, and
// what one saves, updates, or forgets with the memory tools reaches the other's next model request as a hidden
// message, never the `memory` section of either system prompt; a session outside the room sees nothing and cannot save;
// the public namespace shows none of it; and deleting the room deletes its notes. Run by relay.ts.
import { readFileSync } from "node:fs";
import type { MockProvider, ScriptedReply } from "../../../extensions/pika/tests/support/provider-server.ts";
import { allEntries } from "./api.ts";
import type { RelayTargets } from "./relay.ts";
import { type RpcPi, type SessionEntry, textOf } from "./rpc.ts";
import { check, checkEqual, log, waitFor } from "./util.ts";

const ROOM = "e2e-memory";
const ROOM_KEY = `room:${ROOM}`;
const MESSAGE_TYPE = "pika-room-memory";
/** The user note both system prompts pin, so each has a `memory` section to compare. */
const USER_TITLE = "Answer in short sentences";
/** Each marked word is only in room notes, so finding one anywhere means that memory shows there. */
const MARKS = ["brindlewick", "marzipanic", "cobblestaff", "wobblefen", "thistledown", "plumbago"];
const NOTE = { title: "Tokens use the brindlewick format", hook: "Before touching the marzipanic parser", body: "Never wobblefen." };
const UPDATED_HOOK = "Before touching the marzipanic parser or its cobblestaff tests";
const LAST = { title: "Releases wait for the thistledown check", hook: "Before a release", body: "" };
const OUTSIDE = { title: "Outsiders own the plumbago queue", hook: "Before queueing", body: "" };

const PROMPTS = {
	next: "Room check: carry on.",
	save: "Room check: save what the room decided.",
	update: "Room check: update that note.",
	forget: "Room check: forget that note.",
	last: "Room check: save one more note.",
	outside: "Room check: save to a room you are not in.",
};

const isRoomMemory = (text: string) => text.startsWith("Room memory: ") || text.startsWith("The memory of room #");
const emptyRoom = `Room #${ROOM}: its index is limited to 4096 bytes and 200 lines and lists no notes yet.`;
const updatedText = (title: string, hook: string, id: string) =>
	`The memory of room #${ROOM} changed since you last saw it. Added or updated:\n<room-memory>\n- ${title} — ${hook} [${id}]\n</room-memory>`;
const goneText = (id: string) => `The memory of room #${ROOM} changed since you last saw it. No longer in its index (forgotten or archived): [${id}].`;

type Message = { role?: string; content?: unknown };
interface Note { id: string; revision: number; title: string; hook: string; scope: { key: string } }

/** The room-memory messages of a request, oldest first. */
const toldIn = (messages: Message[]) => messages.filter((message) => message.role === "user").map((message) => textOf(message.content)).filter(isRoomMemory);

/** Whether a user message is a prompt, not the room memory or the session's own handle that follow one. */
export const isPrompt = (message: Message) => message.role === "user" && !isRoomMemory(textOf(message.content)) && !textOf(message.content).startsWith("You are ");

/** The messages of every request the session sent so far; its system prompt names its cwd. */
export const requestsOf = (provider: MockProvider, pi: RpcPi) => provider.bodies.map((raw) => (JSON.parse(raw) as { messages: Message[] }).messages)
	.filter((messages) => messages.some((message) => message.role !== "user" && textOf(message.content).includes(`${pi.options.cwd}\n</cwd>`)));

/** The scripted model's reply to a prompt of this check; it knows a note's id only from the room memory it was told. */
export function roomMemoryReply(prompt: string, messages: Message[], step: number): ScriptedReply | undefined {
	const save = (args: Record<string, unknown>) => ({ name: "memory_save", arguments: { expectedRevision: 0, scope: "room", category: "project", ...args } });
	const id = /\[([^\]\s]+)\]/.exec(toldIn(messages).at(-1) ?? "")?.[1];
	const call = prompt === PROMPTS.save ? save(NOTE)
		: prompt === PROMPTS.update ? save({ ...NOTE, id, expectedRevision: 1, hook: UPDATED_HOOK })
		: prompt === PROMPTS.forget ? { name: "memory_forget", arguments: { id, expectedRevision: 2 } }
		: prompt === PROMPTS.last ? save(LAST)
		: prompt === PROMPTS.outside ? save({ ...OUTSIDE, room: ROOM })
		: undefined;
	if (call && step === 0) return { toolCalls: [call] };
	return prompt.startsWith("Room check: ") ? "Done." : undefined;
}

/** The one `memory` section of a request's system prompt. */
function memorySection(messages: Message[], label: string): string {
	const system = messages.filter((message) => message.role === "system" || message.role === "developer").map((message) => textOf(message.content)).join("\n");
	const sections = system.match(/<memory>\n[\s\S]*?\n<\/memory>/g) ?? [];
	checkEqual(sections.length, 1, `the memory sections of ${label}`);
	return sections[0]!;
}

async function agent<T>(url: string, token: string, path: string, body?: unknown): Promise<T> {
	const response = await fetch(`${url}/api/agent/v1/${path}`, {
		method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	checkEqual(response.status, 200, `the status of ${path} for a device`);
	return await response.json() as T;
}

/** Saves the user note that both system prompts pin; call it before either session's first prompt. */
export async function saveUserNote(t: RelayTargets): Promise<void> {
	await agent(t.url, t.machines.a.token, "memory/notes", { expectedRevision: 0, scope: "user", category: "user", title: USER_TITLE, hook: "In every answer", body: "" });
}

/** `startOutsider` starts a third pi on A's device, in a project of its own. */
export async function checkRoomMemory(t: RelayTargets, provider: MockProvider, a: RpcPi, b: RpcPi, startOutsider: () => Promise<RpcPi>): Promise<void> {
	const tokenA = t.machines.a.token;
	/** Prompts the session; returns the first request of the run. */
	const run = async (pi: RpcPi, prompt: string) => {
		const before = requestsOf(provider, pi).length;
		await pi.prompt(prompt);
		const first = requestsOf(provider, pi)[before];
		check(first, `${pi.options.label} sent no request for ${JSON.stringify(prompt)}`);
		return first;
	};
	const toolResult = async (pi: RpcPi) => {
		const message = (await pi.entries()).findLast((entry) => entry.message?.role === "toolResult")?.message as (SessionEntry["message"] & { details?: { note?: Note } }) | undefined;
		return { name: message?.toolName, isError: message?.isError === true, text: textOf(message?.content), note: message?.details?.note };
	};
	const wrote = async (pi: RpcPi, name: string) => {
		const result = await toolResult(pi);
		check(result.name === name && !result.isError && result.note, `${pi.options.label}'s ${name} answered ${JSON.stringify(result.text)}`);
		checkEqual(result.note.scope.key, ROOM_KEY, `the scope ${pi.options.label}'s ${name} wrote to`);
		return result.note;
	};
	const join = async (pi: RpcPi) => {
		const notes = await pi.prompt(`/relay join ${ROOM}`);
		check(/^Joined room #e2e-memory as [A-Z][a-z]+\.$/.test(notes.at(-1)?.message ?? ""), `/relay join in ${pi.options.label} showed ${JSON.stringify(notes)}`);
	};
	const roomsOf = async (token: string, pi: RpcPi) =>
		(await agent<{ rooms: { scope: { key: string }; index: string; notes: Note[] }[] }>(t.url, token, `memory/rooms?${new URLSearchParams({ sessionId: pi.sessionId })}`)).rooms;
	/** Every stored scope with its counts, and the room's notes; undefined notes when the room has no scope. */
	const stored = async () => ({
		scopes: (await t.api.get<{ scopes: { key: string; noteCount: number }[] }>("memory"))!.scopes,
		notes: (await t.api.get<{ notes: Note[] }>(`memory/notes?${new URLSearchParams({ scope: ROOM_KEY })}`))?.notes,
	});
	const deleteRoom = async () => checkEqual(await t.api.change("DELETE", `relay/rooms/${ROOM}`), 204, `DELETE relay/rooms/${ROOM}`);

	// a. Each session's first request after joining ends with the room guidance and the empty index.
	const before = { a: requestsOf(provider, a).length, b: requestsOf(provider, b).length };
	check(before.a > 0 && before.b > 0, "both sessions sent requests before the room");
	for (const pi of [a, b]) checkEqual(toldIn(requestsOf(provider, pi).at(-1)!), [], `room memory in ${pi.options.label} before it joined`);
	await join(a);
	await join(b);
	const guidance: string[] = [];
	for (const pi of [a, b]) {
		const messages = await run(pi, PROMPTS.next);
		const text = textOf(messages.at(-1)?.content);
		checkEqual(toldIn(messages), [text], `the room memory in ${pi.options.label}'s first request after joining`);
		check(text.startsWith("Room memory: notes that the members of a chatroom share") && text.includes("Save with memory_save scope \"room\", without being asked") && text.endsWith(`\n\n${emptyRoom}`),
			`${pi.options.label}'s first request after joining ends with ${JSON.stringify(text)}`);
		guidance.push(text);
	}
	checkEqual(guidance[1], guidance[0], "the guidance of both sessions");
	log(`room memory: A (${t.machines.a.project}) and B (${t.machines.b.project}) joined #${ROOM}; each first request ends with the guidance`);

	// b. What A saves is in B's next request as a change, and not in A's own.
	const first = guidance[0]!;
	await run(a, PROMPTS.save);
	const note = await wrote(a, "memory_save");
	const saved = updatedText(NOTE.title, NOTE.hook, note.id);
	checkEqual(toldIn(await run(b, PROMPTS.next)), [first, saved], "the room memory in B's request after A saved");
	checkEqual(toldIn(await run(a, PROMPTS.next)), [first], "the room memory in A's request after its own save");
	log(`room memory: B was told of A's save: ${JSON.stringify(saved)}`);

	// c, first half. B updates the note it was told of; A's next request says so, and B's does not.
	await run(b, PROMPTS.update);
	const updated = await wrote(b, "memory_save");
	checkEqual({ id: updated.id, revision: updated.revision, hook: updated.hook }, { id: note.id, revision: 2, hook: UPDATED_HOOK }, "the note B updated");
	const changed = updatedText(NOTE.title, UPDATED_HOOK, note.id);
	checkEqual(toldIn(await run(a, PROMPTS.next)), [first, changed], "the room memory in A's request after B's update");
	checkEqual(toldIn(await run(b, PROMPTS.next)), [first, saved], "the room memory in B's request after its own update");
	log(`room memory: A was told of B's update: ${JSON.stringify(changed)}`);

	// e. A session outside the room, on A's device, is told nothing, and its save there is refused and stores nothing.
	const outsider = await startOutsider();
	const held = await stored();
	checkEqual(held.notes?.map((each) => [each.id, each.revision]), [[note.id, 2]], "the room's notes before the outsider's save");
	checkEqual(toldIn(await run(outsider, PROMPTS.outside)), [], "the room memory in the outsider's first request");
	const refusal = await toolResult(outsider);
	checkEqual({ name: refusal.name, isError: refusal.isError, text: refusal.text },
		{ name: "memory_save", isError: true, text: `the pika server refused the request (HTTP 400 bad_request): session ${outsider.sessionId} is not a member of room ${ROOM}.` }, "the outsider's memory_save");
	checkEqual(await stored(), held, "the stored memory after the outsider's save");
	checkEqual(toldIn(await run(outsider, PROMPTS.next)), [], "the room memory in the outsider's next request");
	checkEqual(await roomsOf(tokenA, outsider), [], "GET memory/rooms for the outsider");
	log(`room memory: the outsider was told nothing and refused: ${JSON.stringify(refusal.text)}`);

	// c, second half. B forgets the note.
	await run(b, PROMPTS.forget);
	checkEqual((await wrote(b, "memory_forget")).id, note.id, "the note B forgot");
	const gone = goneText(note.id);
	checkEqual(toldIn(await run(a, PROMPTS.next)), [first, changed, gone], "the room memory in A's request after B's forget");
	checkEqual(toldIn(await run(b, PROMPTS.next)), [first, saved], "the room memory in B's request after its own forget");
	log(`room memory: A was told of B's forget: ${JSON.stringify(gone)}`);

	// g. Deleting the room deletes its notes; a new room of its name starts empty, and A is told its note is gone.
	await run(a, PROMPTS.last);
	const last = await wrote(a, "memory_save");
	checkEqual((await stored()).notes?.map((each) => each.id), [last.id], "the room's notes before its deletion");
	await deleteRoom();
	const after = await stored();
	checkEqual({ notes: after.notes, scope: after.scopes.some((scope) => scope.key === ROOM_KEY), rooms: await roomsOf(tokenA, a) }, { notes: undefined, scope: false, rooms: [] }, "the room's memory after its deletion");
	await join(a);
	await join(b);
	for (const [pi, token] of [[a, tokenA], [b, t.machines.b.token]] as const) {
		checkEqual((await roomsOf(token, pi)).map((room) => [room.scope.key, room.index, room.notes]), [[ROOM_KEY, "", []]], `the new room's memory for ${pi.options.label}`);
	}
	checkEqual(toldIn(await run(a, PROMPTS.next)), [first, changed, gone, goneText(last.id)], "the room memory in A's request in the new room");
	checkEqual(toldIn(await run(b, PROMPTS.next)), [first, saved], "the room memory in B's request in the new room");
	log(`room memory: deleting #${ROOM} deleted note ${last.id}; the new #${ROOM} is empty`);

	// d. No request of either session changed the pinned memory section, which holds the user note and no room's.
	for (const [pi, count] of [[a, before.a], [b, before.b]] as const) {
		const sections = requestsOf(provider, pi).map((messages, index) => memorySection(messages, `${pi.options.label}'s request ${index}`));
		check(sections.length > count, `${pi.options.label} sent no request in the room`);
		checkEqual([...new Set(sections)], [sections[0]], `${pi.options.label}'s memory section across ${sections.length} requests`);
		check(sections[0]!.includes(USER_TITLE), `${pi.options.label}'s memory section lacks the user note: ${sections[0]}`);
		check(!/room/i.test(sections[0]!) && !MARKS.some((mark) => sections[0]!.includes(mark)), `${pi.options.label}'s memory section holds room memory: ${sections[0]}`);
		log(`room memory: ${pi.options.label}'s memory section is the same ${Buffer.byteLength(sections[0]!)} bytes in ${count} requests before the room and ${sections.length - count} after`);
	}

	// f. The owner's transcripts hold the notes; published, the same sessions show none of them, and search finds none.
	const open = async (path: string) => {
		const response = await fetch(`${t.url}/api/public/v1/${path}`);
		checkEqual(response.status, 200, `the status of public ${path}`);
		return response.text();
	};
	const sessions = [{ pi: a, project: t.machines.a.project, told: 4 }, { pi: b, project: t.machines.b.project, told: 2 }, { pi: outsider, project: "gamma", told: 0 }];
	for (const { pi, project, told } of sessions) {
		const file = (await pi.command<{ sessionFile?: string }>({ type: "get_state" })).sessionFile;
		check(file, `${pi.options.label} has no session file`);
		const lines = readFileSync(file, "utf8").split("\n").filter(Boolean).length;
		const owned = await waitFor(async () => {
			const entries = await allEntries(t.api, pi.sessionId);
			return entries?.length === lines ? JSON.stringify(entries) : undefined;
		}, 15_000, `${pi.options.label}'s transcript to upload`);
		check(MARKS.some((mark) => owned.includes(mark)), `the owner's transcript of ${pi.options.label} holds no room note`);
		checkEqual(await t.api.change("PATCH", "settings/publishing", { project, published: true }), 200, `publishing ${project}`);
		for (const path of ["", "/entries?limit=1000", "/turns?limit=1000", "/trace", "/tree"]) {
			const text = await open(`sessions/${pi.sessionId}${path}`);
			checkEqual(MARKS.filter((mark) => text.includes(mark)), [], `the room memory in public sessions/${pi.options.label}${path}`);
		}
		const { items } = JSON.parse(await open(`sessions/${pi.sessionId}/entries?limit=1000`)) as { items: { raw: Record<string, unknown> }[] };
		checkEqual(items.length, lines, `the public entries of ${pi.options.label}`);
		checkEqual(items.filter(({ raw }) => raw.customType === MESSAGE_TYPE).map(({ raw }) => [raw.content, raw.details]),
			Array.from({ length: told }, () => ["[memory omitted]", { omitted: "memory" }]), `the public room-memory entries of ${pi.options.label}`);
	}
	const hits = async (q: string) => (JSON.parse(await open(`search?${new URLSearchParams({ q })}`)) as { items: { sessionId: string }[] }).items.map((item) => item.sessionId);
	const found = await hits("\"Room check\"");
	for (const { pi } of sessions) check(found.includes(pi.sessionId), `public search does not find ${pi.options.label}'s prompts`);
	for (const q of [...MARKS, NOTE.title, NOTE.hook, UPDATED_HOOK]) checkEqual(await hits(q), [], `the public search hits for ${JSON.stringify(q)}`);
	for (const { project } of sessions) checkEqual(await t.api.change("PATCH", "settings/publishing", { project, published: false }), 200, `unpublishing ${project}`);
	log("room memory: the published sessions show no room note in their entries, turns, trace, or search");

	// The checks after this one start without memory, as before it.
	await deleteRoom();
	for (const { id, revision } of (await agent<{ notes: Note[] }>(t.url, tokenA, "memory")).notes) {
		await agent(t.url, tokenA, `memory/notes/${id}/forget`, { expectedRevision: revision });
	}
	checkEqual((await stored()).scopes.map((scope) => [scope.key, scope.noteCount]), [["user", 0]], "the stored memory after the check");
	await outsider.checkNoErrors();
	await outsider.stop();
}
