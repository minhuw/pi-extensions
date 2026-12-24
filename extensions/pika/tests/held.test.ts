import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFile, mkdir, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sha256 } from "../blocks.ts";
import { Store } from "../store.ts";
import { acquireUploader, currentUploader, machineId, processStart, releaseUploader, Uploader, type RequestInput, type UploaderOptions } from "../uploader.ts";

type OwnerProcess = NonNullable<UploaderOptions["owner"]>;
import { MockIngest, TOKEN } from "./support/ingest-server.ts";
import { exitedPid, readText, waitFor, Workspace } from "./support/runtime.ts";

// Several pi processes share one spool; these uploaders stand in for them, each with its own owner process.
let workspace: Workspace;
let ingest: MockIngest;
const uploaders: Uploader[] = [];
const children: ChildProcess[] = [];
beforeEach(async () => { workspace = await Workspace.create(); ingest = await new MockIngest().start(); });
afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const uploader of uploaders.splice(0)) await uploader.stop();
	const current = currentUploader();
	if (current) await releaseUploader(current);
	for (const child of children.splice(0)) child.kill();
	await ingest.stop();
	await workspace.cleanup();
});

const payload = { model: "m", messages: [{ role: "user", content: "hello" }] };
const input = (id: string, at = new Date()): RequestInput => ({ id, sessionId: "s1", seq: 1, at: at.toISOString(), fidelity: "payload", provider: "p", api: "a", model: "m" });
const spooled = async () => (await readdir(join(workspace.pikaDir, "spool", "requests"))).filter((name) => name.endsWith(".json")).sort();

function uploader(url: string, owner?: OwnerProcess): Uploader {
	const created = new Uploader({ url, token: TOKEN, dir: workspace.pikaDir, ...(owner ? { owner } : {}) });
	uploaders.push(created);
	return created;
}

/** Another running process, as an uploader in it records itself. */
async function liveProcess(): Promise<{ child: ChildProcess; owner: OwnerProcess }> {
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	children.push(child);
	await once(child, "spawn");
	const started = await processStart(child.pid!);
	// Windows reports no start time.
	if (process.platform !== "win32") expect(started).toBeDefined();
	return { child, owner: { pid: child.pid!, machine: await machineId(), ...(started ? { started } : {}) } };
}

async function hold(owner: OwnerProcess, at?: Date): Promise<string> {
	const offline = await new MockIngest().reserve();
	const id = randomUUID();
	const a = uploader(offline.url, owner);
	await a.enqueueRequest(input(id, at), { value: payload }, { awaiting: true });
	await a.stop();
	return id;
}

const HOURS = 60 * 60 * 1000;

it("uploads the completed copy of a request another process held, completed, and could not upload before it exited", async () => {
	const { child, owner } = await liveProcess();
	const offline = await new MockIngest().reserve();
	const a = uploader(offline.url, owner);
	const id = randomUUID();
	await a.enqueueRequest(input(id), { value: payload }, { awaiting: true });

	const b = uploader(ingest.url);
	await b.ready;
	await b.flush();
	expect(ingest.requests.has(id)).toBe(false);

	await a.completeRequest(id, { assistant: { timestamp: 42, responseId: "resp_1" } });
	await a.stop();
	const exited = once(child, "exit");
	child.kill();
	await exited;

	await b.flush();
	await waitFor(() => ingest.requests.has(id), 5_000, "the request");
	expect(ingest.requests.get(id)!.assistant).toEqual({ timestamp: 42, responseId: "resp_1" });
	expect(ingest.payload(id)).toEqual(payload);
	expect(await spooled()).toEqual([]);
}, 20_000);

it("keeps a request held by a live process, and forgets it once that process uploaded it", async () => {
	const { owner } = await liveProcess();
	const a = uploader(ingest.url, owner);
	const id = randomUUID();
	await a.enqueueRequest(input(id), { value: payload }, { awaiting: true });

	const b = uploader(ingest.url);
	await b.ready;
	await b.flush();
	expect(ingest.requests.has(id)).toBe(false);
	expect(b.status().queuedItems).toBe(2);

	await a.completeRequest(id, { assistant: { timestamp: 42 } });
	await a.flush();
	expect(ingest.requests.get(id)!.assistant).toEqual({ timestamp: 42 });
	expect(await spooled()).toEqual([]);

	await b.flush();
	expect(b.status()).toMatchObject({ queuedItems: 0, queuedBytes: 0 });
	expect(ingest.requestReceipts.get(id)).toBe(1);
}, 20_000);

