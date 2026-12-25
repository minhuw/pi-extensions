import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { sha256, splitPayload } from "../blocks.ts";
import pikaExtension from "../index.ts";
import { Store, type SpooledRequest } from "../store.ts";
import { currentUploader, readLines, Uploader, type RequestInput } from "../uploader.ts";
import { MockIngest, TOKEN } from "./support/ingest-server.ts";
import { readText, startSession, waitFor, Workspace } from "./support/runtime.ts";

/** Error codes by file system call and path, as in `stat /tmp/a`; that call fails, or for `hang` never returns and becomes `hung`, until the entry is removed. */
const faults = vi.hoisted(() => new Map<string, string>());

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const faulty = (name: "stat" | "open" | "readFile" | "chmod") => async (path: string, ...rest: unknown[]) => {
		const code = faults.get(`${name} ${path}`);
		if (code === "hang") { faults.set(`${name} ${path}`, "hung"); return await new Promise(() => {}); }
		if (code) throw Object.assign(new Error(`${code}: ${name} '${path}'`), { code });
		return await (actual[name] as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
	};
	return { ...actual, stat: faulty("stat"), open: faulty("open"), readFile: faulty("readFile"), chmod: faulty("chmod") };
});

let workspace: Workspace;
let ingest: MockIngest;
beforeEach(async () => { workspace = await Workspace.create(); ingest = await new MockIngest().start(); });
afterEach(async () => { faults.clear(); vi.useRealTimers(); vi.restoreAllMocks(); await ingest.stop(); await workspace.cleanup(); });

const within = <T>(promise: Promise<T>, ms: number) =>
	Promise.race([promise, new Promise<"timed out">((resolve) => setTimeout(() => resolve("timed out"), ms).unref())]);

it("uploads every entry verbatim within 5 s, with offsets that rebuild the session file byte for byte", async () => {
	await workspace.enable(ingest.url);
	const h = await startSession({ workspace, extensions: [pikaExtension] });
	try {
		h.faux.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("second answer")]);
		const key = `session:${h.session.sessionId}`;
		const file = h.session.sessionFile!;
		await h.session.prompt("hello");
		const elapsed = await waitFor(async () => ingest.data(key) === await readText(file), 5_000, "first upload");
		expect(elapsed).toBeLessThan(5_000);

		await h.session.prompt("again");
		await waitFor(async () => ingest.data(key) === await readText(file), 5_000, "second upload");

		// Each batch's offset is the byte offset of its first line in the file.
		const text = await readText(file);
		for (const body of ingest.bodies) {
			for (const stream of body.streams ?? []) {
				const bytes = stream.lines.map((line) => `${line}\n`).join("");
				expect(Buffer.from(text).subarray(stream.offset, stream.offset + Buffer.byteLength(bytes)).toString()).toBe(bytes);
				expect(stream).toMatchObject({ kind: "session", path: file });
			}
			expect(body.client).toMatchObject({ pikaVersion: expect.any(String), host: expect.any(String) });
		}
		expect(ingest.headers.every((headers) => headers["content-encoding"] === "gzip")).toBe(true);
		expect(JSON.parse(text.split("\n")[0]!)).toMatchObject({ type: "session", id: h.session.sessionId });
		expect(h.errors).toEqual([]);
	} finally { await h.shutdown(); }
}, 20_000);

it("recovers from a 409 gap by resending from the server's length", async () => {
	await workspace.enable(ingest.url);
	const h = await startSession({ workspace, extensions: [pikaExtension] });
	try {
		h.faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		const key = `session:${h.session.sessionId}`;
		const file = h.session.sessionFile!;
		await h.session.prompt("one");
		await waitFor(async () => ingest.data(key) === await readText(file), 5_000, "first upload");

		// The server loses everything after the header line.
		const stored = ingest.streams.get(key)!;
		stored.data = stored.data.subarray(0, stored.data.indexOf(0x0a) + 1);
		await h.session.prompt("two");
		await waitFor(async () => ingest.data(key) === await readText(file), 5_000, "upload after the gap");
		expect(ingest.gaps).toContain(key);
		expect(ingest.responses).toContain(409);
		expect(h.errors).toEqual([]);
	} finally { await h.shutdown(); }
}, 20_000);

it("keeps the spool and the cursor when a 200 is not an ingest answer, and delivers once the server answers", async () => {
	await workspace.enable(ingest.url);
	ingest.mode = "page";
	const spooled = async () => (await readdir(join(workspace.pikaDir, "spool", "requests")).catch(() => [])).filter((name) => !name.endsWith(".tmp"));
	const h = await startSession({ workspace, extensions: [pikaExtension] });
	try {
		h.faux.setResponses([fauxAssistantMessage("one")]);
		const key = `session:${h.session.sessionId}`;
		await h.session.prompt("one");
		await waitFor(() => /answered 200 without an ingest result/.test(currentUploader()?.status().lastError ?? ""), 5_000, "upload error");
		await waitFor(async () => (await spooled()).length === 1, 3_000, "spooled request");
		// The request is in at least one refused batch before the server recovers.
		const sent = ingest.responses.length;
		await waitFor(() => ingest.responses.length > sent, 5_000, "another refused batch");
		expect(ingest.responses.every((status) => status === 200)).toBe(true);
		expect(await spooled()).toHaveLength(1);
		const cursor = JSON.parse(await readFile(join(workspace.pikaDir, "streams", `${encodeURIComponent(key)}.json`), "utf8")) as { length: number };
		expect(cursor.length).toBe(0);

		ingest.mode = "ok";
		await waitFor(async () => ingest.data(key) === await readText(h.session.sessionFile!) && ingest.sessionRequests(h.session.sessionId).length === 1, 10_000, "delivery");
		await waitFor(async () => (await spooled()).length === 0, 2_000, "empty spool");
		expect(h.errors).toEqual([]);
	} finally { await h.shutdown(); }
}, 30_000);

