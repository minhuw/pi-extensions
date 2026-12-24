import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { open, readFile, stat } from "node:fs/promises";
import { request as httpRequest, type ClientRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { hostname } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { processStart } from "../process-start.ts";
import { sha256, splitPayload } from "./blocks.ts";
import { MAX_ACKED, missing, Store, type HoldRecord, type RequestRecord, type SpooledRequest, type StreamKind, type StreamState } from "./store.ts";

/** Test seam: held-request tests fingerprint the current and child processes directly. */
export { processStart };

export const PIKA_VERSION = "0.4.0";
/** Uncompressed batch body limit; the server accepts 32 MiB by default. */
const MAX_BATCH_BYTES = 8 * 1024 * 1024 - 64 * 1024;
const MIN_BATCH_BYTES = 256 * 1024;
/** Consecutive accepted batches required before a reduced batch budget grows by one step. */
const BUDGET_RECOVERY_STREAK = 10;
/** Additive increase to a reduced batch budget after each recovery streak. */
const BUDGET_RECOVERY_STEP = 1024 * 1024;
const BATCH_OVERHEAD = 512;
const STREAM_OVERHEAD = 256;
const BLOB_OVERHEAD = 90;
/** 413s for a batch of one item before that item is parked. */
const MAX_TOO_LARGE = 3;
/** Batches in which the server still reports a request's resent blocks missing before the client gives up on them. */
const MAX_MISSING_ROUNDS = 3;
const MAX_BACKOFF_MS = 60_000;
const FIRST_BACKOFF_MS = 500;
const REQUEST_TIMEOUT_MS = 30_000;
const POKE_DELAY_MS = 200;
const SCAN_INTERVAL_MS = 1_000;
const MAX_GAP_RETRIES = 3;
const STOP_WAIT_MS = 1_000;
/** Unreferenced spooled blobs younger than this may belong to a request another process is spooling. */
const ORPHAN_BLOB_AGE_MS = 60_000;
/** How long a verdict on whether the process holding a request or stream is alive stands before an idle uploader checks it again. */
const HELD_CHECK_MS = 5_000;
/**
 * A held request whose process cannot be verified from here, because it ran on another machine or
 * has no start time to rule out a reused pid, is uploaded as it is after this. A stream such a
 * process has open is taken over this long after its last update.
 */
const MAX_UNVERIFIED_HOLD_MS = 6 * 60 * 60 * 1000;
/** Start times `processStart` reports: epoch seconds, or Linux's boot id and clock ticks. Earlier versions stored a localized date. */
const COMPARABLE_START = /^(?:\d+|[0-9a-f-]*:\d+)$/;
const HASH = /^[0-9a-f]{64}$/;

const gzipAsync = promisify(gzip);
const execFileAsync = promisify(execFile);
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export interface UploaderOptions {
	url: string;
	token: string;
	/** `<agentDir>/pika` */
	dir: string;
	piVersion?: string;
	/** This process as recorded in the requests and streams it holds; tests substitute another one. */
	owner?: OwnerProcess;
}

/** A process that holds requests and streams: its pid, machine, and start time as `processStart` reports it, when known. */
type OwnerProcess = Omit<HoldRecord, "owner">;

interface UploaderStatus {
	url: string;
	queuedItems: number;
	queuedBytes: number;
	/** Items the server refused as too large; they stay in `dir` and are not retried. */
	parked: { items: number; bytes: number; dir: string };
	lastSuccess?: string;
	lastError?: string;
	halted?: string;
	stoppedStreams: { key: string; reason: string }[];
}

interface StreamDescriptor {
	key: string;
	kind: StreamKind;
	path: string;
	meta?: Record<string, unknown>;
}

export type RequestInput = Omit<RequestRecord, "skeleton" | "blocks">;
/** What the assistant message adds to a spooled request. */
export type RequestCompletion = Pick<RequestRecord, "assistant" | "timing" | "provider" | "api" | "model">;
/** The payload as JSON text taken in the handler, or a value serialized later on the spool queue. */
type PayloadSource = { json: string } | { value: unknown };

interface Stream {
	state: StreamState;
	open: number;
	size?: number;
	gapRetries: number;
	/** The run's goal and plan are to be read, once no other live process holds the stream. */
	documentsDue: boolean;
}

interface PendingDocument {
	key: string;
	kind: "herder-goal" | "herder-plan";
	runId: string;
	content: string;
	sha256: string;
	streamKey: string;
}

interface PendingRequest {
	/** The version last read or written; other processes may since have completed or removed the file. */
	record: SpooledRequest;
	bytes: number;
	missingRounds: number;
}

/** A block referenced by pending requests: on disk in `spool/blobs/`, or in memory (`text`) when already acknowledged. */
interface SpooledBlob {
	size: number;
	text?: string;
}

/** One unit of a batch; the unit that is parked after repeated 413s. */
type Item =
	| { kind: "line"; key: string; offset: number }
	| { kind: "blob"; hash: string }
	| { kind: "request"; id: string }
	| { kind: "document"; key: string };

interface Batch {
	streams: { key: string; kind: StreamKind; offset: number; lines: string[]; path: string; meta?: Record<string, unknown> }[];
	ends: Map<string, number>;
	documents: PendingDocument[];
	blobs: { hash: string; data: string }[];
	requests: SpooledRequest[];
	units: number;
	first?: Item;
}

type Outcome = "progress" | "retry" | "stop";
/** What can be told from here about the process holding a request or stream; `unverified` holds are capped by age. */
type Holder = "alive" | "dead" | "unverified";

/**
 * Test seam: upload tests check line reads against truncated files directly.
 * The complete lines between `offset` and `end`, or none when the file ends before a newline.
 */
export async function readLines(path: string, offset: number, end: number, maxBytes: number): Promise<string[]> {
	const handle = await open(path, "r");
	try {
		let want = Math.max(1, Math.min(end - offset, maxBytes));
		for (;;) {
			const buffer = Buffer.alloc(want);
			const { bytesRead } = await handle.read(buffer, 0, want, offset);
			const chunk = buffer.subarray(0, bytesRead);
			const last = chunk.lastIndexOf(0x0a);
			if (last >= 0) return chunk.subarray(0, last).toString("utf8").split("\n");
			// Only a partial line so far, or the file shrank after `end` was taken.
			if (bytesRead < want || offset + bytesRead >= end) return [];
			want = Math.min(end - offset, want * 2);
		}
	} finally {
		await handle.close();
	}
}

/** The size of a stream's source file, or undefined when there is none; any other error leaves the stream for a retry. */
async function sourceSize(path: string): Promise<number | undefined> {
	try { return (await stat(path)).size; } catch (error) { if (missing(error)) return undefined; throw error; }
}

const newStream = (state: StreamState): Stream => ({ state, open: 0, gapRetries: 0, documentsDue: state.kind === "herder-journal" });

/** The `client` object of every batch. */
export const clientInfo = (piVersion?: string) => ({ host: hostname(), pikaVersion: PIKA_VERSION, ...(piVersion ? { piVersion } : {}) });

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const wireRecord = ({ awaiting: _, ...record }: SpooledRequest): RequestRecord => record;
const itemId = (item: Item) => item.kind === "line" ? `line:${item.key}:${item.offset}` : `${item.kind}:${"hash" in item ? item.hash : "id" in item ? item.id : item.key}`;

function alive(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** This machine's id, and whether the OS gave it (`fromOs`) or it is the hostname fallback. */
export interface MachineSource { id: string; fromOs: boolean }

let machine: Promise<MachineSource> | undefined;

/** Linux's machine-id or macOS's IOPlatformUUID (`fromOs`), otherwise the hostname; found once per process. */
export function machineSource(): Promise<MachineSource> {
	return machine ??= (async () => {
		try {
			if (process.platform === "linux") {
				for (const file of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
					const id = (await readFile(file, "utf8").catch(() => "")).trim();
					if (id) return { id, fromOs: true };
				}
			} else if (process.platform === "darwin") {
				const { stdout } = await execFileAsync("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], { timeout: 5_000 });
				const id = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(stdout)?.[1];
				if (id) return { id, fromOs: true };
			}
		} catch { /* the hostname below */ }
		return { id: hostname(), fromOs: false };
	})();
}

/**
 * Test seam: held-request tests record this machine's id directly.
 * A stable id of this machine: Linux's machine-id, macOS's IOPlatformUUID, otherwise the hostname.
 */
export function machineId(): Promise<string> {
	return machineSource().then((source) => source.id);
}

let thisProcess: Promise<OwnerProcess> | undefined;
const currentProcess = () => thisProcess ??= Promise.all([processStart(process.pid), machineId()])
	.then(([started, machine]) => ({ pid: process.pid, machine, ...(started ? { started } : {}) }));

const OWNERS = Symbol.for("pi-extensions.pika.owners");
/** Ids of the uploaders created in this process, shared by module copies. */
const localOwners = (): Set<string> => (globalThis as { [OWNERS]?: Set<string> })[OWNERS] ??= new Set();

/**
 * Process-wide uploader. Session entries are read from their source files between the
 * acknowledged cursor and the last complete line, so the file itself is the durable queue;
 * requests and their block texts are spooled to disk before they are sent and kept until the
 * server has every block.
 */
export class Uploader {
	readonly store: Store;
	readonly ready: Promise<void>;
	/** Owner of the requests this uploader spools while their call is still streaming, and of the streams it has open. */
	readonly id = randomUUID();
	private readonly streams = new Map<string, Stream>();
	private readonly requests = new Map<string, PendingRequest>();
	private readonly blobs = new Map<string, SpooledBlob>();
	/** How many pending requests reference each block, also those not spooled here; changed only by `moveRefs`. */
	private readonly refs = new Map<string, number>();
	private readonly acked = new Set<string>();
	private ackedAppends = 0;
	private readonly parked = new Map<string, number>();
	private readonly strikes = new Map<string, number>();
	private readonly documents = new Map<string, PendingDocument>();
	private readonly herderRuns = new Set<string>();
	/** The server of the acknowledged hashes as loaded, which also acknowledged documents saved without `docsUrl`. */
	private ackedUrl?: string;
	private self: OwnerProcess = { pid: process.pid };
	/** Whether the processes holding requests and streams read from the store were alive when last checked, and when. */
	private readonly owners = new Map<string, { verdict: Holder; at: number }>();
	/** When the process holding a request or stream was last found alive; undefined when the last flush found nothing held elsewhere. */
	private heldCheckedAt?: number;
	private spool: Promise<void> = Promise.resolve();
	private flushing?: Promise<void>;
	private again = false;
	private pokeTimer?: ReturnType<typeof setTimeout>;
	private retryTimer?: ReturnType<typeof setTimeout>;
	/** Whether the last retry was for the server, which pokes wait for, and not for a local file. */
	private refused = false;
	/** This flush skipped a stream it could not read. */
	private skipped = false;
	private readonly scanTimer: ReturnType<typeof setInterval>;
	private scanning = false;
	private failures = 0;
	private budget = MAX_BATCH_BYTES;
	private acceptedStreak = 0;
	private oneItem = false;
	private inflight?: ClientRequest;
	private closed = false;
	private lastSuccess?: number;
	private lastError?: { at: number; message: string };
	private halted?: string;

	/**
	 * `previous` is the uploader this one replaces in the same process. It is stopped first, so its
	 * spooled requests are loaded too, and the streams it had open stay open here.
	 */
	constructor(readonly options: UploaderOptions, previous?: Uploader) {
		this.store = new Store(options.dir);
		// An uploader standing in for another process (`owner`) holds only its own requests.
		if (!options.owner) localOwners().add(this.id);
		this.ready = this.load(previous).catch((error) => this.noteError(`loading local state: ${errorText(error)}`));
		this.scanTimer = setInterval(() => { this.scan().catch((error) => this.noteError(errorText(error))); }, SCAN_INTERVAL_MS);
		this.scanTimer.unref();
	}

	get isClosed(): boolean { return this.closed; }
	/** A 401 stopped uploads; only a new uploader tries the token again. */
	get isHalted(): boolean { return this.halted !== undefined; }

	noteError(message: string): void {
		this.lastError = { at: Date.now(), message };
	}

	/**
	 * Once `stop()` was called, loading changes nothing in the store beyond the directories that work
	 * queued before the stop needs. The open streams are still taken over, since a replacement takes
	 * them from this uploader in turn.
	 */
	private async load(previous?: Uploader): Promise<void> {
		const unqueued = this.spool;
		if (previous) {
			await previous.stop();
			// It may itself still be taking over open streams; `ready` never rejects.
			await previous.ready;
		}
		this.self = this.options.owner ?? await currentProcess();
		// `stop()` waits for queued work however long it takes, so the directories are still made for it.
		await this.store.init(() => this.closed && this.spool === unqueued, (error) => this.noteError(errorText(error)));
		// Acknowledgements hold only for the server that gave them.
		const acked = await this.store.loadAcked(() => this.closed);
		this.ackedUrl = acked.url;
		if (acked.url === this.options.url) for (const hash of acked.hashes) this.acked.add(hash);
		else if (!this.closed) await this.store.rewriteAcked(this.options.url, []);
		for (const state of await this.store.loadActiveStreams((error) => this.noteError(`loading a cursor: ${errorText(error)}`))) {
			if (this.streams.has(state.key)) continue;
			// The log now names this uploader's server, so the state records the server its documents came from.
			if (this.adoptDocsUrl(state) && !this.closed) await this.store.saveStream(state);
			this.streams.set(state.key, newStream(state));
		}
		for (const [key, { open, state }] of previous?.streams ?? []) {
			let stream = this.streams.get(key);
			if (!stream) {
				if (open === 0) continue;
				// Another process removed the cursor of a stream that is open here.
				stream = newStream(state);
				this.streams.set(key, stream);
			}
			stream.open += open;
			if (previous!.herderRuns.has(key)) this.herderRuns.add(key);
		}
		for (const [name, size] of await this.store.listParked()) this.parked.set(name, size);
		// Requests are loaded before blobs: a writer saves blobs before the request file, so every
		// request loaded here already has its spooled blocks on disk when `listBlobs` runs, while
		// any newly written block whose request is not yet visible has mtime >= cutoff.
		const cutoff = Date.now() - ORPHAN_BLOB_AGE_MS;
		for (const record of await this.store.loadRequests()) {
			this.moveRefs(this.requests.get(record.id)?.record.blocks ?? [], record.blocks);
			this.requests.set(record.id, { record, bytes: jsonBytes(record), missingRounds: 0 });
		}
		for (const { hash, size, mtimeMs } of await this.store.listBlobs()) {
			if (this.refs.has(hash)) this.blobs.set(hash, { size });
			else if (mtimeMs < cutoff && !this.closed) await this.store.deleteBlob(hash);
		}
		for (const [hash, blob] of previous?.blobs ?? []) {
			if (this.blobs.has(hash) || blob.text === undefined || !this.refs.has(hash)) continue;
			if (!this.acked.has(hash) && !this.closed) {
				await this.store.saveBlob(hash, blob.text);
				this.blobs.set(hash, { size: blob.size });
			} else {
				this.blobs.set(hash, { size: blob.size, text: blob.text });
			}
		}
		this.poke(0);
	}

	/** Runs local disk work in order, independently of network I/O. */
	private task(fn: () => Promise<void>): Promise<void> {
		this.spool = this.spool.then(async () => {
			await this.ready;
			await fn();
		}).catch((error) => this.noteError(errorText(error)));
		return this.spool;
	}

	/**
	 * Writes a cursor with this uploader's claim while the stream is open here. Every process writes
	 * the whole file, so the claims of others are taken from the current file, not from this copy. Two
	 * writes at the same moment can still drop a claim; its holder's next write records it again, and
	 * `closeStream` writes the cursor whatever happened to the file. A stream not open here is
	 * forgotten once another process archived it, and left to a live process that opened it.
	 */
	private async saveStream(stream: Stream, closing = false): Promise<void> {
		const { state } = stream;
		const recorded = await this.store.loadStream(state.key);
		if (stream.open === 0) {
			if (!recorded) { this.streams.delete(state.key); return; }
			if (await this.heldElsewhere(recorded)) return;
		}
		state.holders = (recorded?.holders ?? []).filter((holder) => !this.holds(holder));
		if (stream.open > 0 && !closing) state.holders.push({ ...this.self, owner: this.id });
		await this.store.saveStream(state);
	}

	openStream(descriptor: StreamDescriptor): Promise<void> {
		return this.task(async () => {
			let stream = this.streams.get(descriptor.key);
			if (!stream) {
				const state = await this.store.findStream(descriptor.key)
					?? { key: descriptor.key, kind: descriptor.kind, path: descriptor.path, length: 0, updatedAt: new Date().toISOString() };
				this.adoptDocsUrl(state);
				stream = newStream(state);
				this.streams.set(descriptor.key, stream);
			}
			stream.open++;
			stream.state.path = descriptor.path;
			if (descriptor.meta) stream.state.meta = descriptor.meta;
			stream.state.updatedAt = new Date().toISOString();
			await this.saveStream(stream);
			this.poke();
		});
	}

	/** Replaces an open stream's `meta`; the stream's next batch carries it, and the server keeps the newest. */
	setMeta(key: string, meta: Record<string, unknown>): Promise<void> {
		return this.task(async () => {
			const stream = this.streams.get(key);
			if (!stream) return;
			stream.state.meta = meta;
			await this.saveStream(stream);
			this.poke();
		});
	}

	/** Closes a stream; the last close releases its claim and leaves the cursor for whoever uploads the rest. */
	closeStream(key: string): Promise<void> {
		return this.task(async () => {
			const stream = this.streams.get(key);
			if (stream && stream.open > 0) {
				// Still open while it is written, so that a running flush does not archive the stream first.
				if (stream.open === 1) await this.saveStream(stream, true);
				stream.open--;
			}
			this.poke(0);
		});
	}

	/**
	 * Spools a request and its block texts. With `awaiting`, it is held back until
	 * `completeRequest`; if this process ends first, a later one uploads it as it is.
	 */
	enqueueRequest(input: RequestInput, payload: PayloadSource, options: { awaiting?: boolean } = {}): Promise<void> {
		return this.task(async () => {
			const value: unknown = "json" in payload ? JSON.parse(payload.json) : JSON.parse(JSON.stringify(payload.value) ?? "null");
			const split = splitPayload(value);
			const record: SpooledRequest = {
				...input, skeleton: split.skeleton, blocks: split.blocks,
				...(options.awaiting ? { awaiting: { ...this.self, owner: this.id } } : {}),
			};
			this.moveRefs([], record.blocks);
			let bytes: number;
			try {
				for (const [hash, text] of split.data) {
					const blob = this.blobs.get(hash);
					const acked = this.acked.has(hash);
					if (this.parked.has(hash) || (blob && (acked || blob.text === undefined))) continue;
					// The text of a block the server has stays in memory, in case the server lost it.
					if (!acked) await this.store.saveBlob(hash, text);
					this.blobs.set(hash, { size: Buffer.byteLength(text), ...(acked ? { text } : {}) });
				}
				bytes = await this.store.saveRequest(record);
			} catch (error) {
				// The next start deletes the block texts already written.
				this.moveRefs(record.blocks, []);
				throw error;
			}
			// A payload replaces the context spooled earlier for the same call.
			const replaced = this.requests.get(record.id);
			const unused = replaced ? this.forget(replaced.record) : [];
			this.requests.set(record.id, { record, bytes, missingRounds: 0 });
			this.poke();
			// A flush may meanwhile have read a request from another process that references one.
			for (const hash of unused) if (!this.refs.has(hash)) await this.store.deleteBlob(hash);
		});
	}

	/**
	 * Rewrites a request held in this process with what its assistant message adds, if anything,
	 * and releases it for upload. An uploader this one replaced may have spooled it.
	 */
	completeRequest(id: string, completion: RequestCompletion = {}): Promise<void> {
		return this.task(async () => {
			const held = await this.store.loadRequest(id);
			if (!held?.awaiting || !this.holds(held.awaiting)) return;
			const { awaiting: _, ...record } = held;
			for (const [key, value] of Object.entries(completion)) if (value !== undefined) (record as Record<string, unknown>)[key] = value;
			const bytes = await this.store.saveRequest(record);
			const pending = this.requests.get(id);
			if (pending) { this.moveRefs(pending.record.blocks, record.blocks); pending.record = record; pending.bytes = bytes; }
			this.poke();
		});
	}

	/** Handles a `herder:run` event; repeated events for one run only re-check its files. */
	herderRun(payload: unknown): void {
		if (!payload || typeof payload !== "object") return;
		const run = payload as Record<string, unknown>;
		const text = (key: string) => typeof run[key] === "string" ? run[key] : undefined;
		const runId = text("runId"); const journalPath = text("journalPath");
		if (!runId || !journalPath) return;
		const key = `herder:${runId}`;
		const meta: Record<string, unknown> = {};
		for (const field of ["runId", "runDir", "repo", "title", "goalPath", "planPath"]) if (text(field) !== undefined) meta[field] = text(field);
		if (!this.herderRuns.has(key)) {
			this.herderRuns.add(key);
			void this.openStream({ key, kind: "herder-journal", path: journalPath, meta });
		} else this.poke();
		void this.task(async () => {
			const stream = this.streams.get(key);
			if (!stream) return;
			stream.state.meta = { ...stream.state.meta, ...meta };
			stream.documentsDue = true;
			this.poke();
		});
	}

	/** Queues the goal and plan the server does not have yet; they stay due when one cannot be read. */
	private async readDocuments(stream: Stream): Promise<void> {
		const { state } = stream;
		const meta = state.meta ?? {};
		const runId = typeof meta.runId === "string" ? meta.runId : state.key.slice("herder:".length);
		const files: [string, "herder-goal" | "herder-plan", unknown][] = [["goal.md", "herder-goal", meta.goalPath], ["plan.md", "herder-plan", meta.planPath]];
		// A run event during the reads makes them due again.
		stream.documentsDue = false;
		for (const [name, kind, path] of files) {
			if (typeof path !== "string") continue;
			let content: string;
			try { content = await readFile(path, "utf8"); } catch (error) {
				if (!missing(error)) { stream.documentsDue = true; this.skip(stream, error); }
				continue;
			}
			const key = `herder:${runId}:${name}`;
			const hash = sha256(content);
			if (hash === (this.documents.get(key)?.sha256 ?? this.ackedDocs(state)[key])) continue;
			this.documents.set(key, { key, kind, runId, content, sha256: hash, streamKey: state.key });
		}
	}

	/**
	 * Gives documents acknowledged before `docsUrl` existed the server of the acknowledged hashes,
	 * which was the only server then; true when `state` changed.
	 */
	private adoptDocsUrl(state: StreamState): boolean {
		if (!state.docs || state.docsUrl !== undefined || this.ackedUrl === undefined) return false;
		state.docsUrl = this.ackedUrl;
		return true;
	}

	/** The documents of a stream that this uploader's server acknowledged; those another server acknowledged do not count. */
	private ackedDocs(state: StreamState): Record<string, string> {
		return state.docsUrl === this.options.url ? state.docs ?? {} : {};
	}

	private ackDocument(state: StreamState, key: string, hash: string): void {
		state.docs = { ...this.ackedDocs(state), [key]: hash };
		state.docsUrl = this.options.url;
	}

	poke(delay = POKE_DELAY_MS): void {
		if (this.closed || this.halted) return;
		if (this.flushing) { this.again = true; return; }
		if (this.pokeTimer || (this.retryTimer && this.refused)) return;
		this.pokeTimer = setTimeout(() => { this.pokeTimer = undefined; void this.flush(); }, delay);
		this.pokeTimer.unref();
	}

	/** Flushes again after a delay that doubles with every failure in a row, counted apart for the server and local files. */
	private retryLater(refused: boolean): void {
		if (this.closed) return;
		this.failures = refused === this.refused ? this.failures + 1 : 1;
		this.refused = refused;
		const delay = Math.min(MAX_BACKOFF_MS, FIRST_BACKOFF_MS * 2 ** (this.failures - 1));
		clearTimeout(this.retryTimer);
		this.retryTimer = setTimeout(() => { this.retryTimer = undefined; void this.flush(); }, delay);
		this.retryTimer.unref();
	}

	/** Leaves out a stream that cannot be read now, which says nothing about its file being gone; `run` retries it. */
	private skip(stream: Stream, error: unknown): void {
		this.skipped = true;
		this.noteError(`${stream.state.key}: ${errorText(error)}`);
	}

	private async scan(): Promise<void> {
		if (this.scanning || this.closed) return;
		this.scanning = true;
		try {
			// Requests and streams held elsewhere go out once their process lets go of them or is gone.
			if (this.heldCheckedAt !== undefined && Date.now() - this.heldCheckedAt >= HELD_CHECK_MS) this.poke(0);
			for (const stream of this.streams.values()) {
				if (stream.open === 0 || stream.state.stopped) continue;
				const size = await sourceSize(stream.state.path).catch((error) => this.noteError(`${stream.state.key}: ${errorText(error)}`));
				if (size === undefined) continue;
				stream.size = size;
				if (size > stream.state.length) this.poke(0);
			}
		} finally { this.scanning = false; }
	}

	flush(): Promise<void> {
		if (this.flushing) { this.again = true; return this.flushing; }
		if (this.pokeTimer) { clearTimeout(this.pokeTimer); this.pokeTimer = undefined; }
		this.flushing = this.run().catch((error) => { this.noteError(errorText(error)); this.retryLater(false); }).then(() => {
			this.flushing = undefined;
			if (!this.again) return;
			this.again = false;
			try { this.poke(0); } catch (error) { this.noteError(errorText(error)); }
		});
		return this.flushing;
	}

	/** Waits for spooled work and one flush attempt, at most `ms`. Whatever remains stays on disk. */
	async drain(ms: number): Promise<void> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); });
		try {
			await Promise.race([deadline, (async () => {
				await this.ready;
				await this.spool;
				if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = undefined; }
				if (this.flushing) await this.flushing;
				await this.flush();
			})()]);
		} finally { clearTimeout(timer); }
	}

	/**
	 * Stops network activity; queued disk work still completes, so nothing accepted is lost. Loading
	 * writes nothing more once this resolves.
	 */
	async stop(): Promise<void> {
		if (!this.closed) {
			this.closed = true;
			clearInterval(this.scanTimer);
			if (this.pokeTimer) clearTimeout(this.pokeTimer);
			if (this.retryTimer) clearTimeout(this.retryTimer);
			this.inflight?.destroy(new Error("pika uploader stopped"));
		}
		// Loading or a flush stuck on local I/O must not hold up pi's shutdown; it stops at its next check.
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([Promise.all([this.ready, this.flushing]), new Promise<void>((resolve) => { timer = setTimeout(resolve, STOP_WAIT_MS); })]);
		clearTimeout(timer);
		await this.spool;
	}

	status(): UploaderStatus {
		let queuedItems = this.requests.size + this.documents.size;
		let queuedBytes = 0;
		for (const { bytes } of this.requests.values()) queuedBytes += bytes;
		for (const [hash, { size }] of this.blobs) if (!this.acked.has(hash)) { queuedItems++; queuedBytes += size; }
		for (const document of this.documents.values()) queuedBytes += Buffer.byteLength(document.content);
		const stoppedStreams: UploaderStatus["stoppedStreams"] = [];
		for (const stream of this.streams.values()) {
			if (stream.state.stopped) { stoppedStreams.push({ key: stream.state.key, reason: stream.state.stopped }); continue; }
			if (stream.size !== undefined && stream.size > stream.state.length) { queuedItems++; queuedBytes += stream.size - stream.state.length; }
		}
		let parkedBytes = 0;
		for (const size of this.parked.values()) parkedBytes += size;
		return {
			url: this.options.url, queuedItems, queuedBytes, stoppedStreams, halted: this.halted,
			parked: { items: this.parked.size, bytes: parkedBytes, dir: this.store.parked },
			lastSuccess: this.lastSuccess === undefined ? undefined : new Date(this.lastSuccess).toISOString(),
			lastError: this.lastError && `${new Date(this.lastError.at).toISOString()} ${this.lastError.message}`,
		};
	}

	private async run(): Promise<void> {
		await this.ready;
		while (!this.closed && !this.halted) {
			this.skipped = false;
			const batch = await this.build();
			if (!batch) {
				await this.archive();
				if (this.skipped) this.retryLater(false);
				return;
			}
			const outcome = await this.send(batch);
			if (outcome === "stop") return;
			if (outcome === "retry") { this.retryLater(true); return; }
		}
	}

	/**
	 * Whether an uploader in this process holds a request or stream. A call that is still streaming
	 * here gets its assistant message through `completeRequest`; `open` counts who uses a stream.
	 */
	private holds(hold: HoldRecord): boolean {
		return hold.owner === this.id || (!this.options.owner && hold.pid === process.pid && localOwners().has(hold.owner));
	}

	/**
	 * Whether the process holding a request or stream may still complete or close it. The verdict on
	 * the process stands for `HELD_CHECK_MS`, after which the idle scan asks for a new one; the cap on
	 * unverified holds counts from `at`, which is each request's or stream's own.
	 */
	private async holderAlive(hold: HoldRecord, at: string): Promise<boolean> {
		let known = this.owners.get(hold.owner);
		if (!known || Date.now() - known.at >= HELD_CHECK_MS) {
			known = { verdict: await this.checkHolder(hold), at: Date.now() };
			this.owners.set(hold.owner, known);
		}
		if (known.verdict === "dead" || (known.verdict === "unverified" && Date.now() - Date.parse(at) >= MAX_UNVERIFIED_HOLD_MS)) return false;
		this.heldCheckedAt = known.at;
		return true;
	}

	private async checkHolder(hold: HoldRecord): Promise<Holder> {
		const comparable = hold.started !== undefined && COMPARABLE_START.test(hold.started);
		const sameStart = async () => comparable && alive(hold.pid) && await processStart(hold.pid) === hold.started;
		const local = hold.machine !== undefined ? hold.machine === this.self.machine
			// Earlier versions recorded the hostname, which can change while the process runs.
			: hold.host === undefined || hold.host === hostname() || await sameStart();
		if (!local) return "unverified";
		if (!alive(hold.pid)) return "dead";
		// Uploaders in this process are known; another one with this pid has exited.
		if (hold.pid === process.pid) return localOwners().has(hold.owner) ? "alive" : "dead";
		if (comparable) {
			const started = await processStart(hold.pid);
			if (started !== undefined) return started === hold.started ? "alive" : "dead";
		}
		return "unverified";
	}

	/** Whether another live process has a stream open. */
	private async heldElsewhere(state: StreamState): Promise<boolean> {
		for (const holder of state.holders ?? []) if (!this.holds(holder) && await this.holderAlive(holder, state.updatedAt)) return true;
		return false;
	}

	/**
	 * Whether a stream, stopped or not, is this uploader's to send and archive. One not open here is
	 * re-read first, since other processes write the same cursor: it is left to a live process that
	 * has it open, and forgotten once another process archived it.
	 */
	private async available(stream: Stream): Promise<boolean> {
		if (stream.open > 0) return true;
		const state = await this.store.loadStream(stream.state.key);
		// Opened here meanwhile.
		if (stream.open > 0) return true;
		if (!state) { this.streams.delete(stream.state.key); return false; }
		stream.state = state;
		if (!(await this.heldElsewhere(state))) return true;
		// The holder sends the run's documents too; what it leaves behind is read when it is gone.
		stream.documentsDue = state.kind === "herder-journal";
		for (const document of this.documents.values()) if (document.streamKey === state.key) this.documents.delete(document.key);
		return false;
	}

	/**
	 * Re-reads a request before it is sent, since another process may have uploaded it or completed
	 * it. A held request goes out once its call completes, or as it is once its process is gone.
	 */
	private async sendable(pending: PendingRequest): Promise<boolean> {
		if (pending.record.awaiting && this.holds(pending.record.awaiting)) return false;
		if (!(await this.reload(pending))) return false;
		const { record } = pending;
		if (!record.awaiting) return true;
		return !this.holds(record.awaiting) && !(await this.holderAlive(record.awaiting, record.at));
	}

	/**
	 * Counts one list of a request's blocks instead of another. Blocks no request references any more
	 * are forgotten, and those of them on disk returned.
	 */
	private moveRefs(from: readonly string[], to: readonly string[]): string[] {
		const unused: string[] = [];
		for (const hash of to) this.refs.set(hash, (this.refs.get(hash) ?? 0) + 1);
		for (const hash of from) {
			const refs = this.refs.get(hash)! - 1;
			if (refs > 0) { this.refs.set(hash, refs); continue; }
			const blob = this.blobs.get(hash);
			this.refs.delete(hash);
			this.blobs.delete(hash);
			if (blob && blob.text === undefined) unused.push(hash);
		}
		return unused;
	}

	/** Stats a spooled block on disk, returning its byte size if present. */
	private async blobSize(hash: string): Promise<number | undefined> {
		if (!HASH.test(hash)) return undefined;
		const info = await stat(join(this.store.blobs, hash)).catch(() => undefined);
		return info?.isFile() ? info.size : undefined;
	}

	/**
	 * Replaces a request with its current file and updates `this.blobs` for any changed or
	 * newly spooled blocks; false, and forgotten, once another process removed it.
	 */
	private async reload(pending: PendingRequest): Promise<boolean> {
		const id = pending.record.id;
		const record = await this.store.loadRequest(id);
		if (this.requests.get(id) !== pending) return false;
		if (!record) { this.forget(pending.record); return false; }
		const found = new Map<string, number>();
		const probe = new Set<string>();
		for (const hash of record.blocks) {
			if (!this.blobs.has(hash) && !this.parked.has(hash)) probe.add(hash);
		}
		for (const hash of probe) {
			const size = await this.blobSize(hash);
			if (size !== undefined) found.set(hash, size);
		}
		if (this.requests.get(id) !== pending) return false;
		this.moveRefs(pending.record.blocks, record.blocks);
		pending.record = record;
		pending.bytes = jsonBytes(record);
		for (const [hash, size] of found) if (!this.blobs.has(hash) && !this.parked.has(hash)) this.blobs.set(hash, { size });
		return true;
	}

	/**
	 * Fills a batch up to the budget: new stream lines, documents, then requests. A request goes
	 * out once its new blocks are in this batch or acknowledged, so its blocks may span earlier
	 * batches. An item larger than the budget is sent alone once nothing else is left.
	 */
	private async build(): Promise<Batch | undefined> {
		const batch: Batch = { streams: [], ends: new Map(), documents: [], blobs: [], requests: [], units: 0 };
		let size = BATCH_OVERHEAD;
		let solo: (() => Promise<void>) | undefined;
		const oversized = (bytes: number) => BATCH_OVERHEAD + bytes > this.budget;
		const room = (bytes: number) => !(this.oneItem && batch.units > 0) && size + bytes <= this.budget;
		const add = (bytes: number, item: Item, units = 1) => { size += bytes; batch.units += units; batch.first ??= item; };
		this.heldCheckedAt = undefined;

		const addStream = async (stream: Stream) => {
			if (!(await this.available(stream))) return;
			if (stream.documentsDue) await this.readDocuments(stream);
			const { state } = stream;
			if (state.stopped) return;
			const fileSize = await sourceSize(state.path);
			if (fileSize === undefined) return;
			stream.size = fileSize;
			if (fileSize < state.length) {
				state.stopped = `the source file is shorter (${fileSize} bytes) than the uploaded length (${state.length} bytes)`;
				await this.saveStream(stream);
				return;
			}
			const overhead = STREAM_OVERHEAD + jsonBytes(state.path) + (state.meta ? jsonBytes(state.meta) : 0);
			if (fileSize === state.length || !room(overhead)) return;
			const lines = await readLines(state.path, state.length, fileSize, Math.max(1, this.budget - size - overhead));
			const taken: string[] = [];
			let end = state.length;
			let bytes = overhead;
			for (const line of lines) {
				const lineBytes = jsonBytes(line) + 1;
				if (!room(bytes + lineBytes) || (this.oneItem && taken.length)) break;
				taken.push(line);
				bytes += lineBytes;
				end += Buffer.byteLength(line) + 1;
			}
			const push = (sent: string[], to: number, sentBytes: number) => {
				batch.streams.push({ key: state.key, kind: state.kind, offset: state.length, lines: sent, path: state.path, ...(state.meta ? { meta: state.meta } : {}) });
				batch.ends.set(state.key, to);
				add(sentBytes, { kind: "line", key: state.key, offset: state.length }, sent.length);
			};
			if (taken.length) { push(taken, end, bytes); return; }
			const first = lines[0];
			if (first !== undefined && oversized(overhead + jsonBytes(first) + 1)) {
				solo ??= async () => push([first], state.length + Buffer.byteLength(first) + 1, overhead + jsonBytes(first) + 1);
			}
		};
		for (const stream of this.streams.values()) {
			try { await addStream(stream); } catch (error) { this.skip(stream, error); }
		}

		for (const document of this.documents.values()) {
			const bytes = jsonBytes(document);
			if (oversized(bytes)) { solo ??= async () => { batch.documents.push(document); add(bytes, { kind: "document", key: document.key }); }; continue; }
			if (!room(bytes)) continue;
			batch.documents.push(document);
			add(bytes, { kind: "document", key: document.key });
		}

		const inBatch = new Set<string>();
		// Blocks not spooled here are not waited for; the server reports them missing if it lacks them.
		const needed = (hash: string) => !this.acked.has(hash) && !inBatch.has(hash) && !this.parked.has(hash) && this.blobs.has(hash);
		const readBlob = async (hash: string): Promise<string | undefined> => {
			const blob = this.blobs.get(hash);
			if (!blob) return undefined;
			return blob.text ?? await this.store.readBlob(hash);
		};
		const soloBlob = (hash: string) => async () => {
			const data = await readBlob(hash);
			if (data === undefined) { this.blobs.delete(hash); return; }
			batch.blobs.push({ hash, data });
			add(jsonBytes(data) + BLOB_OVERHEAD, { kind: "blob", hash });
		};
		for (const pending of [...this.requests.values()]) {
			if (!oversized(pending.bytes) && !room(pending.bytes)) continue;
			if (!(await this.sendable(pending))) continue;
			const { record } = pending;
			for (const hash of record.blocks) {
				if (!needed(hash)) continue;
				const blob = this.blobs.get(hash)!;
				if (oversized(blob.size + BLOB_OVERHEAD)) { solo ??= soloBlob(hash); continue; }
				if (!room(blob.size + BLOB_OVERHEAD)) continue;
				const data = await readBlob(hash);
				if (data === undefined) { this.blobs.delete(hash); continue; }
				const bytes = jsonBytes(data) + BLOB_OVERHEAD;
				if (oversized(bytes)) { solo ??= soloBlob(hash); continue; }
				if (!room(bytes)) continue;
				batch.blobs.push({ hash, data });
				inBatch.add(hash);
				add(bytes, { kind: "blob", hash });
			}
			if (record.blocks.some(needed)) continue;
			const bytes = jsonBytes(wireRecord(record)) + 2;
			if (oversized(bytes)) { solo ??= async () => { batch.requests.push(record); add(bytes, { kind: "request", id: record.id }); }; continue; }
			if (!room(bytes)) continue;
			batch.requests.push(record);
			add(bytes, { kind: "request", id: record.id });
		}

		if (!batch.units && solo) await solo();
		return batch.units ? batch : undefined;
	}

	private post(body: Buffer): Promise<{ status: number; text: string }> {
		return new Promise((resolve, reject) => {
			const url = new URL(`${this.options.url}/api/ingest/v1/batch`);
			const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
				method: "POST",
				timeout: REQUEST_TIMEOUT_MS,
				headers: {
					Authorization: `Bearer ${this.options.token}`,
					"Content-Type": "application/json",
					"Content-Encoding": "gzip",
					"Content-Length": body.length,
				},
			}, (response) => {
				const chunks: Buffer[] = [];
				response.on("data", (chunk: Buffer) => chunks.push(chunk));
				response.on("end", () => resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
				response.on("error", reject);
			});
			this.inflight = request;
			// Uploads never keep pi alive; session_shutdown waits explicitly instead.
			request.on("socket", (socket) => socket.unref());
			request.on("timeout", () => request.destroy(new Error(`no response within ${REQUEST_TIMEOUT_MS / 1000} s`)));
			request.on("error", reject);
			request.on("close", () => { if (this.inflight === request) this.inflight = undefined; });
			request.end(body);
		});
	}

	private async send(batch: Batch): Promise<Outcome> {
		const body = JSON.stringify({
			client: clientInfo(this.options.piVersion),
			...(batch.streams.length ? { streams: batch.streams } : {}),
			...(batch.documents.length ? { documents: batch.documents.map(({ streamKey: _, ...document }) => document) } : {}),
			...(batch.blobs.length ? { blobs: batch.blobs } : {}),
			...(batch.requests.length ? { requests: batch.requests.map(wireRecord) } : {}),
		});
		let response: { status: number; text: string };
		try {
			const compressed = await gzipAsync(body);
			if (this.closed) return "stop";
			response = await this.post(compressed);
		} catch (error) {
			if (this.closed) return "stop";
			this.noteError(`upload failed: ${errorText(error)}`);
			return "retry";
		}
		if (this.closed) return "stop";
		let parsed: Record<string, unknown> = {};
		try { const value: unknown = JSON.parse(response.text); if (value && typeof value === "object") parsed = value as Record<string, unknown>; } catch { /* not JSON */ }
		if (response.status === 200) {
			// A proxy or login page answers 200 too; only an ingest answer may delete what was sent.
			if (!parsed.streams || typeof parsed.streams !== "object" || Array.isArray(parsed.streams)) {
				this.noteError(`${this.options.url} answered 200 without an ingest result; it may not be a pika server`);
				return "retry";
			}
			return await this.accepted(batch, parsed);
		}
		if (response.status === 401) {
			this.halted = "the server rejected the token (401); uploads stopped until /pika login succeeds or a new session starts";
			this.noteError(this.halted);
			return "stop";
		}
		if (response.status === 409 && typeof parsed.key === "string" && typeof parsed.length === "number") {
			const stream = this.streams.get(parsed.key);
			if (stream && parsed.error === "gap" && parsed.length < stream.state.length && ++stream.gapRetries <= MAX_GAP_RETRIES) {
				stream.state.length = parsed.length;
			} else if (stream) {
				stream.state.stopped = parsed.error === "gap"
					? `the server keeps reporting a gap at ${parsed.length} bytes`
					: `conflict: the server's first ${parsed.length} bytes differ from the local file`;
				this.noteError(`${parsed.key}: ${stream.state.stopped}`);
			} else {
				this.noteError(`unexpected 409 for ${parsed.key}`);
				return "retry";
			}
			stream.state.updatedAt = new Date().toISOString();
			await this.saveStream(stream);
			return "progress";
		}
		if (response.status === 413) return await this.tooLarge(batch);
		this.noteError(`server answered ${response.status}${response.text ? `: ${response.text.slice(0, 200)}` : ""}`);
		return "retry";
	}

	/** Smaller batches first; a single item that keeps getting 413 is parked so the rest of the queue moves on. */
	private async tooLarge(batch: Batch): Promise<Outcome> {
		this.acceptedStreak = 0;
		if (batch.units > 1) {
			if (this.budget > MIN_BATCH_BYTES) this.budget = Math.max(MIN_BATCH_BYTES, Math.floor(this.budget / 2));
			else this.oneItem = true;
			return "progress";
		}
		const item = batch.first!;
		const id = itemId(item);
		const strikes = (this.strikes.get(id) ?? 0) + 1;
		if (strikes < MAX_TOO_LARGE) {
			this.strikes.set(id, strikes);
			this.noteError(`the server refused ${id} as too large (413)`);
			return "retry";
		}
		this.strikes.delete(id);
		this.failures = 0;
		await this.park(item);
		return "progress";
	}

	private async park(item: Item): Promise<void> {
		let what: string;
		if (item.kind === "line") {
			const stream = this.streams.get(item.key);
			what = `the line at byte ${item.offset} of ${item.key}`;
			if (stream) {
				// Later lines of the stream depend on this one, so the stream stops here.
				stream.state.stopped = `the line at byte ${item.offset} is larger than the server accepts (413)`;
				stream.state.updatedAt = new Date().toISOString();
				await this.saveStream(stream);
			}
		} else if (item.kind === "blob") {
			what = `block ${item.hash}`;
			const blob = this.blobs.get(item.hash);
			if (blob?.text !== undefined) await this.store.saveBlob(item.hash, blob.text);
			await this.store.parkBlob(item.hash);
			this.parked.set(item.hash, blob?.size ?? 0);
			this.blobs.delete(item.hash);
		} else if (item.kind === "request") {
			what = `request ${item.id}`;
			const pending = this.requests.get(item.id);
			await this.store.parkRequest(item.id);
			this.parked.set(`${item.id}.json`, pending?.bytes ?? 0);
			if (pending) await this.finish(pending.record, false);
		} else {
			what = `document ${item.key}`;
			const document = this.documents.get(item.key);
			if (document) {
				const name = encodeURIComponent(item.key);
				await this.store.parkDocument(name, document.content);
				this.parked.set(name, Buffer.byteLength(document.content));
				this.documents.delete(item.key);
				const stream = this.streams.get(document.streamKey);
				if (stream) {
					this.ackDocument(stream.state, document.key, document.sha256);
					await this.saveStream(stream);
				}
			}
		}
		this.noteError(`parked ${what}: the server keeps refusing it as too large (413); it stays in ${this.store.parked}`);
	}

	/** Forgets a request and returns the on-disk spooled blocks no other pending request references. */
	private forget(record: SpooledRequest): string[] {
		this.requests.delete(record.id);
		this.strikes.delete(itemId({ kind: "request", id: record.id }));
		return this.moveRefs(record.blocks, []);
	}

	/**
	 * Forgets a request and deletes the block texts no other pending request references. It runs on
	 * the spool queue, so that it deletes nothing of a request that is being spooled.
	 */
	private finish(record: SpooledRequest, deleteRecord = true): Promise<void> {
		return this.task(async () => {
			// Replaced meanwhile: the file now holds the replacement.
			if (this.requests.get(record.id)?.record !== record) return;
			const unused = this.forget(record);
			if (deleteRecord) await this.store.deleteRequest(record.id);
			for (const hash of unused) await this.store.deleteBlob(hash);
		});
	}

	private async accepted(batch: Batch, body: Record<string, unknown>): Promise<Outcome> {
		this.failures = 0;
		this.oneItem = false;
		this.lastSuccess = Date.now();
		let progressed = batch.requests.length + batch.blobs.length > 0;
		const lengths = body.streams as Record<string, { length?: unknown }>;
		for (const item of batch.streams) {
			const stream = this.streams.get(item.key);
			if (!stream) continue;
			this.strikes.delete(itemId({ kind: "line", key: item.key, offset: item.offset }));
			const reported = lengths[item.key]?.length;
			const length = typeof reported === "number" ? reported : batch.ends.get(item.key)!;
			if (length !== stream.state.length) progressed = true;
			stream.state.length = length;
			stream.gapRetries = 0;
			stream.state.updatedAt = new Date().toISOString();
			await this.saveStream(stream);
		}
		for (const document of batch.documents) {
			progressed = true;
			this.strikes.delete(itemId({ kind: "document", key: document.key }));
			const stream = this.streams.get(document.streamKey);
			if (this.documents.get(document.key)?.sha256 === document.sha256) this.documents.delete(document.key);
			if (stream) {
				this.ackDocument(stream.state, document.key, document.sha256);
				await this.saveStream(stream);
			}
		}
		const missing = new Set(Array.isArray(body.missingBlobs) ? body.missingBlobs.filter((hash): hash is string => typeof hash === "string") : []);
		const newlyAcked: string[] = [];
		for (const { hash } of batch.blobs) {
			this.strikes.delete(itemId({ kind: "blob", hash }));
			if (missing.has(hash)) continue;
			this.acked.delete(hash);
			this.acked.add(hash);
			newlyAcked.push(hash);
		}
		// The server lost these, or never had them: send them again with the requests that need them.
		for (const hash of missing) this.acked.delete(hash);
		let unavailable = 0;
		const toPersist = new Set<string>();
		for (const record of batch.requests) {
			const pending = this.requests.get(record.id);
			if (!pending || pending.record !== record) continue;
			const lacking = record.blocks.filter((hash) => missing.has(hash) && !this.parked.has(hash));
			for (const hash of lacking) {
				if (this.blobs.has(hash)) continue;
				const size = await this.blobSize(hash);
				if (size !== undefined && this.refs.has(hash) && !this.blobs.has(hash) && !this.parked.has(hash)) this.blobs.set(hash, { size });
			}
			if (this.requests.get(record.id) !== pending || pending.record !== record) continue;
			const resend = lacking.filter((hash) => this.blobs.has(hash));
			if (resend.length && ++pending.missingRounds <= MAX_MISSING_ROUNDS) {
				for (const hash of resend) toPersist.add(hash);
				continue;
			}
			unavailable += lacking.length;
			await this.finish(record);
		}
		for (const hash of missing) {
			if (this.blobs.get(hash)?.text !== undefined) toPersist.add(hash);
		}
		for (const hash of toPersist) {
			const blob = this.blobs.get(hash);
			if (!blob || blob.text === undefined) continue;
			await this.store.saveBlob(hash, blob.text);
			const current = this.blobs.get(hash);
			if (current) current.text = undefined;
			else await this.store.deleteBlob(hash);
		}
		if (unavailable) this.noteError(`the server is missing ${unavailable} block(s) that cannot be sent; affected requests stay incomplete`);
		for (const hash of this.acked) {
			if (this.acked.size <= MAX_ACKED) break;
			this.acked.delete(hash);
		}
		this.ackedAppends += newlyAcked.length;
		if (this.ackedAppends > MAX_ACKED) { this.ackedAppends = 0; await this.store.rewriteAcked(this.options.url, [...this.acked]); }
		else await this.store.appendAcked(newlyAcked);
		if (!progressed) {
			this.noteError("the server accepted a batch without advancing any stream");
			return "retry";
		}
		if (this.budget < MAX_BATCH_BYTES && ++this.acceptedStreak >= BUDGET_RECOVERY_STREAK) {
			this.budget = Math.min(MAX_BATCH_BYTES, this.budget + BUDGET_RECOVERY_STEP);
			this.acceptedStreak = 0;
		}
		return "progress";
	}

	/** Moves fully uploaded streams that no live process has open out of the startup scan. */
	private async archive(): Promise<void> {
		const retire = async (stream: Stream) => {
			if (stream.open > 0 || !(await this.available(stream))) return;
			const { state } = stream;
			if (state.stopped || stream.documentsDue || [...this.documents.values()].some((document) => document.streamKey === state.key)) return;
			const size = await sourceSize(state.path);
			// It may have been opened here since the first check.
			if (stream.open > 0 || (size !== undefined && size !== state.length)) return;
			// Pi never wrote a file for a session without a conversation.
			if (size === undefined && state.length === 0) await this.store.deleteStream(state.key);
			else await this.store.archiveStream(state);
			// Opened here meanwhile, its next write brings the cursor back.
			if (stream.open > 0) return;
			this.streams.delete(state.key);
			this.herderRuns.delete(state.key);
		};
		for (const stream of [...this.streams.values()]) {
			try { await retire(stream); } catch (error) { this.skip(stream, error); }
		}
	}
}

const UPLOADER = Symbol.for("pi-extensions.pika.uploader");
const shared = globalThis as { [UPLOADER]?: Uploader };

/**
 * The process-wide uploader for these options. A different configuration, a 401, or `fresh` replaces
 * it; the replacement takes over its open streams.
 */
export function acquireUploader(options: UploaderOptions, fresh = false): Uploader {
	const current = shared[UPLOADER];
	if (!fresh && current && !current.isClosed && !current.isHalted
		&& current.options.url === options.url && current.options.token === options.token && current.options.dir === options.dir) return current;
	const uploader = new Uploader(options, current);
	shared[UPLOADER] = uploader;
	return uploader;
}

export function currentUploader(): Uploader | undefined {
	const current = shared[UPLOADER];
	return current && !current.isClosed ? current : undefined;
}

/** Stops and forgets the process-wide uploader; its state stays on disk. */
export async function releaseUploader(uploader: Uploader): Promise<void> {
	if (shared[UPLOADER] === uploader) delete shared[UPLOADER];
	await uploader.stop();
}
