// Chatroom handles end to end, between the two pi processes of the relay check: each got one short name when it first
// joined a room (room-memory.ts), which its model is told once and the member list and the room page show; naming one
// in a post's text, in its mentions, as the target of a direct message, or with the page's autocomplete wakes that
// session alone; and the scripted models answer by the handle they read. Run by relay.ts.
import type { MockProvider, ScriptedReply } from "../../../extensions/pika/tests/support/provider-server.ts";
import type { Ui } from "./browser.ts";
import type { RelayTargets, Sender } from "./relay.ts";
import { requestsOf } from "./room-memory.ts";
import { type RpcPi, textOf } from "./rpc.ts";
import { check, checkEqual, log, waitFor } from "./util.ts";

const ROOM = "e2e-handles";
const ASK = "please say hello.";
const HELLO = "Hello, as you asked.";
const WEB_TEXT = "A note for one of you, by its handle.";
const PROMPTS = {
	post: (to: string) => `Handle check: post to ${to}.`,
	write: (to: string) => `Handle check: write to ${to}.`,
};

/** What a room message and a direct one tell the model to answer with: a room and a mention, or a target, then `replyTo`. */
const HINT = /call relay_send with (?:room "(\S+)", mentions \["(\S+)"\],|to "(\S+)") and replyTo "(\S+)"\./;

/** The scripted model's reply to a prompt or message of this check; it answers only by the names the message gives it. */
export function handlesReply(prompt: string, step: number): ScriptedReply | undefined {
	const send = (args: Record<string, unknown>) => step === 0 ? { toolCalls: [{ name: "relay_send", arguments: args }] } : "Done.";
	const [, action, to] = /^Handle check: (post|write) to (\S+)\.$/.exec(prompt) ?? [];
	if (action === "post") return send({ room: ROOM, text: `@${to}, ${ASK}` });
	// The case of a handle does not matter.
	if (action === "write") return send({ to: to!.toLowerCase(), text: ASK });
	const [, room, mention, sender, replyTo] = HINT.exec(prompt) ?? [];
	if (replyTo && prompt.includes(ASK)) return send({ ...(room ? { room, mentions: [mention] } : { to: sender }), replyTo, text: HELLO });
	return replyTo || prompt.includes(`in room #${ROOM}`) ? "Noted." : undefined;
}

