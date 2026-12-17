import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureWorkspacesClosure } from "../policy.ts";
import { handleRecoverCommand } from "../recover-command.ts";
import { listRecoveries, saveRecovery } from "../recovery.ts";
import { readRegistry, registryFilePath, registryLockFilePath, writeRegistry } from "../registry.ts";

let cwd: string;
let root: string;
const payload = "private-test-payload";
const filename = "private-file-name";

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "pi-recover-command-"));
	const agentDir = path.join(cwd, "agent");
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	expect(getAgentDir()).toBe(agentDir);
	root = await ensureWorkspacesClosure(cwd);
});

afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await fs.rm(cwd, { recursive: true, force: true });
});

async function save(workspaceName = "experiment") {
	await fs.mkdir(path.join(root, workspaceName));
	await fs.writeFile(path.join(root, workspaceName, filename), payload);
	return saveRecovery({ projectCwd: cwd, workspaceName, paths: [filename] });
}

function command(hasUI = true) {
	const notify = vi.fn<ExtensionCommandContext["ui"]["notify"]>();
	const select = vi.fn<ExtensionCommandContext["ui"]["select"]>().mockResolvedValue(undefined);
	const confirm = vi.fn<ExtensionCommandContext["ui"]["confirm"]>().mockResolvedValue(false);
	const ctx = { cwd, hasUI, ui: { notify, select, confirm } } as unknown as ExtensionCommandContext;
	return { notify, select, confirm, run: (...args: string[]) => handleRecoverCommand(args, ctx) };
}

it("lists recovery metadata without prompting when empty or headless", async () => {
	const empty = command();
	await empty.run();
	expect(empty.notify).toHaveBeenCalledWith(expect.stringMatching(/no recovery/i), "info");
	expect(empty.select).not.toHaveBeenCalled();
	const saved = await save();
	const headless = command(false);
	await headless.run();
	const message = headless.notify.mock.calls[0]![0];
	for (const value of [saved.workspaceName, saved.id, saved.createdAt, `${saved.sizeBytes} B`]) expect(message).toContain(value);
	expect(message).not.toContain(payload);
	expect(message).not.toContain(filename);
	expect(headless.select).not.toHaveBeenCalled();
	expect(headless.confirm).not.toHaveBeenCalled();
	expect(await listRecoveries(cwd)).toEqual([saved]);
});

it.each(["cancel", "keep", "decline", "confirm"])("discards only one selected and confirmed copy (%s)", async (action) => {
	const first = await save();
	const second = await save("another");
	const { run, select, confirm, notify } = command();
	const locked = () => existsSync(registryLockFilePath(cwd));
	select.mockImplementation(async (_title, choices) => {
		expect(locked()).toBe(false);
		expect(choices[0]).toMatch(/keep/i);
		if (action === "cancel") return;
		if (action === "keep") return choices[0];
		return choices.find((choice) => choice.includes(first.id));
	});
	confirm.mockImplementation(async () => {
		expect(locked()).toBe(false);
		return action === "confirm";
	});
	const locks: boolean[] = [];
	const unlink = fs.unlink;
	vi.spyOn(fs, "unlink").mockImplementation(async (file) => {
		locks.push(locked());
		return unlink(file);
	});
	await run();
	expect(select).toHaveBeenCalledTimes(1);
	if (action === "cancel" || action === "keep") expect(confirm).not.toHaveBeenCalled();
	else {
		expect(confirm).toHaveBeenCalledTimes(1);
		expect(confirm.mock.calls[0]!.join(" ")).toContain(first.id);
	}
	const remaining = await listRecoveries(cwd);
	if (action === "confirm") {
		expect(remaining).toEqual([second]);
		expect(locks.length).toBeGreaterThan(0);
		expect(locks.every(Boolean)).toBe(true);
	} else {
		expect(remaining).toHaveLength(2);
		expect(locks).toEqual([]);
	}
	expect(JSON.stringify([notify.mock.calls, select.mock.calls, confirm.mock.calls])).not.toMatch(/private-(test-payload|file-name)/);
});

it("refuses a stale discard confirmation when the same content was saved again", async () => {
	const saved = await save();
	const { run, select, confirm, notify } = command();
	select.mockImplementation(async (_title, choices) => choices.find((choice) => choice.includes(saved.id)));
	confirm.mockImplementation(async () => {
		// A new copy with identical content has the same id and a different creation time.
		const manifest = path.join(root, ".recovery", saved.id, "manifest.json");
		const raw = await fs.readFile(manifest, "utf8");
		await fs.writeFile(manifest, raw.replace(saved.createdAt, "2025-01-01T00:00:00.000Z"));
		return true;
	});
	await run();
	expect(notify).toHaveBeenLastCalledWith(expect.any(String), "error");
	expect(await listRecoveries(cwd)).toMatchObject([{ id: saved.id }]);
});