it("stops a stream on a 409 conflict and reports it", async () => {
	await workspace.enable(ingest.url);
	const h = await startSession({ workspace, extensions: [pikaExtension] });
	try {
		h.faux.setResponses([fauxAssistantMessage("one")]);
		const key = `session:${h.session.sessionId}`;
		ingest.streams.set(key, { kind: "session", data: Buffer.from(`${"x".repeat(5000)}\n`) });
		await h.session.prompt("one");
		await waitFor(() => ingest.conflicts.includes(key), 5_000, "conflict");
		await waitFor(() => currentUploader()?.status().stoppedStreams.some((stream) => stream.key === key) ?? false, 2_000, "stopped stream");
		expect(currentUploader()!.status().stoppedStreams[0]!.reason).toMatch(/conflict/);
	} finally { await h.shutdown(); }
}, 20_000);

it("leaves no state behind for a session that never wrote a file", async () => {
	await workspace.enable(ingest.url);
	const h = await startSession({ workspace, extensions: [pikaExtension] });
	const key = `session:${h.session.sessionId}`;
	await h.shutdown();
	expect(existsSync(h.session.sessionFile!)).toBe(false);
	expect(existsSync(join(workspace.pikaDir, "streams", `${encodeURIComponent(key)}.json`))).toBe(false);
	expect(ingest.bodies).toEqual([]);
}, 10_000);

it("uploads only sessions started or resumed while enabled", async () => {
	const disabled = await startSession({ workspace, extensions: [pikaExtension] });
	let oldFile: string;
	let oldId: string;
	try {
		disabled.faux.setResponses([fauxAssistantMessage("before")]);
		await disabled.session.prompt("before enabling");
		oldFile = disabled.session.sessionFile!;
		oldId = disabled.session.sessionId;
	} finally { await disabled.shutdown(); }

	await workspace.enable(ingest.url);
	const fresh = await startSession({ workspace, extensions: [pikaExtension] });
	try {
		fresh.faux.setResponses([fauxAssistantMessage("after")]);
		await fresh.session.prompt("after enabling");
		const key = `session:${fresh.session.sessionId}`;
		await waitFor(async () => ingest.data(key) === await readText(fresh.session.sessionFile!), 5_000, "new session upload");
		expect(ingest.streams.has(`session:${oldId}`)).toBe(false);
	} finally { await fresh.shutdown(); }

	const resumed = await startSession({ workspace, extensions: [pikaExtension], sessionManager: SessionManager.open(oldFile, workspace.sessionDir) });
	try {
		expect(resumed.session.sessionId).toBe(oldId);
		await waitFor(async () => ingest.data(`session:${oldId}`) === await readText(oldFile), 5_000, "resumed session upload");
	} finally { await resumed.shutdown(); }
}, 30_000);

it.each([
	{ name: "a cwd prefix in the exclude list", setup: (w: Workspace, url: string) => w.enable(url, { exclude: [w.cwd] }) },
	{ name: "a glob in the exclude list", setup: (w: Workspace, url: string) => w.enable(url, { exclude: [`${w.root}/*`] }) },
	{ name: "PIKA_DISABLED=1", setup: async (w: Workspace, url: string) => { await w.enable(url); process.env.PIKA_DISABLED = "1"; } },
	{ name: "enabled: false", setup: (w: Workspace, url: string) => w.enable(url, { enabled: false }) },
])("uploads nothing with $name", async ({ setup }) => {
	await setup(workspace, ingest.url);
	const h = await startSession({ workspace, extensions: [pikaExtension] });
	try {
		h.faux.setResponses([fauxAssistantMessage("quiet")]);
		await h.session.prompt("hello");
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		expect(ingest.bodies).toEqual([]);
		expect(h.errors).toEqual([]);
	} finally { await h.shutdown(); delete process.env.PIKA_DISABLED; }
}, 20_000);

it("takes the server URL and token from the environment", async () => {
	process.env.PIKA_URL = ingest.url;
	process.env.PIKA_TOKEN = "test-token";
	const h = await startSession({ workspace, extensions: [pikaExtension] });
	try {
		h.faux.setResponses([fauxAssistantMessage("env")]);
		await h.session.prompt("hello");
		await waitFor(async () => ingest.data(`session:${h.session.sessionId}`) === await readText(h.session.sessionFile!), 5_000, "upload");
	} finally { await h.shutdown(); delete process.env.PIKA_URL; delete process.env.PIKA_TOKEN; }
}, 20_000);

