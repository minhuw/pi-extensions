import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { Note, Scope } from "../../memory/format.ts";

export const TOKEN = "pika_test_token";

export interface Recorded { method: string; path: string; query: URLSearchParams; authorization?: string; contentType?: string; body?: unknown }
export interface Answer { status?: number; body?: unknown; delayMs?: number }
export type Route = Answer | ((request: Recorded) => Answer);

/** A chatroom: its members' session ids, and its notes, forgotten ones included. */
interface FakeRoom { scope: Scope; members: Set<string>; notes: Note[] }

const ROOM_LIMITS = { limitBytes: 4096, limitLines: 200 };
const isLive = (note: Note) => note.deletedAt === null;
const isPinned = (note: Note) => isLive(note) && note.tier !== "archival";
const badRequest = (message: string): Answer => ({ status: 400, body: { error: "bad_request", message } });

/** A room's index as pika renders it, and its size. */
function roomIndex(room: FakeRoom): { index: string; indexBytes: number; indexLines: number } {
	const lines = (["user", "feedback", "project", "reference"] as const).flatMap((category) => {
		const notes = room.notes.filter((note) => isPinned(note) && note.category === category);
		return notes.length ? [`## ${category}`, ...notes.map((note) => `- ${note.title} — ${note.hook} [${note.id}]`)] : [];
	});
	const index = lines.length ? `# Room memory: ${room.scope.label}\n${lines.join("\n")}\n` : "";
	return { index, indexBytes: Buffer.byteLength(index), indexLines: index.split("\n").length - 1 };
}

/**
 * An in-memory pika server: `/api/health` with `features`, and agent API routes as the test sets them,
 * by `"METHOD path"` or `"path"` under `/api/agent/v1/` (for example `"GET memory"`, `"POST memory/notes"`,
 * or `"search"`). It checks the bearer token and read access as pika does; an unset route answers 404
 * `not_found`, as pika does for an unknown path or session. Once a test adds a room, the memory routes the
 * test leaves unset serve the notes of the rooms the request's session is in.
 */
export class FakePika {
	private server?: Server;
	private readonly sockets = new Set<Socket>();
	url = "";
	/** `["relay"]` answers health like a pika server without the agent API. */
	features: string[] = ["relay", "agent"];
	readonly tokens = new Set([TOKEN]);
	readAccess = true;
	/** Without the agent API, every agent path is unknown. */
	get agent() { return this.features.includes("agent"); }
	readonly routes = new Map<string, Route>();
	/** Chatrooms by name; without any, the server is one from before room memory. */
	readonly rooms = new Map<string, FakeRoom>();
	private noteIds = 0;
	/** Every agent API request, in order. */
	readonly requests: Recorded[] = [];