it("uploads a held request as it is once its process is gone, also when another process now has its pid", async () => {
	const { owner: live } = await liveProcess();
	const exited = await hold({ ...live, pid: exitedPid() });
	// Pid reuse is only detectable where the OS reports start times.
	const reused = live.started === undefined ? undefined : await hold({ ...live, started: "1" });
	const held = await hold(live);
	const elsewhere = await hold({ ...live, machine: "elsewhere.invalid" });
	const elsewhereLongAgo = await hold({ ...live, machine: "elsewhere.invalid" }, new Date(Date.now() - 7 * HOURS));

	const b = uploader(ingest.url);
	await b.ready;
	await b.flush();
	expect([...ingest.requests.keys()].sort()).toEqual([exited, elsewhereLongAgo, ...(reused ? [reused] : [])].sort());
	for (const request of ingest.requests.values()) {
		expect(request.assistant).toBeUndefined();
		expect(request).not.toHaveProperty("awaiting");
		expect(ingest.payload(request.id)).toEqual(payload);
	}
	expect(await spooled()).toEqual([`${held}.json`, `${elsewhere}.json`].sort());
}, 20_000);

it.skipIf(process.platform === "win32")("fingerprints a process the same way whatever the caller's TZ", async () => {
	const saved = process.env.TZ;
	try {
		process.env.TZ = "America/New_York";
		const first = await processStart(process.pid);
		process.env.TZ = "UTC";
		const second = await processStart(process.pid);
		process.env.TZ = "Asia/Kolkata";
		const third = await processStart(process.pid);
		expect(first).toBeDefined();
		expect(second).toBe(first);
		expect(third).toBe(first);
	} finally {
		if (saved === undefined) delete process.env.TZ;
		else process.env.TZ = saved;
	}
});

it("keeps a request held by a live process that an earlier version recorded with its hostname and a localized start time", async () => {
	const { owner: live } = await liveProcess();
	const legacy = { pid: live.pid, host: hostname(), started: "Sat Oct 24 17:16:19 2026" } as OwnerProcess;
	const held = await hold(legacy);
	const exited = await hold({ ...legacy, pid: exitedPid() });

	const b = uploader(ingest.url);
	await b.ready;
	await b.flush();
	expect([...ingest.requests.keys()]).toEqual([exited]);
	expect(await spooled()).toEqual([`${held}.json`]);
}, 20_000);

it("checks the holder on this machine whatever hostname the record carries", async () => {
	const { owner: live } = await liveProcess();
	// The hostname changed, for example with DHCP, after the holder wrote the record.
	const renamed = { ...live, host: "before-dhcp.invalid" } as OwnerProcess;
	const exited = await hold({ ...renamed, pid: exitedPid() });
	const held = await hold(renamed);

	const b = uploader(ingest.url);
	await b.ready;
	await b.flush();
	expect([...ingest.requests.keys()]).toEqual([exited]);
	expect(ingest.requests.get(exited)!.assistant).toBeUndefined();
	expect(await spooled()).toEqual([`${held}.json`]);
}, 20_000);

it("never takes a record left with this process's pid by another process for its own, and caps holds it cannot verify", async () => {
	const { owner: live } = await liveProcess();
	const machine = await machineId();
	// A record with no start time, as on Windows, from an earlier process that had this pid.
	const samePid = await hold({ pid: process.pid, machine });
	const unverifiable = { pid: live.pid, machine };
	const recent = await hold(unverifiable);
	const stale = await hold(unverifiable, new Date(Date.now() - 7 * HOURS));

	const b = uploader(ingest.url);
	await b.ready;
	await b.flush();
	expect([...ingest.requests.keys()].sort()).toEqual([samePid, stale].sort());
	expect(await spooled()).toEqual([`${recent}.json`]);
}, 20_000);

it.each(["stale first", "recent first"])("caps each request of one unverifiable holder by its own age, %s", async (order) => {
	const { owner: live } = await liveProcess();
	// No start time, as on Windows: the holder is alive but cannot be told from a reused pid.
	const unverifiable = { pid: live.pid, machine: await machineId() };
	const offline = await new MockIngest().reserve();
	const a = uploader(offline.url, unverifiable);
	const stale = randomUUID();
	const recent = randomUUID();
	await a.enqueueRequest(input(stale, new Date(Date.now() - 7 * HOURS)), { value: payload }, { awaiting: true });
	await a.enqueueRequest(input(recent), { value: payload }, { awaiting: true });
	await a.stop();
	// Requests are checked in spool order, oldest file first.
	const first = order === "stale first" ? [stale, recent] : [recent, stale];
	for (const [index, id] of first.entries()) {
		const time = new Date(Date.now() - (2 - index) * 60_000);
		await utimes(join(workspace.pikaDir, "spool", "requests", `${id}.json`), time, time);
	}

	const b = uploader(ingest.url);
	await b.ready;
	await b.flush();
	expect([...ingest.requests.keys()]).toEqual([stale]);
	expect(await spooled()).toEqual([`${recent}.json`]);
}, 20_000);