it("reads no lines when the file ends before the expected end without a newline", async () => {
	// The file was truncated or replaced after its size was taken.
	const file = join(workspace.root, "short.jsonl");
	await writeFile(file, '{"type":"message"}\npartial');
	expect(await within(readLines(file, 0, 4096, 1024), 2_000)).toEqual(['{"type":"message"}']);
	expect(await within(readLines(file, 19, 4096, 1024), 2_000)).toEqual([]);
	expect(await within(readLines(file, 100, 4096, 1024), 2_000)).toEqual([]);
});

it("stops within a bounded time when a flush is stuck", async () => {
	const uploader = new Uploader({ url: ingest.url, token: TOKEN, dir: workspace.pikaDir });
	await uploader.ready;
	const build = vi.spyOn(uploader as unknown as { build: () => Promise<unknown> }, "build").mockImplementation(() => new Promise(() => {}));
	void uploader.flush();
	await waitFor(() => build.mock.calls.length > 0, 2_000, "a stuck flush");
	const started = Date.now();
	expect(await within(uploader.stop(), 5_000)).toBeUndefined();
	expect(Date.now() - started).toBeLessThan(2_000);
}, 10_000);

interface Internals {
	requests: Map<string, { record: SpooledRequest }>;
	blobs: Map<string, { size: number; text?: string }>;
	refs: Map<string, number>;
	spool: Promise<void>;
	flushing?: Promise<void>;
	post(body: Buffer): Promise<{ status: number; text: string }>;
	finish(record: SpooledRequest): Promise<void>;
}
const internals = (uploader: Uploader) => uploader as unknown as Internals;

/** The blocks the uploader has a text of, each with how many pending requests reference it. */
const uploaderBlobs = (uploader: Uploader) => {
	const { blobs, refs } = internals(uploader);
	return new Map([...blobs].map(([hash, blob]) => [hash, { ...blob, refs: refs.get(hash) }]));
};

const requestInput = (id: string, fidelity: RequestInput["fidelity"] = "payload"): RequestInput => ({
	id, sessionId: "s-reconcile", seq: 1, at: new Date().toISOString(), fidelity, provider: "p", api: "a", model: "m",
});

const spooledNames = async (subdir: "requests" | "blobs") =>
	(await readdir(join(workspace.pikaDir, "spool", subdir)).catch(() => [])).filter((name) => !name.endsWith(".tmp"));

it("reads intact spooled blocks and removes blocks whose contents do not match their names", async () => {
	const store = new Store(workspace.pikaDir);
	await store.init();
	for (const text of ["", "plain text", "こんにちは 🌍", "lone \ud800 and \udc00 surrogates"]) {
		const hash = sha256(text);
		await store.saveBlob(hash, text);
		const expected = Buffer.from(text, "utf8").toString("utf8");
		expect(await store.readBlob(hash)).toBe(expected);
		expect(sha256(expected)).toBe(hash);
		expect(await readFile(join(store.blobs, hash))).toEqual(Buffer.from(text, "utf8"));
	}
	for (const damaged of ["", "altered content"]) {
		const hash = sha256(`original ${damaged}`);
		const file = join(store.blobs, hash);
		await store.saveBlob(hash, damaged);
		expect(await store.readBlob(hash)).toBeUndefined();
		expect(existsSync(file)).toBe(false);
	}
	const missing = sha256("missing");
	expect(await store.readBlob(missing)).toBeUndefined();
	faults.set(`readFile ${join(store.blobs, missing)}`, "EIO");
	await expect(store.readBlob(missing)).rejects.toMatchObject({ code: "EIO" });
});

it("uploads intact block bytes including empty, non-ASCII, and lone surrogate text", async () => {
	const store = new Store(workspace.pikaDir);
	await store.init();
	const texts = ["", "plain text", "こんにちは 🌍", "lone \ud800 and \udc00 surrogates"];
	for (const [index, text] of texts.entries()) {
		const hash = sha256(text);
		await store.saveBlob(hash, text);
		await store.saveRequest({ ...requestInput(`valid-${index}`), skeleton: { text: { $pika: hash, $type: "string" } }, blocks: [hash] });
	}
	const uploader = new Uploader({ url: ingest.url, token: TOKEN, dir: workspace.pikaDir });
	try {
		await uploader.flush();
		for (const [index, text] of texts.entries()) {
			const expected = Buffer.from(text, "utf8");
			const hash = sha256(text);
			expect(Buffer.from(ingest.blobs.get(hash)!, "utf8")).toEqual(expected);
			expect(ingest.payload(`valid-${index}`)).toEqual({ text: expected.toString("utf8") });
		}
		expect(await spooledNames("requests")).toEqual([]);
	} finally { await uploader.stop(); }
});

