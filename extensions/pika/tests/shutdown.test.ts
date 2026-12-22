import { readdir, stat, utimes, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import pikaExtension from "../index.ts";
import { deviceKeyHooks } from "../device-key.ts";
import { MAX_ACKED, Store } from "../store.ts";
import { machineSource, Uploader } from "../uploader.ts";
import { MockIngest, TOKEN } from "./support/ingest-server.ts";
import { startSession, waitFor, Workspace } from "./support/runtime.ts";

/** The mocked `mkdir` returns for `held` only once `opened` resolves, though it has made the directory. */
const fs = vi.hoisted(() => ({ held: undefined as string | undefined, opened: Promise.resolve() }));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		mkdir: (async (path, options) => {
			const made = await actual.mkdir(path, options);
			if (path === fs.held) await fs.opened;
			return made;
		}) as typeof actual.mkdir,
	};
});

let workspace: Workspace;
let ingest: MockIngest;
beforeEach(async () => { workspace = await Workspace.create(); ingest = await new MockIngest().start(); });
afterEach(async () => { fs.held = undefined; vi.restoreAllMocks(); await ingest.stop(); await workspace.cleanup(); });

/** Holds every bind before its key write, at the machine fingerprint, until `open()`; `calls` counts the binds that got there. */
function holdMachine(): { calls: number; open: () => void } {
	let release!: () => void;
	const opened = new Promise<void>((resolve) => { release = resolve; });
	const gate = { calls: 0, open: () => release() };
	deviceKeyHooks.machine = async () => { gate.calls++; await opened; return machineSource(); };
	return gate;
}

const listing = async () => (await readdir(workspace.pikaDir, { recursive: true }).catch(() => [])).sort();
const keyFiles = (names: string[]) => names.filter((name) => basename(name) === "device-key.json" || name.endsWith(".tmp"));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Everything in the pika dir with what any write to it changes. */
const snapshot = async () => Promise.all((await listing()).map(async (name) => {
	const { ino, size, ctimeMs } = await stat(join(workspace.pikaDir, name));
	return { name, ino, size, ctimeMs };
}));
const startUploader = () => new Uploader({ url: ingest.url, token: TOKEN, dir: workspace.pikaDir });

function latch(): { opened: Promise<void>; open: () => void } {
	let open!: () => void;
	const opened = new Promise<void>((resolve) => { open = resolve; });
	return { opened, open };
}

/** Holds every call of a store method until `opened` resolves. */
function holdStore(method: "init" | "loadAcked" | "rewriteAcked", opened: Promise<void>) {
	const original = Store.prototype[method] as (...args: unknown[]) => Promise<unknown>;
	return vi.spyOn(Store.prototype as unknown as Record<string, typeof original>, method).mockImplementation(async function (this: Store, ...args) {
		await opened;
		return original.apply(this, args);
	});
}

it("waits at the last session's shutdown for the bind it aborts, which writes no key file", async () => {
	const gate = holdMachine();
	await workspace.enable(ingest.url);
	const h = await startSession({ workspace, extensions: [pikaExtension] });
	try {
		await waitFor(() => gate.calls === 1, 5_000, "the bind");
		const shutdown = h.shutdown();
		setTimeout(gate.open, 50);
		await shutdown;
		const after = await listing();
		await sleep(500);
		expect(await listing()).toEqual(after);
		expect(keyFiles(after)).toEqual([]);
		expect(h.errors).toEqual([]);
	} finally {
		gate.open();
		await h.shutdown();
		delete deviceKeyHooks.machine;
	}
}, 10_000);