it("holds a call that is still streaming when the uploader in its process is replaced, until it completes", async () => {
	const other = await new MockIngest().start();
	try {
		const dir = workspace.pikaDir;
		const first = acquireUploader({ url: ingest.url, token: TOKEN, dir });
		const id = randomUUID();
		const spooling = first.enqueueRequest(input(id), { value: payload }, { awaiting: true });
		// For example, pika.json changed before a child session started.
		const second = acquireUploader({ url: other.url, token: TOKEN, dir });
		expect(second).not.toBe(first);
		await spooling;
		await second.ready;
		await second.flush();
		expect(other.requests.has(id)).toBe(false);
		expect(ingest.requests.has(id)).toBe(false);

		await second.completeRequest(id, { assistant: { timestamp: 7 } });
		await second.flush();
		expect(other.requests.get(id)).toMatchObject({ assistant: { timestamp: 7 } });
		expect(other.payload(id)).toEqual(payload);
		expect(await spooled()).toEqual([]);
	} finally { await other.stop(); }
}, 20_000);

const line = (n: number) => `${JSON.stringify({ type: "message", n })}\n`;
const cursorFile = (key: string) => join(workspace.pikaDir, "streams", `${encodeURIComponent(key)}.json`);
/** The keys of the cursors in `streams/`, or of those archived in `streams/done/`. */
const cursors = async (dir = "") => (await readdir(join(workspace.pikaDir, "streams", dir)))
	.filter((name) => name.endsWith(".json")).map((name) => decodeURIComponent(name.slice(0, -".json".length))).sort();

const key = "session:shared";
const session = () => ({ key, kind: "session" as const, path: join(workspace.root, "session.jsonl") });

async function exit(child: ChildProcess): Promise<void> {
	const exited = once(child, "exit");
	child.kill();
	await exited;
}

/** Ends the process `a` stands for, after it closed its stream or, crashing, without closing it. */
async function end(how: string, a: Uploader, child: ChildProcess): Promise<void> {
	if (how === "quits") await a.closeStream(key);
	await a.stop();
	await exit(child);
}

it.each(["quits", "crashes"])("uploads a session started offline, which another process saw before it had a file, once its process %s", async (how) => {
	const { child, owner } = await liveProcess();
	const { path } = session();
	const a = uploader((await new MockIngest().reserve()).url, owner);
	await a.openStream(session());

	const b = uploader(ingest.url);
	await b.flush();
	expect(await cursors()).toEqual([key]);
	await b.stop();

	await writeFile(path, line(1) + line(2));
	await end(how, a, child);
	expect(await cursors()).toEqual([key]);

	const later = uploader(ingest.url);
	await later.flush();
	expect(ingest.data(key)).toBe(await readText(path));
	expect(await cursors()).toEqual([]);
	expect(await cursors("done")).toEqual([key]);
}, 20_000);

it.each(["quits", "crashes"])("uploads what an idle session, uploaded when another process started, adds offline before its process %s", async (how) => {
	const { child, owner } = await liveProcess();
	const { path } = session();
	await writeFile(path, line(1));
	const a = uploader(ingest.url, owner);
	await a.openStream(session());
	await a.flush();
	expect(ingest.data(key)).toBe(line(1));

	const b = uploader(ingest.url);
	await b.flush();
	expect(await cursors()).toEqual([key]);
	expect(await cursors("done")).toEqual([]);
	await b.stop();

	await ingest.stop();
	await appendFile(path, line(2));
	await end(how, a, child);

	await ingest.start();
	const later = uploader(ingest.url);
	await later.flush();
	expect(ingest.data(key)).toBe(line(1) + line(2));
	expect(ingest.gaps).toEqual([]);
	expect(await cursors()).toEqual([]);
	expect(await cursors("done")).toEqual([key]);
}, 20_000);

