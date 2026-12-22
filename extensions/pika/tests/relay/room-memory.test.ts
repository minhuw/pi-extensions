import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { ROOM_MEMORY_TYPE } from "../../memory/rooms.ts";
import { type FakeRelay, TOKEN } from "./support/relay-server.ts";
import { type Harness, Notes, relaySuite, waitFor, waitOnline, type Workspace } from "./support/runtime.ts";

// pika loads by path, as in the collection: it hands what relay knows of the session's rooms to memory.
const pikaPath = fileURLToPath(new URL("../../index.ts", import.meta.url));

let workspace: Workspace;
let relay: FakeRelay;
/** The session id of every `GET memory/rooms`. */
let asked: (string | null)[];
const { open } = relaySuite({
	credentials: false,
	beforeEach: async (s) => {
		({ workspace, relay } = s);
		asked = [];
		relay.onAgent = (path, query) => {
			if (path !== "memory/rooms") return undefined;
			const id = query.get("sessionId");
			asked.push(id);
			return { rooms: [...relay.rooms.values()].filter((room) => room.members.has(id!)).map((room) => ({
				scope: { key: `room:${room.name}`, kind: "room", label: room.name }, index: "", indexBytes: 0, indexLines: 0, limitBytes: 4096, limitLines: 200, archivalCount: 0, notes: [],
			})) };
		};
		await writeFile(join(workspace.agentDir, "pika.json"), JSON.stringify({ url: relay.url, token: TOKEN }));
	},
});

async function openPika(notes = new Notes()): Promise<Harness> {
	const h = await open({ noRelay: true, extensionPaths: [pikaPath], ui: notes.context() });
	h.faux.setResponses(Array.from({ length: 10 }, () => fauxAssistantMessage("ok")));
	return h;
}
const told = (h: Harness) => h.session.sessionManager.getBranch().flatMap((entry) => entry.type === "custom_message" && entry.customType === ROOM_MEMORY_TYPE ? [entry.details] : []);

it("asks for room memory only while the session is in a room, once relay has listed its rooms", async () => {
	const notes = new Notes();
	const h = await openPika(notes);
	const id = h.session.sessionId;
	await waitOnline(relay, id);
	await h.session.prompt("/relay join auth");
	await waitFor(() => notes.statuses.get("relay-rooms") === "#auth", 5_000, "the joined room");
	await h.session.prompt("one");
	await h.session.prompt("two");
	expect(asked).toEqual([id, id]);
	expect(told(h)).toEqual([{ full: { auth: {} }, changed: {} }]);

	await h.session.prompt("/relay leave auth");
	await waitFor(() => notes.statuses.get("relay-rooms") === undefined, 5_000, "the left room");
	await h.session.prompt("three");
	expect(asked).toHaveLength(2);
	expect(told(h)).toHaveLength(1);
	expect(h.errors).toEqual([]);
});

it("asks the server while relay has no list of the session's rooms", async () => {
	// Relay never connects, so it cannot tell that the session is in no room.
	process.env.PI_RELAY_DISABLED = "1";
	try {
		const h = await openPika();
		relay.addRoom("auth", [h.session.sessionId]);
		await h.session.prompt("one");
		expect(asked).toEqual([h.session.sessionId]);
		expect(told(h)).toEqual([{ full: { auth: {} }, changed: {} }]);
		expect(h.errors).toEqual([]);
	} finally {
		delete process.env.PI_RELAY_DISABLED;
	}
});
