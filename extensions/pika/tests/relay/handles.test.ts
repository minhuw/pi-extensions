import { expect, it } from "vitest";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { MESSAGE_TYPE } from "../../relay/protocol.ts";
import { ROLE_TYPE } from "../../relay/roles.ts";
import { SENT_TYPE } from "../../relay/viewer.ts";
import { FakeRelay, TOKEN } from "./support/relay-server.ts";
import { type Harness, Notes, type OpenOptions, queueToolCall as callTool, relaySuite, setCredentials, setModes, texts, waitFor, waitOnline } from "./support/runtime.ts";

let relay: FakeRelay;
let other: FakeRelay | undefined;
const { online } = relaySuite({
	beforeEach: (s) => { relay = s.relay; relay.names = ["Milo", "Nora", "Hugo"]; },
	afterCleanup: async () => { await other?.stop(); other = undefined; },
});

const STEER = { deliverAs: "steer", triggerTurn: true };
const FOLLOW_UP = { deliverAs: "followUp", triggerTurn: true };
const identity = (handle: string) => `You are ${handle} in your user's chatrooms: your user and the other sessions call you that, and @${handle} wakes you. `
	+ "Call other members by their names, as in @<name>, not by session id. @<project> reaches only the newest member of that project.";

interface Member { h: Harness; notes: Notes; id: string }

/** An online session in #ops, whose model answers "ok" to that many requests; 0 for one whose test queues its tool calls. */
async function member(options: OpenOptions = {}, answers = 20): Promise<Member> {
	const notes = new Notes();
	const h = await online({ ui: notes.context(), ...options });
	h.faux.setResponses(Array.from({ length: answers }, () => fauxAssistantMessage("ok")));
	await h.session.prompt("/relay join ops");
	await waitFor(() => notes.statuses.has("relay-rooms"), 5_000, "the joined room");
	return { h, notes, id: h.session.sessionId };
}

const results = (h: Harness, tool: string) => h.session.messages.filter((message) => message.role === "toolResult" && message.toolName === tool)
	.map((message) => (message as { content: { text?: string }[] }).content.map((part) => part.text ?? "").join("").split(" Any answer arrives")[0]!);
const received = (h: Harness) => h.sent.filter((sent) => sent.message.customType === MESSAGE_TYPE);
const told = (h: Harness) => h.session.sessionManager.getBranch().flatMap((entry) => entry.type === "custom_message" && entry.customType === ROLE_TYPE ? [entry.content] : []);
const send = (args: Parameters<typeof fauxToolCall>[1]) => fauxAssistantMessage([fauxToolCall("relay_send", args)], { stopReason: "toolUse" });

/** A response that waits for `release`, so the session stays busy inside that model call meanwhile. */
function held(message: AssistantMessage): { step: FauxResponseFactory; release(): void; started: Promise<void> } {
	let release!: () => void;
	let started!: () => void;
	const released = new Promise<void>((resolve) => { release = resolve; });
	const begun = new Promise<void>((resolve) => { started = resolve; });
	return { step: async () => { started(); await released; return message; }, release, started: begun };
}

it("introduces the sender by its handle, says who was mentioned, and hints at a reply by name", async () => {
	const milo = await member({}, 0);
	const nora = await member();
	callTool(milo.h, "relay_send", { room: "ops", text: "@Nora. please review", mentions: [] });
	await milo.h.session.prompt("post");
	await waitFor(() => received(nora.h).length === 1, 5_000, "the mention");
	const mention = String(received(nora.h)[0]!.message.content);
	expect(mention.split("\n")[0]).toBe(`[relay] Message msg-1 in room #ops from Milo (pi session ${milo.id}, "post") on laptop, project project:`);
	expect(mention).toContain("You (Nora) were @mentioned in room #ops. ");
	expect(mention).toContain(`call relay_send with room "ops", mentions ["Milo"], and replyTo "msg-1".`);
	expect(results(milo.h, "relay_send")).toEqual(["Posted message msg-1 to room #ops (notified Nora)."]);

	callTool(milo.h, "relay_send", { to: "nora", text: "in private" });
	await milo.h.session.prompt("write to Nora");
	await waitFor(() => received(nora.h).length === 2, 5_000, "the direct message");
	const direct = String(received(nora.h)[1]!.message.content);
	expect(direct.split("\n")[0]).toBe(`[relay] Message msg-2 from Milo (pi session ${milo.id}, "post") on laptop, project project:`);
	expect(direct).toContain(`To answer, call relay_send with to "Milo" and replyTo "msg-2".`);
	expect(results(milo.h, "relay_send")[1]).toBe(`Delivered message msg-2 to Nora (pi session ${nora.id}) on laptop.`);
	expect([...milo.h.errors, ...nora.h.errors]).toEqual([]);
});