it("leaves an open stream to its live process, and takes it over once that process is gone", async () => {
	const { child, owner } = await liveProcess();
	const { path } = session();
	await writeFile(path, line(1));
	const a = uploader((await new MockIngest().reserve()).url, owner);
	await a.openStream(session());

	const b = uploader(ingest.url);
	await b.flush();
	expect(ingest.streams.has(key)).toBe(false);

	await appendFile(path, line(2));
	await a.stop();
	await exit(child);
	// The verdict that the process is alive stands for a while.
	await waitFor(async () => { await b.flush(); return ingest.data(key) === line(1) + line(2); }, 10_000, "the takeover", 200);
	await b.flush();
	expect(await cursors()).toEqual([]);
	expect(await cursors("done")).toEqual([key]);
}, 20_000);

it("uploads a goal changed after it started along with the Herder run it takes over", async () => {
	const { child, owner } = await liveProcess();
	const runDir = join(workspace.root, "run-1");
	await mkdir(runDir);
	const run = { runId: "run-1", journalPath: join(runDir, "journal.jsonl"), goalPath: join(runDir, "goal.md") };
	await writeFile(run.journalPath, line(1));
	await writeFile(run.goalPath, "first");
	const a = uploader(ingest.url, owner);
	a.herderRun(run);
	await waitFor(() => ingest.documents.size === 1 && ingest.streams.has("herder:run-1"), 5_000, "the run");
	await a.flush();

	const b = uploader(ingest.url);
	await b.flush();
	await a.stop();
	await writeFile(run.goalPath, "second");
	await exit(child);
	await waitFor(async () => { await b.flush(); return ingest.documents.get("herder:run-1:goal.md")?.content === "second"; }, 10_000, "the changed goal", 200);
}, 20_000);

it("keeps the claim of one process when another that has the same session open closes it", async () => {
	const { owner: first } = await liveProcess();
	const { owner: second } = await liveProcess();
	await writeFile(session().path, line(1));
	const a = uploader(ingest.url, first);
	const c = uploader(ingest.url, second);
	await a.openStream(session());
	await c.openStream(session());
	await a.flush();
	await c.flush();

	await c.closeStream(key);
	await c.flush();
	const b = uploader(ingest.url);
	await b.flush();
	expect(await cursors()).toEqual([key]);

	await a.closeStream(key);
	await a.flush();
	expect(await cursors()).toEqual([]);
	expect(await cursors("done")).toEqual([key]);
}, 20_000);

it("writes the cursor back at the close when another process removed it", async () => {
	const { owner } = await liveProcess();
	const a = uploader((await new MockIngest().reserve()).url, owner);
	await a.openStream(session());
	// As a pika version that recorded no holders does.
	await rm(cursorFile(key));
	await writeFile(session().path, line(1));
	await a.closeStream(key);
	await a.stop();

	const later = uploader(ingest.url);
	await later.flush();
	expect(ingest.data(key)).toBe(line(1));
}, 20_000);

it.each(["a process that is gone", "a version that recorded no holder"])("cleans up the cursors %s left behind", async (left) => {
	const path = join(workspace.root, "uploaded.jsonl");
	await writeFile(path, line(1));
	const streams = [
		{ key: "session:uploaded", kind: "session" as const, path },
		{ key: "session:empty", kind: "session" as const, path: join(workspace.root, "never-written.jsonl") },
	];
	const { owner } = await liveProcess();
	const a = uploader(ingest.url, { ...owner, pid: exitedPid() });
	for (const stream of streams) await a.openStream(stream);
	await a.flush();
	await a.stop();
	expect(await cursors()).toEqual(["session:empty", "session:uploaded"]);
	for (const { key } of streams) {
		const state = JSON.parse(await readText(cursorFile(key)));
		expect(state.holders).toEqual([{ ...owner, pid: expect.any(Number), owner: a.id }]);
		if (left === "a process that is gone") continue;
		delete state.holders;
		await writeFile(cursorFile(key), JSON.stringify(state));
	}
	await appendFile(path, line(2));

	const b = uploader(ingest.url);
	await b.flush();
	expect(ingest.data("session:uploaded")).toBe(line(1) + line(2));
	expect(await cursors()).toEqual([]);
	expect(await cursors("done")).toEqual(["session:uploaded"]);
}, 20_000);

/** An idle uploader whose timers fire only through `idle`, which moves the clock past the check of holders and waits for a flush it started. */
async function idleUploader() {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
	const b = uploader(ingest.url);
	// Loading asks for a flush too; this one takes its place, so that only the idle scan starts another.
	await b.ready;
	await b.flush();
	const flush = vi.spyOn(b, "flush");
	const idle = async () => {
		flush.mockClear();
		await vi.advanceTimersByTimeAsync(6_000);
		expect(flush).toHaveBeenCalled();
		await (b as unknown as { flushing?: Promise<void> }).flushing;
	};
	return { b, idle };
}