it("uploads other sessions while finishing a request with a damaged block as incomplete", async () => {
	const healthy = await seedStream("healthy-corruption", "", entry(1));
	const store = new Store(workspace.pikaDir);
	const goodPayload = { messages: [{ role: "user", content: "healthy request" }] };
	const badPayload = { messages: [{ role: "user", content: "damaged request" }] };
	const good = splitPayload(goodPayload);
	const bad = splitPayload(badPayload);
	for (const [hash, text] of good.data) await store.saveBlob(hash, text);
	const [damagedHash] = bad.blocks as [string];
	await store.saveBlob(damagedHash, "damaged");
	await store.saveRequest({ ...requestInput("bad-request"), sessionId: "damaged-session", skeleton: bad.skeleton, blocks: bad.blocks });
	await store.saveRequest({ ...requestInput("good-request"), sessionId: "healthy-corruption", skeleton: good.skeleton, blocks: good.blocks });

	const uploader = new Uploader({ url: ingest.url, token: TOKEN, dir: workspace.pikaDir });
	try {
		await uploader.flush();
		expect(ingest.data(healthy.key)).toBe(entry(1));
		expect(ingest.payload("good-request")).toEqual(goodPayload);
		expect(ingest.requests.get("bad-request")).toMatchObject({ sessionId: "damaged-session", blocks: [damagedHash] });
		expect(ingest.blobs.has(damagedHash)).toBe(false);
		expect(ingest.requestReceipts.get("bad-request")).toBe(1);
		expect(await spooledNames("requests")).toEqual([]);
		expect(existsSync(join(store.blobs, damagedHash))).toBe(false);
		expect(uploader.status().lastError).toMatch(/cannot be sent; affected requests stay incomplete/);
		expect(ingest.responses).not.toContain(400);
	} finally { await uploader.stop(); }
}, 10_000);

it("snapshots requests before blobs in load() so a concurrently spooled request never loses its blocks", async () => {
	const payload = { model: "m", messages: [{ role: "user", content: "concurrent cross-process spool" }] };
	const split = splitPayload(payload);
	const [hash] = split.blocks as [string];
	const text = split.data.get(hash)!;
	const id = randomUUID();
	const record: SpooledRequest = { ...requestInput(id), skeleton: split.skeleton, blocks: split.blocks };

	const calls: string[] = [];
	const origLoadRequests = Store.prototype.loadRequests;
	const origListBlobs = Store.prototype.listBlobs;
	let injected = false;
	vi.spyOn(Store.prototype, "loadRequests").mockImplementation(async function (this: Store) {
		calls.push("loadRequests");
		if (!injected) {
			injected = true;
			// Simulate another process spooling blob -> request right as loadRequests runs.
			await this.saveBlob(hash, text);
			await this.saveRequest(record);
		}
		return origLoadRequests.call(this);
	});
	vi.spyOn(Store.prototype, "listBlobs").mockImplementation(async function (this: Store) {
		calls.push("listBlobs");
		return origListBlobs.call(this);
	});

	const uploader = new Uploader({ url: ingest.url, token: TOKEN, dir: workspace.pikaDir });
	try {
		await uploader.ready;
		expect(calls.indexOf("loadRequests")).toBeGreaterThanOrEqual(0);
		expect(calls.indexOf("listBlobs")).toBeGreaterThan(calls.indexOf("loadRequests"));
		expect(uploaderBlobs(uploader).get(hash)).toEqual({ size: Buffer.byteLength(text), refs: 1 });

		await uploader.flush();
		expect(ingest.payload(id)).toEqual(payload);
		expect(uploaderBlobs(uploader).size).toBe(0);
		expect(await spooledNames("requests")).toEqual([]);
		expect(await spooledNames("blobs")).toEqual([]);
		expect(uploader.status().lastError).toBeUndefined();
	} finally { await uploader.stop(); }
}, 10_000);