it("ends the last session's shutdown within a second while a bind waits, never writes its key, and binds again in a later session", async () => {
	let gate = holdMachine();
	await workspace.enable(ingest.url);
	const h = await startSession({ workspace, extensions: [pikaExtension] });
	let later: Awaited<ReturnType<typeof startSession>> | undefined;
	try {
		await waitFor(() => gate.calls === 1, 5_000, "the bind");
		const started = Date.now();
		await h.shutdown();
		expect(Date.now() - started).toBeLessThan(1_500);
		gate.open();
		await sleep(1_000);
		expect(keyFiles(await listing())).toEqual([]);
		expect(ingest.binds).toEqual([]);

		gate = holdMachine();
		later = await startSession({ workspace, extensions: [pikaExtension] });
		await waitFor(() => gate.calls === 1, 5_000, "the bind in the later session");
		gate.open();
		await waitFor(async () => (await listing()).includes("device-key.json"), 5_000, "the key file");
		await waitFor(() => ingest.binds.length === 1, 5_000, "the bind request");
		expect(h.errors).toEqual([]);
		expect(later.errors).toEqual([]);
	} finally {
		gate.open();
		await h.shutdown();
		await later?.shutdown();
		delete deviceKeyHooks.machine;
	}
}, 15_000);

it("waits at a stop for the write that a starting uploader has begun", async () => {
	const { opened, open } = latch();
	const rewrite = holdStore("rewriteAcked", opened);
	const uploader = startUploader();
	try {
		await waitFor(() => rewrite.mock.calls.length === 1, 5_000, "the acknowledgement log's write");
		const stopping = uploader.stop();
		setTimeout(open, 50);
		await stopping;
		const after = await snapshot();
		expect(after.map(({ name }) => name)).toContain("acked.log");
		await uploader.ready;
		expect(await snapshot()).toEqual(after);
		expect(uploader.status().lastError).toBeUndefined();
	} finally { open(); }
});

it("makes no more directories once a stop has given up on a slow start", async () => {
	const { opened, open } = latch();
	const uploader = startUploader();
	Object.assign(fs, { held: uploader.store.requests, opened });
	try {
		await waitFor(async () => (await listing()).includes("spool/requests"), 5_000, "the first spool directory");
		const started = Date.now();
		await uploader.stop();
		expect(Date.now() - started).toBeLessThan(2_000);
		const after = await snapshot();
		open();
		await uploader.ready;
		expect(await snapshot()).toEqual(after);
		expect(after.map(({ name }) => name)).toEqual(["spool", "spool/requests", "streams", "streams/done"]);
		expect(uploader.status().lastError).toBeUndefined();
	} finally { open(); }
});

it("changes no saved state once a stop has given up on a slow start", async () => {
	// Loading would shorten the log, name the documents' server in the cursor, and delete the orphaned block.
	const store = new Store(workspace.pikaDir);
	await store.init();
	await store.rewriteAcked(ingest.url, Array.from({ length: 2 * MAX_ACKED + 1 }, () => "a".repeat(64)));
	await store.saveStream({ key: "herder:run", kind: "herder-journal", path: join(workspace.root, "journal"), length: 0, docs: {}, updatedAt: new Date().toISOString() });
	const orphan = join(store.blobs, "b".repeat(64));
	await writeFile(orphan, "orphan", { mode: 0o600 });
	await utimes(orphan, 0, 0);

	const { opened, open } = latch();
	const load = holdStore("loadAcked", opened);
	const uploader = startUploader();
	try {
		await waitFor(() => load.mock.calls.length === 1, 5_000, "the acknowledgement log's read");
		const started = Date.now();
		await uploader.stop();
		expect(Date.now() - started).toBeLessThan(2_000);
		const after = await snapshot();
		open();
		await uploader.ready;
		expect(await snapshot()).toEqual(after);
		expect(uploader.status().lastError).toBeUndefined();
	} finally { open(); }
});

it("still saves what was queued on a starting uploader before its stop", async () => {
	const { opened, open } = latch();
	const init = holdStore("init", opened);
	const uploader = startUploader();
	try {
		await waitFor(() => init.mock.calls.length === 1, 5_000, "the uploader to start");
		void uploader.openStream({ key: "session:queued", kind: "session", path: join(workspace.root, "session.jsonl") });
		const stopping = uploader.stop();
		setTimeout(open, 50);
		await stopping;
		expect(await uploader.store.loadStream("session:queued")).toMatchObject({ key: "session:queued", length: 0 });
		expect(uploader.status().lastError).toBeUndefined();
	} finally { open(); }
});