it("lists sessions and members by handle with their ids, finds a handle, and keeps a history's header short", async () => {
	const milo = await member({}, 0);
	const nora = await member();
	const stranger = await online();
	nora.h.session.setSessionName("Reviewer");
	await waitFor(() => relay.online(nora.id)?.session?.name === "Reviewer", 5_000, "the name");
	callTool(milo.h, "relay_room", { action: "send", room: "ops", text: "hello", mentions: ["NORA"] });
	callTool(milo.h, "relay_list", { query: "nor" });
	callTool(milo.h, "relay_list", {});
	callTool(milo.h, "relay_room", { action: "list" });
	callTool(milo.h, "relay_room", { action: "history", room: "ops" });
	for (const prompt of ["post", "find", "list", "rooms", "history"]) await milo.h.session.prompt(prompt);

	const [found, all] = results(milo.h, "relay_list");
	const line = new RegExp(`^Nora · ${nora.id} · laptop · project project · "Reviewer" · \\w+ · relay-test/test · online \\d+s$`);
	expect(found!.split("\n")).toEqual(["1 online pi session matching:", expect.stringMatching(line)]);
	expect(all!.split("\n")).toHaveLength(3);
	// A session that was never in a room has only its id.
	expect(all!.split("\n").at(-1)).toMatch(new RegExp(`^${stranger.session.sessionId} · laptop · `));

	const [, list, history] = results(milo.h, "relay_room");
	expect(list).toContain(`members: Milo (project, busy) "post" [${milo.id}], Nora (project, `);
	expect(list).toContain(`) "Reviewer" [${nora.id}]`);
	const [header, , message] = history!.split("\n");
	expect(header).toMatch(/^#ops · 1 msg · members: Milo \(project, busy\), Nora \(project, \w+\)$/);
	expect(message).toMatch(/^\[#1 · msg-1 · \d+s ago\] Milo \(project\) \[notified: Nora\]: hello$/);
	expect(milo.h.errors).toEqual([]);
});

it("tells the model its handle once per context, in rooms without a representative too, and again after a compaction or /tree", async () => {
	const { h, id } = await member({ keepRecentTokens: 1 });
	const before = h.session.sessionManager.getLeafId()!;
	await h.session.prompt("one");
	await h.session.prompt("two");
	expect(told(h)).toEqual([identity("Milo")]);
	const entry = h.session.sessionManager.getBranch().find((item) => item.type === "custom_message" && item.customType === ROLE_TYPE)!;
	expect(entry).toMatchObject({ display: false, details: { rooms: {}, handle: "Milo" } });

	// It keeps its handle in another room, so that says nothing new.
	await h.session.prompt("/relay join dev");
	await h.session.prompt("three");
	expect(told(h)).toHaveLength(1);

	await h.session.compact();
	await h.session.prompt("four");
	await h.session.prompt("five");
	expect(told(h)).toEqual([identity("Milo"), identity("Milo")]);

	await h.session.navigateTree(before);
	expect(told(h)).toEqual([]);
	// The role in a room follows the handle in the same message.
	setModes(id, "swarm");
	await h.session.prompt("/relay represent ops");
	await h.session.prompt("other branch");
	expect(told(h)).toEqual([expect.stringMatching(/^You are Milo in .*\n\nYou represent your user in #ops: /)]);
	expect(h.errors).toEqual([]);
});

it("tells a session nothing of handles outside a room, or when the server has none", async () => {
	const { h, notes } = await member();
	await h.session.prompt("/relay leave ops");
	await waitFor(() => !notes.statuses.get("relay-rooms"), 5_000, "the left room");
	await h.session.prompt("one");
	expect(told(h)).toEqual([]);
	// It keeps its handle, which the server still sends for it.
	await h.session.prompt("/relay");
	expect(notes.last!.message.split("\n")[2]).toBe(`This session: Milo (${h.session.sessionId})`);

	relay.names = [];
	const older = await member();
	await older.h.session.prompt("one");
	expect(told(older.h)).toEqual([]);
	expect(older.notes.messages).toContain("Joined room #ops.");
	expect(older.notes.statuses.get("relay-rooms")).toBe("#ops");
});

it("shows the user the session's handle in the footer and in /relay join, represent, and status", async () => {
	const milo = await member();
	const nora = await member();
	expect(milo.notes.messages).toContain("Joined room #ops as Milo.");
	expect(milo.notes.statuses.get("relay-rooms")).toBe("Milo #ops");
	await milo.h.session.prompt("/relay join dev");
	await waitFor(() => milo.notes.statuses.get("relay-rooms") === "Milo #dev #ops", 5_000, "both rooms");

	setModes(milo.id, "swarm");
	await milo.h.session.prompt("/relay represent ops");
	expect(milo.notes.last!.message).toBe("This session (Milo) now represents you in #ops: the room's other members report to it.");
	await waitFor(() => nora.notes.statuses.get("representative") === "→ rep Milo #ops", 5_000, "the member's status");
	await nora.h.session.prompt("/relay");
	const lines = nora.notes.last!.message.split("\n");
	expect(lines[2]).toBe(`This session: Nora (${nora.id})`);
	expect(lines).toContain(`#ops is represented by Milo (pi session ${milo.id}).`);
	expect(lines.at(-1)).toMatch(new RegExp(`^  Milo · ${milo.id} · laptop · `));
	await nora.h.session.prompt("one");
	expect(told(nora.h)[0]).toContain(`Your user does not read this session; Milo (pi session ${milo.id}) represents them in #ops.`);
	expect([...milo.h.errors, ...nora.h.errors]).toEqual([]);
});

it("refuses once a send to a handle whose newer message is unread, then sends it to that session's id", async () => {
	const h = await online();
	const id = h.session.sessionId;
	relay.recorded.add("peer");
	relay.handles.set("peer", "Milo");
	const PEER = { kind: "session", sessionId: "peer", handle: "Milo", device: "desktop", name: "Peer" };
	const first = held(send({ to: "Milo", text: "first try" }));
	h.faux.setResponses([first.step, send({ to: "milo", text: "second try" }), fauxAssistantMessage("done"), fauxAssistantMessage("read it")]);
	const prompt = h.session.prompt("message Milo");
	await first.started;
	// Known only from this message: the session is in no room and listed nobody.
	const news = relay.push(id, { from: PEER, text: "news" });
	await relay.waitForAck(id, news);
	first.release();
	await prompt;
	await waitFor(() => texts(h.session, "assistant").includes("read it"), 5_000, "the follow-up turn");
	await h.session.waitForIdle();
	expect(results(h, "relay_send")).toEqual([
		`Not sent: message ${news} from Milo (pi session peer, "Peer") on desktop waits for you until your current turn ends. End your turn now to read it, then reply if your message still adds something.`,
		expect.stringMatching(/^Queued message msg-\d+ for Milo \(pi session peer\): it has not been delivered yet\./),
	]);
	expect(relay.frames(id, "send").map((frame) => [frame.to, frame.text])).toEqual([["peer", "second try"]]);

	// Once the model read it, a reply by name goes out at once.
	h.faux.setResponses([send({ to: "Milo", text: "thanks", replyTo: news }), fauxAssistantMessage("replied")]);
	await h.session.prompt("reply to Milo");
	expect(results(h, "relay_send")[2]).toMatch(/^Queued message /);
	expect(relay.frames(id, "send").at(-1)).toMatchObject({ to: "peer", replyTo: news });
	expect(h.errors).toEqual([]);
});

it("sends a handle it does not know as given, and keeps the conversation and the log by the id the server answers", async () => {
	const notes = new Notes();
	const h = await online(notes);
	const id = h.session.sessionId;
	relay.recorded.add("peer");
	relay.handles.set("peer", "Milo");
	h.faux.setResponses([send({ to: "milo", text: "are you there?" }), fauxAssistantMessage("asked")]);
	await h.session.prompt("ask Milo");
	expect(relay.frames(id, "send")[0]).toMatchObject({ to: "milo" });
	const entries = h.session.sessionManager.getBranch().flatMap((entry) => entry.type === "custom" && entry.customType === SENT_TYPE ? [entry.data] : []);
	expect(entries).toEqual([expect.objectContaining({ to: "peer", label: "Milo", text: "are you there?" })]);

	// Its answer joins the busy turn, as the answer in any conversation does; a stranger's message waits.
	const busy = held(fauxAssistantMessage("busy"));
	h.faux.setResponses([busy.step, fauxAssistantMessage("after the steer"), fauxAssistantMessage("after the queue")]);
	const prompt = h.session.prompt("work");
	await busy.started;
	relay.push(id, { from: { kind: "session", sessionId: "peer", handle: "Milo", device: "desktop" }, text: "yes" });
	await relay.waitForAck(id, relay.push(id, { text: "unrelated" }));
	expect(received(h).map((sent) => sent.options)).toEqual([STEER, FOLLOW_UP]);
	busy.release();
	await prompt;
	await waitFor(() => texts(h.session, "assistant").includes("after the queue"), 5_000, "the queued turn");

	relay.send(id, { type: "status", id: "msg-1", status: "expired", to: { sessionId: "peer", handle: "Milo", device: "desktop" }, at: "" });
	h.faux.setResponses([fauxAssistantMessage("noted")]);
	await waitFor(() => texts(h.session, "assistant").includes("noted"), 5_000, "the notice's turn");
	expect(String(h.sent.at(-1)!.message.content)).toContain("[relay] Your message msg-1 to Milo (pi session peer) on desktop expired: ");
	callTool(h, "relay_status", {});
	callTool(h, "relay_send", { to: "Nobody", text: "hi" });
	await h.session.prompt("status");
	expect(results(h, "relay_status")[0]).toMatch(/^msg-1 to Milo \(pi session peer\) on desktop: expired, /);
	await h.session.prompt("send to nobody");
	expect(results(h, "relay_send").at(-1)).toBe("relay rejected the message (unknown_session): no online or recorded pi session has that name or id; call relay_list for the online sessions.");
	expect(h.errors).toEqual([]);
});

it("names the members an ambiguous mention matches, apart from the mentions of no member", async () => {
	const milo = await member({}, 0);
	relay.addRoom("ops", ["019a0f3c-0000-7000-8000-000000000001", "019a0f3c-0000-7000-8000-000000000002"]);
	callTool(milo.h, "relay_send", { room: "ops", text: "@019a0f3c and @ghost, look", mentions: ["Hugo"] });
	await milo.h.session.prompt("post");
	expect(results(milo.h, "relay_send")).toEqual([
		"Posted message msg-1 to room #ops (notified Hugo). Mentions that reached nobody (not members): ghost. "
			+ "Mentions that reached nobody (several members match; name the one you mean): 019a0f3c (Nora, Hugo).",
	]);
	expect(milo.h.errors).toEqual([]);
});

it("forgets the handles of a server it leaves", async () => {
	const h = await online();
	const id = h.session.sessionId;
	relay.addRoom("ops", ["first-server"]);
	callTool(h, "relay_room", { action: "list" });
	await h.session.prompt("list");
	callTool(h, "relay_send", { to: "Milo", text: "one" });
	relay.recorded.add("first-server");
	await h.session.prompt("send");
	expect(relay.frames(id, "send")[0]).toMatchObject({ to: "first-server" });

	other = await new FakeRelay().start();
	other.recorded.add("second-server");
	other.handles.set("second-server", "Milo");
	setCredentials(other.url, { token: TOKEN });
	await waitOnline(other, id);
	callTool(h, "relay_send", { to: "Milo", text: "two" });
	await h.session.prompt("send again");
	expect(other.routed.map((message) => [message.to, message.text])).toEqual([["second-server", "two"]]);
	expect(h.errors).toEqual([]);
});