it("reconciles this.blobs in reload() when another process replaces a held request with different blocks", async () => {
	const offline = await new MockIngest().reserve();
	const otherOwner = { pid: 1, machine: "other-machine" };
	const writer = new Uploader({ url: offline.url, token: TOKEN, dir: workspace.pikaDir, owner: otherOwner });
	try {
		const id = randomUUID();
		const sharedId = randomUUID();
		const ctxMsg = { role: "user", content: "initial context block" };
		const sharedMsg = { role: "user", content: "shared payload block" };
		const uniqueMsg = { role: "assistant", content: "brand-new payload block" };
		const ctxPayload = { messages: [ctxMsg] };
		const sharedPayload = { model: "m", messages: [sharedMsg] };
		const payPayload = { model: "m", messages: [sharedMsg, uniqueMsg] };
		const [hCtx] = splitPayload(ctxPayload).blocks as [string];
		const [hShared, hUnique] = splitPayload(payPayload).blocks as [string, string];

		await writer.enqueueRequest(requestInput(id, "context"), { value: ctxPayload }, { awaiting: true });
		// A second held request in the same spool shares hShared so reload() must increment its refs,
		// while hUnique only appears on disk when the first request is replaced.
		await writer.enqueueRequest(requestInput(sharedId, "payload"), { value: sharedPayload }, { awaiting: true });

		const b = new Uploader({ url: ingest.url, token: TOKEN, dir: workspace.pikaDir });
		try {
			await b.ready;
			await b.flush();
			expect(ingest.requests.size).toBe(0);
			expect(uploaderBlobs(b).get(hCtx)).toMatchObject({ refs: 1 });
			expect(uploaderBlobs(b).get(hShared)).toMatchObject({ refs: 1 });
			expect(uploaderBlobs(b).has(hUnique)).toBe(false);

			// Writer replaces context with payload (hCtx -> [hShared, hUnique]) and completes only the first request.
			await writer.enqueueRequest(requestInput(id, "payload"), { value: payPayload }, { awaiting: true });
			await writer.completeRequest(id, { assistant: { timestamp: 99 } });

			await b.flush();
			expect(ingest.requests.get(id)).toMatchObject({ fidelity: "payload", assistant: { timestamp: 99 } });
			expect(ingest.payload(id)).toEqual(payPayload);
			// hCtx was dropped on reload; hUnique was uploaded and cleaned up; hShared still has 1 ref for sharedId.
			expect(uploaderBlobs(b).has(hCtx)).toBe(false);
			expect(uploaderBlobs(b).has(hUnique)).toBe(false);
			expect(uploaderBlobs(b).get(hShared)).toMatchObject({ refs: 1 });
			expect(await spooledNames("blobs")).toEqual([hShared]);
			expect(b.status().lastError).toBeUndefined();

			// Completing the second request uploads cleanly and drains the remaining block.
			await writer.completeRequest(sharedId, { assistant: { timestamp: 100 } });
			await b.flush();
			expect(ingest.payload(sharedId)).toEqual(sharedPayload);
			expect(uploaderBlobs(b).size).toBe(0);
			expect(await spooledNames("requests")).toEqual([]);
			expect(await spooledNames("blobs")).toEqual([]);
			expect(b.status().lastError).toBeUndefined();
		} finally { await b.stop(); }
	} finally { await writer.stop(); }
}, 15_000);

it("reconciles this.blobs in reload() when a request's block appears on disk after load()", async () => {
	const store = new Store(workspace.pikaDir);
	await store.init();
	const payload = { model: "m", messages: [{ role: "user", content: "late-arriving blob" }] };
	const split = splitPayload(payload);
	const [hash] = split.blocks as [string];
	const text = split.data.get(hash)!;
	const id = randomUUID();
	const heldRecord: SpooledRequest = {
		...requestInput(id), skeleton: split.skeleton, blocks: split.blocks,
		awaiting: { pid: 1, owner: "remote", machine: "other-machine" },
	};
	// Only the request file exists when the uploader loads (e.g., another process had the block in memory).
	await store.saveRequest(heldRecord);

	const uploader = new Uploader({ url: ingest.url, token: TOKEN, dir: workspace.pikaDir });
	try {
		await uploader.ready;
		await uploader.flush();
		expect(uploaderBlobs(uploader).has(hash)).toBe(false);
		expect(ingest.requests.has(id)).toBe(false);

		// Another process persists the block and releases the request.
		await store.saveBlob(hash, text);
		const { awaiting: _, ...released } = heldRecord;
		await store.saveRequest(released);

		await uploader.flush();
		expect(ingest.payload(id)).toEqual(payload);
		expect(uploaderBlobs(uploader).size).toBe(0);
		expect(await spooledNames("requests")).toEqual([]);
		expect(await spooledNames("blobs")).toEqual([]);
		expect(uploader.status().lastError).toBeUndefined();
	} finally { await uploader.stop(); }
}, 10_000);

it("reconciles this.blobs in accepted() when a missing block appears on disk before the response is handled", async () => {
	const store = new Store(workspace.pikaDir);
	await store.init();
	const payload = { model: "m", messages: [{ role: "user", content: "blob written before accepted" }] };
	const split = splitPayload(payload);
	const [hash] = split.blocks as [string];
	const text = split.data.get(hash)!;
	const id = randomUUID();
	await store.saveRequest({ ...requestInput(id), skeleton: split.skeleton, blocks: split.blocks });

	const uploader = new Uploader({ url: ingest.url, token: TOKEN, dir: workspace.pikaDir });
	try {
		await uploader.ready;
		expect(uploaderBlobs(uploader).has(hash)).toBe(false);

		// Write the blob to disk after the first batch is posted (server returns missingBlobs) and before accepted() runs.
		const origPost = (uploader as unknown as { post: (body: Buffer) => Promise<{ status: number; text: string }> }).post.bind(uploader);
		let wrote = false;
		vi.spyOn(uploader as unknown as { post: (body: Buffer) => Promise<{ status: number; text: string }> }, "post").mockImplementation(async (body) => {
			const response = await origPost(body);
			if (!wrote) {
				wrote = true;
				await store.saveBlob(hash, text);
			}
			return response;
		});

		await uploader.flush();
		expect(ingest.requestReceipts.get(id)).toBe(2);
		expect(ingest.payload(id)).toEqual(payload);
		expect(uploaderBlobs(uploader).size).toBe(0);
		expect(await spooledNames("requests")).toEqual([]);
		expect(await spooledNames("blobs")).toEqual([]);
		expect(uploader.status().lastError).toBeUndefined();
	} finally { await uploader.stop(); }
}, 10_000);