it.each(["session", "request"])("takes a %s another process holds over once that process is gone, without being flushed", async (what) => {
	const { child, owner } = await liveProcess();
	await writeFile(session().path, line(1));
	const a = uploader((await new MockIngest().reserve()).url, owner);
	const id = randomUUID();
	if (what === "session") await a.openStream(session());
	else await a.enqueueRequest(input(id), { value: payload }, { awaiting: true });
	await a.stop();

	const { idle } = await idleUploader();
	await idle();
	expect(ingest.bodies).toEqual([]);

	await exit(child);
	await idle();
	if (what === "session") {
		expect(ingest.data(key)).toBe(line(1));
		expect(await cursors()).toEqual([]);
		expect(await cursors("done")).toEqual([key]);
	} else expect(ingest.payload(id)).toEqual(payload);
}, 20_000);

it("leaves the goal and plan of a run to the live process that holds it, and sends the latest ones once it takes the run over", async () => {
	const { child, owner } = await liveProcess();
	const run = { runId: "run-1", journalPath: join(workspace.root, "journal.jsonl"), goalPath: join(workspace.root, "goal.md"), planPath: join(workspace.root, "plan.md") };
	await writeFile(run.journalPath, line(1));
	await writeFile(run.goalPath, "first goal");
	await writeFile(run.planPath, "plan");
	const a = uploader((await new MockIngest().reserve()).url, owner);
	a.herderRun(run);
	await a.stop();

	const { idle } = await idleUploader();
	await idle();
	expect(ingest.bodies).toEqual([]);

	await writeFile(run.goalPath, "second goal");
	await exit(child);
	await idle();
	expect(ingest.data("herder:run-1")).toBe(line(1));
	expect(ingest.documentUploads.map(({ content }) => content)).toEqual(["second goal", "plan"]);
	expect(await cursors("done")).toEqual(["herder:run-1"]);
}, 20_000);

it("drops a run's goal that waits for the server once another live process opens the run", async () => {
	const { child, owner } = await liveProcess();
	const goalPath = join(workspace.root, "goal.md");
	await writeFile(goalPath, "goal");
	const store = new Store(workspace.pikaDir);
	await store.init();
	const state = { key: "herder:run-1", kind: "herder-journal" as const, path: join(workspace.root, "journal.jsonl"), length: 0, meta: { runId: "run-1", goalPath }, updatedAt: new Date().toISOString() };
	await writeFile(state.path, line(1));
	await store.saveStream(state);
	ingest.mode = "fail";
	const { b, idle } = await idleUploader();
	expect(b.status().queuedItems).toBe(2);

	await store.saveStream({ ...state, holders: [{ ...owner, owner: "other" }] });
	ingest.mode = "ok";
	await idle();
	expect(ingest.streams.size + ingest.documents.size).toBe(0);

	// The holder sent the goal before it ended.
	await store.saveStream({ ...state, docs: { "herder:run-1:goal.md": sha256("goal") }, docsUrl: ingest.url, holders: [{ ...owner, owner: "other" }] });
	await exit(child);
	await idle();
	expect(ingest.data("herder:run-1")).toBe(line(1));
	expect(ingest.documents.size).toBe(0);
}, 20_000);

it.each(["archived", "opened"])("does not write the cursor of a closed session another process %s while its lines were being sent", async (how) => {
	const { owner } = await liveProcess();
	// The unfinished last line keeps the session from being archived here.
	await writeFile(session().path, `${line(1)}{`);
	const store = new Store(workspace.pikaDir);
	await store.init();
	const state = { ...session(), length: 0, updatedAt: new Date().toISOString() };
	await store.saveStream(state);
	const b = uploader(ingest.url);
	const target = b as unknown as { post(body: Buffer): Promise<unknown> };
	const post = target.post.bind(b);
	vi.spyOn(target, "post").mockImplementationOnce(async (body) => {
		const response = await post(body);
		if (how === "archived") await store.archiveStream(state);
		else await store.saveStream({ ...state, holders: [{ ...owner, owner: "other" }] });
		return response;
	});

	await b.flush();
	expect(ingest.data(key)).toBe(line(1));
	expect(await cursors()).toEqual(how === "archived" ? [] : [key]);
	if (how === "opened") expect(JSON.parse(await readText(cursorFile(key)))).toMatchObject({ length: 0, holders: [{ owner: "other" }] });
}, 20_000);