it("reserves an exclusive pinned destination before copying, skips occupied names and supports repeated restores", async () => {
	const saved = await save();
	const base = `recovered-${saved.id.slice(0, 12)}`;
	const occupied = path.join(root, base);
	await fs.mkdir(occupied);
	await fs.writeFile(path.join(occupied, "other"), "keep");
	const reserved = { name: `${base}-2`, path: `${occupied}-2`, createdAt: saved.createdAt, lastAccessedAt: saved.createdAt, pinned: false, ttlMs: 0 };
	await writeRegistry(cwd, [reserved]);
	const { run, notify, select } = command();
	const writes: { pinned: boolean | undefined; locked: boolean }[] = [];
	const open = fs.open;
	vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
		if (flags === "wx") {
			const entry = (await readRegistry(cwd)).find((item) => item.path === path.dirname(String(file)));
			writes.push({ pinned: entry?.pinned, locked: existsSync(registryLockFilePath(cwd)) });
		}
		return open(file, flags, mode);
	});
	await run(saved.id.slice(0, 8));
	await run(saved.id);
	expect(writes).toEqual([{ pinned: true, locked: false }, { pinned: true, locked: false }]);
	expect(await fs.readFile(path.join(occupied, "other"), "utf8")).toBe("keep");
	const [existing, ...restored] = await readRegistry(cwd);
	expect(existing).toEqual(reserved);
	expect(restored).toHaveLength(2);
	for (const entry of restored) {
		expect(entry.pinned).toBe(true);
		expect(await fs.readFile(path.join(entry.path, filename), "utf8")).toBe(payload);
		expect(notify).toHaveBeenCalledWith(expect.stringContaining(entry.name), "info");
	}
	expect(await listRecoveries(cwd)).toEqual([saved]);
	expect(select).not.toHaveBeenCalled();
});

it("rejects invalid, unknown and ambiguous prefixes without echoing arbitrary input", async () => {
	const prefixes = new Set<string>();
	let prefix = "";
	// At most 17 copies are needed to guarantee a shared first hex digit.
	for (let i = 0; i < 17; i++) {
		prefix = (await save(`trial-${i}`)).id[0]!;
		if (prefixes.has(prefix)) break;
		prefixes.add(prefix);
	}
	const { run, notify, select } = command();
	for (const args of [[prefix], ["0".repeat(64)], ["../" + payload], ["bad", "args"], [""]]) {
		await run(...args);
		expect(notify).toHaveBeenLastCalledWith(expect.any(String), "warning");
	}
	expect(notify.mock.calls[0]![0]).toMatch(/ambiguous/i);
	expect(JSON.stringify(notify.mock.calls)).not.toContain(payload);
	expect(select).not.toHaveBeenCalled();
	expect(await readRegistry(cwd)).toEqual([]);
});

it("cleans up its own reservation after a failed copy and lets the user retry", async () => {
	const saved = await save();
	const { notify, run } = command();
	const open = fs.open;
	const spy = vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
		if (flags === "wx") throw Object.assign(new Error(payload), { code: "ENOSPC" });
		return open(file, flags, mode);
	});
	await run(saved.id);
	expect(notify).toHaveBeenCalledWith(expect.any(String), "error");
	expect(JSON.stringify(notify.mock.calls)).not.toContain(payload);
	expect(await readRegistry(cwd)).toEqual([]);
	expect(await listRecoveries(cwd)).toEqual([saved]);
	spy.mockRestore();
	await run(saved.id);
	expect(await readRegistry(cwd)).toMatchObject([{ name: `recovered-${saved.id.slice(0, 12)}`, pinned: true }]);
});

it("reports errors without disclosing corrupt registry data and keeps the recovery copy", async () => {
	const saved = await save();
	await fs.writeFile(registryFilePath(cwd), `{"${payload}":`);
	const { notify, run } = command();
	await run(saved.id);
	expect(notify).toHaveBeenCalledWith(expect.any(String), "error");
	expect(JSON.stringify(notify.mock.calls)).not.toContain(payload);
	expect(await listRecoveries(cwd)).toEqual([saved]);
	expect((await fs.readdir(root)).filter((name) => name.startsWith("recovered-"))).toEqual([]);
});