it("does not drop a replaced request or corrupt blob refs when accepted() handles an earlier in-flight version", async () => {
	const uploader = new Uploader({ url: ingest.url, token: TOKEN, dir: workspace.pikaDir });
	try {
		await uploader.ready;
		const id = randomUUID();
		const oldPayload = { model: "m", messages: [{ role: "user", content: "in-flight old payload" }] };
		const newPayload = { model: "m", messages: [{ role: "user", content: "replacement payload" }] };
		const [hNew] = splitPayload(newPayload).blocks as [string];

		const origPost = (uploader as unknown as { post: (body: Buffer) => Promise<{ status: number; text: string }> }).post.bind(uploader);
		let replaced = false;
		vi.spyOn(uploader as unknown as { post: (body: Buffer) => Promise<{ status: number; text: string }> }, "post").mockImplementation(async (body) => {
			const response = await origPost(body);
			if (!replaced) {
				replaced = true;
				await uploader.enqueueRequest(requestInput(id, "payload"), { value: newPayload });
			}
			return response;
		});

		await uploader.enqueueRequest(requestInput(id, "context"), { value: oldPayload });
		await uploader.flush();
		await waitFor(() => ingest.requestReceipts.get(id) === 2, 5_000, "replacement uploaded");
		await uploader.flush();
		expect(ingest.bodies.flatMap((body) => body.requests ?? []).map((request) => request.fidelity)).toEqual(["context", "payload"]);
		expect(ingest.blobs.has(hNew)).toBe(true);
		expect(uploaderBlobs(uploader).has(hNew)).toBe(false);
		expect(uploaderBlobs(uploader).size).toBe(0);
		expect(await spooledNames("requests")).toEqual([]);
		expect(await spooledNames("blobs")).toEqual([]);
		expect(uploader.status().lastError).toBeUndefined();
	} finally { await uploader.stop(); }
}, 10_000);

it("counts the blocks of a new request without visiting those of the requests already pending", async () => {
	const uploader = new Uploader({ url: ingest.url, token: TOKEN, dir: workspace.pikaDir });
	const messages = (...contents: string[]) => ({ value: { model: "m", messages: contents.map((content) => ({ role: "user", content })) } });
	try {
		for (let index = 0; index < 8; index++) await uploader.enqueueRequest(requestInput(`pending-${index}`), messages(`pending ${index}`), { awaiting: true });
		let visits = 0;
		for (const { record } of internals(uploader).requests.values()) {
			record.blocks = new Proxy(record.blocks, { get: (target, property, receiver) => { visits++; return Reflect.get(target, property, receiver) as unknown; } });
			expect([...record.blocks]).toHaveLength(1);
		}
		expect(visits).toBeGreaterThan(0);
		visits = 0;
		await uploader.enqueueRequest(requestInput("new"), messages("a", "b", "c"), { awaiting: true });
		expect(visits).toBe(0);
		expect([...uploaderBlobs(uploader).values()].map(({ refs }) => refs)).toEqual(Array(11).fill(1));
	} finally { await uploader.stop(); }
});

it.each([
	{ op: "saveBlob" as const, call: 2 },
	{ op: "saveRequest" as const, call: 1 },
])("leaves the block counts as they were when $op fails for a replacement, which then goes out on the next try", async ({ op, call }) => {
	const uploader = new Uploader({ url: ingest.url, token: TOKEN, dir: workspace.pikaDir });
	const shared = { role: "user", content: "shared" };
	const replacement = { model: "m", messages: [shared, { role: "user", content: "new a" }, { role: "user", content: "new b" }] };
	const id = randomUUID();
	try {
		await uploader.enqueueRequest(requestInput(id, "context"), { value: { messages: [shared, { role: "user", content: "old" }] } }, { awaiting: true });
		const before = uploaderBlobs(uploader);
		expect(before.size).toBe(2);

		const original = Store.prototype[op] as (...args: unknown[]) => Promise<unknown>;
		let calls = 0;
		const spy = vi.spyOn(Store.prototype as unknown as Record<string, typeof original>, op).mockImplementation(async function (this: Store, ...args) {
			if (++calls === call) throw Object.assign(new Error("EIO: write"), { code: "EIO" });
			return await original.apply(this, args);
		});
		await uploader.enqueueRequest(requestInput(id), { value: replacement }, { awaiting: true });
		expect(uploader.status().lastError).toMatch(/EIO/);
		expect(uploaderBlobs(uploader)).toEqual(before);
		expect([...internals(uploader).refs.keys()].sort()).toEqual([...before.keys()].sort());

		spy.mockRestore();
		await uploader.enqueueRequest(requestInput(id), { value: replacement }, { awaiting: true });
		await uploader.completeRequest(id);
		await uploader.flush();
		expect(ingest.payload(id)).toEqual(replacement);
		expect(internals(uploader).refs.size).toBe(0);
		expect(await spooledNames("requests")).toEqual([]);
		expect(await spooledNames("blobs")).toEqual([]);
	} finally { await uploader.stop(); }
});