	async start(base = ""): Promise<this> {
		this.server = createServer((request, response) => { void this.handle(request, response, base); });
		this.server.on("connection", (socket) => { this.sockets.add(socket); socket.on("close", () => this.sockets.delete(socket)); });
		await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
		this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}${base}`;
		return this;
	}

	async stop(): Promise<void> {
		for (const socket of this.sockets) socket.destroy();
		await new Promise<void>((resolve) => this.server ? this.server.close(() => resolve()) : resolve());
	}

	/** The agent requests to a path, without the `/api/agent/v1/` prefix. */
	requestsTo(path: string): Recorded[] { return this.requests.filter((request) => request.path === path); }

	/** Creates a room with these members, as joins would, or adds them to it. */
	addRoom(name: string, ...members: string[]): FakeRoom {
		const room = this.rooms.get(name) ?? { scope: { key: `room:${name}`, kind: "room", label: name }, members: new Set<string>(), notes: [] };
		for (const member of members) room.members.add(member);
		this.rooms.set(name, room);
		return room;
	}

	private joined(sessionId: unknown): FakeRoom[] {
		return [...this.rooms.values()].filter((room) => typeof sessionId === "string" && room.members.has(sessionId)).sort((a, b) => a.scope.label < b.scope.label ? -1 : 1);
	}

	/** The memory routes for the rooms of the request's session; undefined for any other request. */
	private roomMemory({ method, path, query, body }: Recorded): Answer | undefined {
		if (method === "GET") {
			const rooms = this.joined(query.get("sessionId"));
			if (path === "memory/rooms") {
				return { body: { rooms: rooms.map((room) => ({
					scope: room.scope, ...roomIndex(room), ...ROOM_LIMITS, archivalCount: room.notes.filter((note) => isLive(note) && !isPinned(note)).length,
					notes: room.notes.filter(isPinned).map(({ id, revision, category, title, hook }) => ({ id, revision, category, title, hook })),
				})) } };
			}
			const project = query.get("project");
			const scopes: Scope[] = [{ key: "user", kind: "user", label: "user" }, ...(project ? [{ key: `repo:${query.get("repository")}`, kind: "project" as const, label: project }] : []), ...rooms.map((room) => room.scope)];
			const notes = rooms.flatMap((room) => room.notes.filter(isLive));
			if (path === "memory") return { body: { scopes, notes: query.get("view") === "index" ? [] : notes, index: "", indexBytes: 0, indexLines: 0, tiers: true, archivalCount: 0 } };
			if (path !== "memory/search") return undefined;
			const text = query.get("q")!.toLowerCase();
			const matches = notes.filter((note) => [note.title, note.hook, note.body].some((part) => part.toLowerCase().includes(text)) && (["category", "tier"] as const).every((key) => !query.has(key) || note[key] === query.get(key)))
				.filter((note) => !query.has("scope") || note.scope.kind === query.get("scope"));
			return { body: { scopes, notes: matches, mode: "substring", total: notes.length } };
		}
		const sent = (body ?? {}) as Omit<Partial<Note>, "scope"> & { expectedRevision?: number; scope?: string; room?: string };
		const forgotten = /^memory\/notes\/([^/]+)\/forget$/.exec(path)?.[1];
		if (forgotten) {
			const room = this.joined(sent.sessionId).find((candidate) => candidate.notes.some((note) => note.id === forgotten));
			return this.write(room, forgotten, sent.expectedRevision, { deletedAt: new Date().toISOString() });
		}
		if (path !== "memory/notes" || sent.scope !== "room") return undefined;
		const rooms = this.joined(sent.sessionId);
		const room = sent.room ? rooms.find((candidate) => candidate.scope.label === sent.room) : rooms[0];
		if (!room) return badRequest(`session ${sent.sessionId} is not a member of ${sent.room ? `room ${sent.room}` : "any room"}`);
		if (!sent.room && rooms.length > 1) return badRequest(`session ${sent.sessionId} is in several rooms; name one of them in room: ${rooms.map((candidate) => candidate.scope.label).join(", ")}`);
		const { id, expectedRevision, category, tier, title, hook, body: text, sessionId } = sent;
		return this.write(room, id, expectedRevision, { category, ...(tier ? { tier } : {}), title, hook, body: text, sessionId });
	}

	/** Creates a note of `room` without `id`, else changes that live one, with pika's revision and budget checks. */
	private write(room: FakeRoom | undefined, id: string | undefined, expected: number | undefined, fields: Partial<Note>): Answer {
		const at = new Date().toISOString();
		const current = id === undefined ? undefined : room?.notes.find((note) => note.id === id && isLive(note));
		if (!room || (id !== undefined && !current)) return { status: 404, body: { error: "not_found" } };
		if ((current?.revision ?? 0) !== expected) return { status: 409, body: { error: "revision_conflict", note: current } };
		const note = {
			...(current ?? { id: `00000000${String(++this.noteIds).padStart(4, "0")}`, scope: room.scope, tier: "pinned", provenance: "agent", createdAt: at, deletedAt: null, deviceId: "laptop" }),
			...fields, revision: expected! + 1, updatedAt: at,
		} as Note;
		const notes = current ? room.notes.map((each) => each === current ? note : each) : [...room.notes, note];
		const size = roomIndex({ ...room, notes });
		if (size.indexBytes > ROOM_LIMITS.limitBytes && size.indexBytes > roomIndex(room).indexBytes) {
			return { status: 422, body: { error: "memory_full", budget: "per_scope", indexBytes: size.indexBytes, indexLines: size.indexLines, ...ROOM_LIMITS, scope: room.scope } };
		}
		room.notes = notes;
		return { body: { note, ...size, scopeIndexBytes: size.indexBytes, scopeIndexLines: size.indexLines } };
	}

	private async handle(request: IncomingMessage, response: ServerResponse, base: string): Promise<void> {
		const url = new URL(request.url ?? "/", "http://localhost");
		const json = (status: number, body: unknown) => {
			response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
			response.end(JSON.stringify(body));
		};
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const raw = Buffer.concat(chunks).toString("utf8");
		if (base && !url.pathname.startsWith(base)) { json(404, { error: "not_found" }); return; }
		const path = url.pathname.slice(base.length);
		if (path === "/api/health") { json(200, { ok: true, features: this.features }); return; }
		if (!path.startsWith("/api/agent/v1/") || !this.agent) { json(404, { error: "not_found" }); return; }
		const recorded: Recorded = {
			method: request.method ?? "GET", path: path.slice("/api/agent/v1/".length), query: url.searchParams,
			authorization: request.headers.authorization, contentType: request.headers["content-type"], ...(raw ? { body: JSON.parse(raw) as unknown } : {}),
		};
		this.requests.push(recorded);
		const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
		if (!token || !this.tokens.has(token)) { json(401, { error: "unauthorized" }); return; }
		if (!this.readAccess) { json(403, { error: "read_access_denied" }); return; }
		const route = this.routes.get(`${recorded.method} ${recorded.path}`) ?? this.routes.get(recorded.path);
		const answer = (typeof route === "function" ? route(recorded) : route) ?? (this.rooms.size ? this.roomMemory(recorded) : undefined);
		if (!answer) { json(404, { error: "not_found" }); return; }
		if (answer.delayMs) await new Promise((resolve) => setTimeout(resolve, answer.delayMs));
		if (response.destroyed) return;
		json(answer.status ?? 200, answer.body ?? {});
	}
}