export async function checkHandles(browser: Ui, t: RelayTargets, provider: MockProvider, a: { pi: RpcPi; as: Sender }, b: { pi: RpcPi; as: Sender }): Promise<void> {
	const join = async ({ pi, as }: typeof a) => {
		const said = (await pi.prompt(`/relay join ${ROOM}`)).at(-1)?.message ?? "";
		const handle = /^Joined room #e2e-handles as ([A-Z][a-z]+)\.$/.exec(said)?.[1];
		check(handle, `/relay join in ${pi.options.label} showed ${JSON.stringify(said)}`);
		return { pi, as, handle };
	};
	type Member = Awaited<ReturnType<typeof join>>;
	/** The ids of the relay messages a session received. */
	const received = async ({ pi }: Member) => (await pi.entries()).filter((entry) => entry.customType === "relay-received").map((entry) => String(entry.data?.id));
	/** What the session's model reads in its latest request. */
	const reads = ({ pi }: Member) => requestsOf(provider, pi).at(-1)!.filter((message) => message.role === "user").map((message) => textOf(message.content));
	/** Runs `act`; returns the messages it brought each session, once both settled, and what `one`'s model read of its first. */
	const wakes = async (one: Member, act: () => Promise<unknown>) => {
		const before = { A: (await received(A)).length, B: (await received(B)).length };
		await act();
		await waitFor(async () => (await received(one)).length > before[one === A ? "A" : "B"], 10_000, `a message to ${one.handle}`);
		for (const { pi } of [A, B, A]) await pi.settled(30_000, "the messages by handle");
		return { A: (await received(A)).slice(before.A), B: (await received(B)).slice(before.B) };
	};
	/** The session's model reads message `id` from `from`, which names both sessions, and how to answer by handle. */
	const checkRead = (to: Member, id: string, from: Member, text: string, options: { room?: boolean; replyTo?: string } = {}) => {
		const expected = `[relay] Message ${id}${options.room ? ` in room #${ROOM}` : ""} from ${from.handle} (pi session ${from.as.sessionId}, "${from.as.name}") on ${from.as.device}, project ${from.as.project}${options.replyTo ? `, replying to ${options.replyTo}` : ""}:\n\n${text}\n\n`
			+ (options.room
				? `You (${to.handle}) were @mentioned in room #${ROOM}. To read the full room history, call relay_room with action "history" and room "${ROOM}". To reply in the room, call relay_send with room "${ROOM}", mentions ["${from.handle}"], and replyTo "${id}".`
				: `This message came from another pi session through pika relay, not from your user. To answer, call relay_send with to "${from.handle}" and replyTo "${id}".`);
		const read = reads(to).filter((message) => message.startsWith(`[relay] Message ${id} `));
		checkEqual(read.map((message) => message.slice(0, expected.length)), [expected], `what ${to.pi.options.label}'s model reads of ${id}`);
		log(`handles: ${to.pi.options.label}'s model read ${JSON.stringify(read[0])}`);
	};
	const fromWeb = (to: Member, id: string, text: string) => {
		const read = reads(to).find((message) => message.startsWith(`[relay] Message ${id} `));
		check(read?.startsWith(`[relay] Message ${id} in room #${ROOM} from your user in the pika web UI:\n\n${text}\n\nYou (${to.handle}) were @mentioned in room #${ROOM}. `), `${to.pi.options.label}'s model reads ${JSON.stringify(read)}`);
		log(`handles: ${to.pi.options.label}'s model read ${JSON.stringify(read)}`);
	};

	// a. Two different handles, which the member list shows.
	const A = await join(a);
	const B = await join(b);
	check(A.handle !== B.handle, `both sessions are ${A.handle}`);
	const room = await t.api.get<{ room: { members: { sessionId: string; handle?: string }[] } }>(`relay/rooms/${ROOM}`);
	checkEqual(room?.room.members.map((member) => [member.sessionId, member.handle]), [A, B].map(({ as, handle }) => [as.sessionId, handle]), `the members of #${ROOM}`);
	log(`handles: A is ${A.handle} and B is ${B.handle} in #${ROOM}`);

	// b. A's `@<handle>` in the text wakes B, and B's `mentions: ["<handle>"]` wakes A.
	const posted = await wakes(A, () => A.pi.prompt(PROMPTS.post(B.handle)));
	checkEqual([posted.A.length, posted.B.length], [1, 1], "the messages the room post and its answer brought A and B");
	checkRead(B, posted.B[0]!, A, `@${B.handle}, ${ASK}`, { room: true });
	checkRead(A, posted.A[0]!, B, HELLO, { room: true, replyTo: posted.B[0]! });

	// c. The same between two members of which neither is the sender: the other one stays asleep.
	const byMention = await wakes(A, () => t.api.post("relay/messages", { room: ROOM, text: WEB_TEXT, mentions: [A.handle] }));
	checkEqual([byMention.A.length, byMention.B], [1, []], `the messages a post that mentions ${A.handle} brought A and B`);
	fromWeb(A, byMention.A[0]!, WEB_TEXT);

	// d. A direct message to a handle, and its answer to the sender's.
	const direct = await wakes(A, () => A.pi.prompt(PROMPTS.write(B.handle)));
	checkEqual([direct.A.length, direct.B.length], [1, 1], "the messages the direct message and its answer brought A and B");
	checkRead(B, direct.B[0]!, A, ASK);
	checkRead(A, direct.A[0]!, B, HELLO, { replyTo: direct.B[0]! });

	// e. The room page shows the handles; `@` and the first letters complete to one, right after a CJK character too.
	await browser.go(`/chatrooms/${ROOM}`);
	await browser.visible(`[data-imessage-stream] [data-imessage-bubble] [data-sender]`);
	const senders = await browser.page.$$eval("[data-imessage-stream] [data-sender]", (nodes) => nodes.map((node) => node.textContent));
	checkEqual(senders, [A.handle, B.handle, "You"], "the senders on the room page");
	await browser.click("[data-imessage-manage-members]");
	await browser.visible("[data-imessage-room-members] li");
	const members = await browser.page.$$eval("[data-imessage-room-members] li a", (nodes) => nodes.map((node) => node.textContent));
	checkEqual(members, [A, B].map(({ handle, as }) => `${handle} ${as.name}`), "the members on the room page");
	await browser.page.type("[data-imessage-input]", `请@${B.handle.slice(0, 2).toLowerCase()}`);
	await browser.click(`[data-imessage-mention-option="${B.handle}"]`);
	await browser.page.type("[data-imessage-input]", "看一下");
	const typed = `请@${B.handle} 看一下`;
	checkEqual(await browser.page.$eval("[data-imessage-input]", (node) => (node as HTMLTextAreaElement).value), typed, "the message after the autocomplete");
	const byPage = await wakes(B, async () => {
		await browser.click("[data-imessage-send]");
		await browser.visible("[data-imessage-feedback=ok]");
	});
	checkEqual([byPage.A, byPage.B.length], [[], 1], `the messages the page's post to ${B.handle} brought A and B`);
	checkEqual(await browser.textOf("[data-imessage-feedback]"), "Posted and notified 1 agent", "the page after its post");
	fromWeb(B, byPage.B[0]!, typed);
	await browser.visible("[data-imessage-stream] li:nth-of-type(4) [data-mention]");
	for (const theme of ["light", "dark"] as const) {
		await browser.setTheme(theme);
		await browser.shot("22-room-handles");
	}
	browser.noProblems("on the room page");

	// f. Each model was told its handle once, in the first run after it first joined a room, and has kept it since.
	for (const member of [A, B]) {
		const told = reads(member).filter((message) => message.startsWith("You are "));
		check(told.length === 1 && told[0]!.startsWith(`You are ${member.handle} in your user's chatrooms: `), `${member.pi.options.label}'s model was told ${JSON.stringify(told)}`);
		const entries = (await member.pi.entries()).filter((entry) => entry.customType === "relay-role");
		checkEqual(entries.map((entry) => [entry.content, entry.display]), [[told[0], false]], `the relay-role messages of ${member.pi.options.label}`);
		log(`handles: ${member.pi.options.label}'s model was told once ${JSON.stringify(told[0])}`);
	}
}