it("keeps the file and blocks of a replacement that is being spooled when the request it replaces is acknowledged", async () => {
	const uploader = new Uploader({ url: ingest.url, token: TOKEN, dir: workspace.pikaDir });
	const target = internals(uploader);
	const shared = { role: "user", content: "shared" };
	const replacement = { model: "m", messages: [shared, { role: "user", content: "new" }] };
	const id = randomUUID();
	try {
		await uploader.enqueueRequest(requestInput(id, "context"), { value: { messages: [shared, { role: "user", content: "old" }] } });

		// The replacement's file is written when the answer arrives; its spooling ends once the uploader finishes the old one.
		let finishing!: () => void;
		const finished = new Promise<void>((resolve) => { finishing = resolve; });
		const { saveRequest } = Store.prototype;
		const save = vi.spyOn(Store.prototype, "saveRequest").mockImplementation(async function (this: Store, record) {
			const bytes = await saveRequest.call(this, record);
			await finished;
			return bytes;
		});
		const finish = target.finish.bind(uploader);
		vi.spyOn(target, "finish").mockImplementation((record) => { const done = finish(record); finishing(); return done; });
		const post = target.post.bind(uploader);
		vi.spyOn(target, "post").mockImplementationOnce(async (body) => {
			const response = await post(body);
			void uploader.enqueueRequest(requestInput(id), { value: replacement }, { awaiting: true });
			await waitFor(async () => (await readText(join(workspace.pikaDir, "spool", "requests", `${id}.json`))).includes("payload"), 5_000, "the replacement's file");
			return response;
		});
		await uploader.flush();
		await target.spool;
		expect(save).toHaveBeenCalledTimes(1);
		expect(await spooledNames("requests")).toEqual([`${id}.json`]);
		expect((await spooledNames("blobs")).sort()).toEqual([...splitPayload(replacement).blocks].sort());

		await uploader.completeRequest(id);
		await uploader.flush();
		expect(ingest.requestReceipts.get(id)).toBe(2);
		for (const hash of splitPayload(replacement).blocks) expect(ingest.blobs.has(hash)).toBe(true);
		expect(target.refs.size).toBe(0);
		expect(await spooledNames("requests")).toEqual([]);
		expect(await spooledNames("blobs")).toEqual([]);
	} finally { await uploader.stop(); }
});

const entry = (n: number) => `${JSON.stringify({ type: "message", n })}\n`;
const cursorPath = (key: string, sub = "") => join(workspace.pikaDir, "streams", sub, `${encodeURIComponent(key)}.json`);
const cursorLength = async (key: string, sub?: string) => (JSON.parse(await readText(cursorPath(key, sub))) as { length: number }).length;

/** Leaves a closed stream as an earlier process would, its cursor at `acked`, which the server holds. */
async function seedStream(name: string, acked: string, written: string, meta?: Record<string, unknown>): Promise<{ key: string; path: string }> {
	const kind = meta ? "herder-journal" : "session";
	const stream = { key: `${meta ? "herder" : "session"}:${name}`, path: join(workspace.root, `${name}.jsonl`) };
	await writeFile(stream.path, written);
	if (acked) ingest.streams.set(stream.key, { kind, data: Buffer.from(acked) });
	const store = new Store(workspace.pikaDir);
	await store.init();
	await store.saveStream({ ...stream, kind, ...(meta ? { meta } : {}), length: Buffer.byteLength(acked), updatedAt: new Date().toISOString() });
	return stream;
}

/** An uploader whose timers fire only through `advance`; files and the server stay real. */
async function clockedUploader() {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
	const uploader = new Uploader({ url: ingest.url, token: TOKEN, dir: workspace.pikaDir });
	await uploader.ready;
	const flush = vi.spyOn(uploader, "flush");
	/** Moves the clock on, waits for a flush that started, and tells how many did. */
	const advance = async (ms: number) => {
		const before = flush.mock.calls.length;
		await vi.advanceTimersByTimeAsync(ms);
		await internals(uploader).flushing;
		return flush.mock.calls.length - before;
	};
	return { uploader, advance };
}

it.each([
	{ what: "inspecting the file", call: "stat", acked: "" },
	{ what: "inspecting the file", call: "stat", acked: entry(1) },
	{ what: "reading the file", call: "open", acked: entry(1) },
	{ what: "reading the cursor", call: "readFile", acked: entry(1) },
])("keeps a closed cursor when $what fails, sends the other sessions, and resumes by itself from the acknowledged offset (acknowledged: $acked)", async ({ call, acked }) => {
	const flaky = await seedStream("flaky", acked, entry(1) + entry(2));
	const healthy = await seedStream("healthy", "", entry(1));
	const { uploader, advance } = await clockedUploader();
	try {
		faults.set(`${call} ${call === "readFile" ? cursorPath(flaky.key) : flaky.path}`, "EIO");
		await uploader.flush();
		expect(ingest.data(healthy.key)).toBe(entry(1));
		expect(ingest.data(flaky.key) ?? "").toBe(acked);
		expect(uploader.status().lastError).toMatch(/session:flaky: EIO/);
		faults.clear();
		expect(await cursorLength(flaky.key)).toBe(Buffer.byteLength(acked));

		await advance(500);
		expect(ingest.data(flaky.key)).toBe(entry(1) + entry(2));
		expect(ingest.bodies.at(-1)!.streams).toMatchObject([{ key: flaky.key, offset: Buffer.byteLength(acked) }]);
		expect(existsSync(cursorPath(flaky.key))).toBe(false);
		expect(await cursorLength(flaky.key, "done")).toBe(Buffer.byteLength(entry(1) + entry(2)));
	} finally { await uploader.stop(); }
});

