import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { credentialsRegistry } from "../credentials.ts";
import pikaExtension from "../index.ts";
import { Store } from "../store.ts";
import { currentUploader } from "../uploader.ts";
import { MockIngest, TOKEN } from "./support/ingest-server.ts";
import { startSession, waitFor, Workspace } from "./support/runtime.ts";
import { ScriptedUI } from "./support/ui.ts";

const CREDENTIALS = Symbol.for("pi-extensions.pika.credentials");
const PASTE = "Paste a token";
type CredentialsRegistry = ReturnType<typeof credentialsRegistry>;

let workspace: Workspace;
let ingest: MockIngest;
beforeEach(async () => {
	delete (globalThis as Record<symbol, unknown>)[CREDENTIALS];
	workspace = await Workspace.create();
	ingest = await new MockIngest().start();
});
afterEach(async () => {
	delete process.env.PIKA_DISABLED;
	await ingest.stop();
	await workspace.cleanup();
});

/** The registry as another extension sees it: created first, with a listener that counts changes. */
function observe(): { registry: CredentialsRegistry; changes: (string | undefined)[] } {
	const registry = ((globalThis as Record<symbol, CredentialsRegistry | undefined>)[CREDENTIALS] ??= { current: undefined, listeners: new Set() });
	const changes: (string | undefined)[] = [];
	registry.listeners.add(() => { changes.push(registry.current?.url); });
	return { registry, changes };
}

async function run(ui: ScriptedUI, commands: string[]): Promise<void> {
	const h = await startSession({ workspace, extensions: [pikaExtension], ui: ui.context() });
	try {
		for (const text of commands) await h.session.prompt(text);
		expect(h.errors).toEqual([]);
	} finally { await h.shutdown(); }
}

it("publishes the url, token, and exclude patterns when enabled, and notifies only on a change", async () => {
	const { registry, changes } = observe();
	const secret = join(workspace.root, "secret");
	await workspace.enable(ingest.url, { exclude: [secret] });
	await run(new ScriptedUI(), []);
	expect(registry.current).toMatchObject({ url: ingest.url, token: TOKEN });
	expect(registry.current!.isExcluded(join(secret, "deep"))).toBe(true);
	expect(registry.current!.isExcluded(workspace.cwd)).toBe(false);
	expect(changes).toEqual([ingest.url]);

	// Another session with the same configuration changes nothing.
	const before = registry.current;
	await run(new ScriptedUI(), []);
	expect(registry.current).toBe(before);
	expect(changes).toEqual([ingest.url]);

	// A changed exclude list is a change.
	await workspace.enable(ingest.url);
	await run(new ScriptedUI(), []);
	expect(registry.current!.isExcluded(join(secret, "deep"))).toBe(false);
	expect(changes).toEqual([ingest.url, ingest.url]);
});

it("leaves the registry empty when unconfigured and clears it when PIKA_DISABLED=1", async () => {
	const { registry, changes } = observe();
	await run(new ScriptedUI(), []);
	expect(registry.current).toBeUndefined();
	expect(changes).toEqual([]);

	await workspace.enable(ingest.url);
	await run(new ScriptedUI(), []);
	expect(registry.current?.url).toBe(ingest.url);
	process.env.PIKA_DISABLED = "1";
	await run(new ScriptedUI(), []);
	expect(registry.current).toBeUndefined();
	expect(changes).toEqual([ingest.url, undefined]);
});

it("follows /pika login to another server and /pika logout", async () => {
	const other = await new MockIngest().start();
	try {
		const { registry, changes } = observe();
		await workspace.enable(ingest.url);
		const ui = new ScriptedUI();
		ui.inputs = [other.url, TOKEN];
		ui.choices = [PASTE];
		await run(ui, ["/pika login", "/pika logout"]);
		expect(ui.messages.some((message) => message.startsWith(`Logged in to ${other.url}`))).toBe(true);
		expect(changes).toEqual([ingest.url, other.url, undefined]);
		expect(registry.current).toBeUndefined();
	} finally { await other.stop(); }
});

it("leaves the spool alone after /pika logout, even when the login's uploader was still starting", async () => {
	await workspace.enable(ingest.url);
	const ui = new ScriptedUI();
	ui.inputs = [ingest.url, TOKEN];
	ui.choices = [PASTE];
	const h = await startSession({ workspace, extensions: [pikaExtension], ui: ui.context() });
	let open!: () => void;
	const opened = new Promise<void>((resolve) => { open = resolve; });
	try {
		// The first uploader opens the session's stream, so nothing is queued on the login's uploader.
		const cursors = () => readdir(join(workspace.pikaDir, "streams")).catch(() => []);
		await waitFor(async () => (await cursors()).some((name) => name.endsWith(".json")), 5_000, "the stream's cursor");
		const first = currentUploader();
		const init = Store.prototype.init;
		const held = vi.spyOn(Store.prototype, "init").mockImplementation(async function (this: Store, ...args) {
			await opened;
			await init.apply(this, args);
		});
		await h.session.prompt("/pika login");
		const second = currentUploader()!;
		expect(second).not.toBe(first);
		await waitFor(() => held.mock.calls.length === 1, 5_000, "the login's uploader to start");

		await h.session.prompt("/pika logout");
		await rm(join(workspace.pikaDir, "spool"), { recursive: true });
		open();
		await second.ready;
		expect(await readdir(workspace.pikaDir)).not.toContain("spool");
		expect(h.errors).toEqual([]);
	} finally {
		open();
		await h.shutdown();
		vi.restoreAllMocks();
	}
});

it("lets the registry be created by either side first", async () => {
	await workspace.enable(ingest.url);
	await run(new ScriptedUI(), []);
	const registry = (globalThis as Record<symbol, CredentialsRegistry | undefined>)[CREDENTIALS];
	expect(registry?.current?.url).toBe(ingest.url);
	expect(registry?.listeners).toBeInstanceOf(Set);
});