it("retries an unreadable session with growing delays until stop(), without delaying an open one", async () => {
	const broken = await seedStream("broken", "", entry(1));
	const healthy = { key: "session:healthy", kind: "session" as const, path: join(workspace.root, "healthy.jsonl") };
	const { uploader, advance } = await clockedUploader();
	try {
		faults.set(`stat ${broken.path}`, "EACCES");
		await advance(0);
		for (const delay of [500, 1_000, 2_000, 4_000]) {
			expect(await advance(delay - 1)).toBe(0);
			expect(await advance(1)).toBe(1);
		}
		await uploader.openStream(healthy);
		await advance(200);
		await writeFile(healthy.path, entry(1));
		// The idle scan looks at an open session every second; the broken one is due only 16 s after its last failure.
		await advance(1_000);
		await vi.waitFor(() => expect(ingest.data(healthy.key)).toBe(entry(1)), { interval: 10 });

		await uploader.stop();
		expect(await advance(120_000)).toBe(0);
		expect(await cursorLength(broken.key)).toBe(0);
	} finally { await uploader.stop(); }
});

it("does not cut the backoff from a refusing server short for an unreadable session", async () => {
	const broken = await seedStream("broken", "", entry(1));
	const healthy = await seedStream("healthy", "", entry(1));
	ingest.mode = "fail";
	const { uploader, advance } = await clockedUploader();
	try {
		faults.set(`stat ${broken.path}`, "EIO");
		await advance(0);
		for (const delay of [500, 1_000, 2_000]) {
			uploader.poke(0);
			expect(await advance(delay - 1)).toBe(0);
			expect(await advance(1)).toBe(1);
		}
		expect(ingest.responses).toEqual([503, 503, 503, 503]);
		ingest.mode = "ok";
		await advance(4_000);
		expect(ingest.data(healthy.key)).toBe(entry(1));
	} finally { await uploader.stop(); }
});

it("loads the other cursors when one cannot be read at startup, and leaves that one for the next start", async () => {
	const unreadable = await seedStream("unreadable", "", entry(1));
	const healthy = await seedStream("healthy", "", entry(1));
	// As for a file another user owns.
	faults.set(`chmod ${cursorPath(unreadable.key)}`, "EPERM").set(`readFile ${cursorPath(unreadable.key)}`, "EACCES");
	const first = new Uploader({ url: ingest.url, token: TOKEN, dir: workspace.pikaDir });
	try {
		await first.flush();
		expect(first.status().lastError).toMatch(/loading a cursor: EACCES.*unreadable/);
		expect([...ingest.streams.keys()]).toEqual([healthy.key]);
	} finally { await first.stop(); }

	faults.clear();
	const next = new Uploader({ url: ingest.url, token: TOKEN, dir: workspace.pikaDir });
	try {
		await next.flush();
		expect(ingest.data(unreadable.key)).toBe(entry(1));
	} finally { await next.stop(); }
});

it("keeps a Herder run whose goal cannot be read from being archived, and sends the goal once it can", async () => {
	const goalPath = join(workspace.root, "goal.md");
	await writeFile(goalPath, "goal");
	const run = await seedStream("run-1", "", entry(1), { runId: "run-1", goalPath, planPath: join(workspace.root, "no-plan.md") });
	const { uploader, advance } = await clockedUploader();
	try {
		faults.set(`readFile ${goalPath}`, "EIO");
		await uploader.flush();
		expect(ingest.data(run.key)).toBe(entry(1));
		expect(uploader.status().lastError).toMatch(/herder:run-1: EIO/);
		expect(await cursorLength(run.key)).toBe(Buffer.byteLength(entry(1)));

		faults.clear();
		await advance(500);
		expect([...ingest.documents.values()].map(({ key, content }) => [key, content])).toEqual([["herder:run-1:goal.md", "goal"]]);
		expect(existsSync(cursorPath(run.key))).toBe(false);
		expect(existsSync(cursorPath(run.key, "done"))).toBe(true);
	} finally { await uploader.stop(); }
});

it("stops although reading a run's goal never returns", async () => {
	const goalPath = join(workspace.root, "goal.md");
	await seedStream("run-1", "", entry(1), { runId: "run-1", goalPath });
	const { uploader } = await clockedUploader();
	faults.set(`readFile ${goalPath}`, "hang");
	void uploader.flush();
	await vi.waitFor(() => expect(faults.get(`readFile ${goalPath}`)).toBe("hung"));
	let stopped = false;
	const stopping = uploader.stop().then(() => { stopped = true; });
	await vi.advanceTimersByTimeAsync(999);
	expect(stopped).toBe(false);
	await vi.advanceTimersByTimeAsync(1);
	await stopping;
	expect(ingest.bodies).toEqual([]);
});
