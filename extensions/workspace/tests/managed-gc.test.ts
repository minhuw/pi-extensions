import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { readRegistry } from "../registry.ts";
import {
	createWorkspaceSandbox,
	startWorkspaceSession,
	type WorkspaceSandbox,
	type WorkspaceSessionHarness,
} from "./support/session-harness.ts";

let sandbox: WorkspaceSandbox;
let cwd: string;
let root: string;
let current: WorkspaceSessionHarness | undefined;

beforeEach(async () => {
	sandbox = await createWorkspaceSandbox("pi-managed-gc-");
	cwd = realpathSync(sandbox.projectCwd);
	root = join(cwd, ".pi", "workspaces");
	for (const key of Object.keys(process.env)) if (key.startsWith("GIT_")) vi.stubEnv(key, undefined);
	vi.stubEnv("HOME", sandbox.sandboxRoot);
	vi.stubEnv("GIT_CONFIG_GLOBAL", devNull);
	vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
});

afterEach(async () => {
	try {
		await current?.dispose();
	} finally {
		current = undefined;
		vi.unstubAllEnvs();
		await sandbox.cleanup();
	}
});

async function start(binding: "ui" | "headless" = "ui") {
	const { agentDir, sessionDir } = sandbox;
	const h = await startWorkspaceSession({ cwd, agentDir, sessionDir, binding, sandbox: false });
	current = h;
	async function workspace(action: "create" | "release", name: string, ttlHours?: number) {
		const call = fauxToolCall("workspace", { action, name, ...(ttlHours === undefined ? {} : { ttlHours }) });
		h.faux.setResponses([fauxAssistantMessage([call]), fauxAssistantMessage("done")]);
		const count = h.toolResults().length;
		await h.session.prompt(action);
		const results = h.toolResults().slice(count);
		expect(results).toMatchObject([{ isError: false }]);
		return results[0].text;
	}
	return { ...h, workspace };
}

function git(...args: string[]) {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function checkout(dir: string, kind: "clone" | "worktree") {
	expect(readdirSync(dir)).toEqual([]);
	git("init", "-b", "main");
	writeFileSync(join(cwd, ".gitignore"), "node_modules/\n.env\n");
	writeFileSync(join(cwd, "package-lock.json"), "{}\n");
	git("add", ".gitignore", "package-lock.json");
	git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "seed");
	if (kind === "worktree") git("worktree", "add", "-b", "experiment", dir, "HEAD");
	else git("clone", cwd, dir);
	return git("-C", dir, "rev-parse", "HEAD");
}

async function expectPermanentlyRemoved(source: string) {
	expect(existsSync(source)).toBe(false);
	expect(await readRegistry(cwd)).toEqual([]);
	expect(existsSync(join(root, ".recovery"))).toBe(false);
}

it("warns about permanent deletion and respects the 24h default, explicit zero and pins after close", async () => {
	const owner = await start("headless");
	const defaultMessage = await owner.workspace("create", "default");
	const zeroMessage = await owner.workspace("create", "immediate", 0);
	for (const message of [defaultMessage, zeroMessage]) {
		expect(message).toMatch(/permanently deletes .*without backup/);
		expect(message).toContain("uncommitted");
		expect(message).toContain("unpushed");
		expect(message).toMatch(/pin/i);
	}
	await owner.workspace("create", "pinned", 0);
	await owner.session.prompt("/workspace pin pinned");
	expect(owner.errors).toEqual([]);
	await owner.dispose();

	const closed = { disposable: true, managedId: expect.any(String), closedAt: expect.any(String) };
	expect(await readRegistry(cwd)).toMatchObject([
		{ ...closed, name: "default", ttlMs: 24 * 3600_000, pinned: false },
		{ ...closed, name: "immediate", ttlMs: 0, pinned: false },
		{ ...closed, name: "pinned", ttlMs: 0, pinned: true },
	]);
	const h = await start();
	expect(h.errors).toEqual([]);
	expect((await readRegistry(cwd)).map((entry) => entry.name).sort()).toEqual(["default", "pinned"]);
	expect(existsSync(join(root, "default"))).toBe(true);
	expect(existsSync(join(root, "pinned"))).toBe(true);
	expect(existsSync(join(root, "immediate"))).toBe(false);
});

it.each(["clone", "worktree"] as const)("permanently removes a dirty disposable %s on release", async (kind) => {
	const h = await start();
	const dir = join(root, kind);
	await h.workspace("create", kind);
	const base = checkout(dir, kind);
	mkdirSync(join(dir, "node_modules"));
	writeFileSync(join(dir, "node_modules", "dependency.js"), "module.exports = 1;\n");
	writeFileSync(join(dir, ".env"), "LOCAL=fixture\n");
	writeFileSync(join(dir, "result.txt"), "result\n");
	writeFileSync(join(dir, "package-lock.json"), "edited\n");
	expect(git("-C", dir, "status", "--porcelain", "--ignored=matching").split("\n").sort()).toEqual([
		"!! .env", "!! node_modules/", "?? result.txt", "M package-lock.json",
	]);

	const release = await h.workspace("release", kind);
	expect(release).toContain("Released and removed workspace");
	expect(release).not.toContain("/workspace recover");
	await expectPermanentlyRemoved(dir);
	expect(git("rev-parse", kind === "worktree" ? "refs/heads/experiment" : "refs/heads/main")).toBe(base);
	expect(git("worktree", "list", "--porcelain", "-z")).not.toContain(`worktree ${dir}\0`);
});

it.each(["manual GC", "startup sweep"])("permanently deletes expired scratch data after %s", async (trigger) => {
	// Only a UI owner stamps the sweep interval, leaving the next startup sweep due in the headless case.
	const owner = await start(trigger === "manual GC" ? "ui" : "headless");
	await owner.workspace("create", "scratch", 0);
	const dir = join(root, "scratch");
	const bytes = Buffer.from([0, 255, 10]);
	writeFileSync(join(dir, "output.bin"), bytes);
	await owner.dispose();
	expect(await readRegistry(cwd)).toMatchObject([{ name: "scratch", ttlMs: 0, closedAt: expect.any(String) }]);

	const h = await start();
	if (trigger === "manual GC") {
		await h.session.prompt("/workspace gc --dry-run");
		expect(h.notes.join("\n")).toContain("scratch");
		expect(readFileSync(join(dir, "output.bin"))).toEqual(bytes);
		expect(existsSync(join(root, ".recovery"))).toBe(false);
		await h.session.prompt("/workspace gc --yes");
	}
	expect(h.prompts).toEqual([]);
	expect(h.errors).toEqual([]);
	await expectPermanentlyRemoved(dir);
});

it("keeps adopted data through release and gc --yes", async () => {
	const h = await start();
	const name = "adopted";
	const dir = join(root, name);
	mkdirSync(dir);
	writeFileSync(join(dir, "result.txt"), "original\n");
	const created = await h.workspace("create", name, 0);
	const [adopted] = await readRegistry(cwd);
	expect(adopted.managedId).toBeUndefined();
	expect(adopted.disposable).toBeUndefined();
	expect(created).toContain("manual review");
	expect(await h.workspace("release", name)).toContain("/workspace gc");
	await h.session.prompt("/workspace gc --yes");
	expect(h.errors).toEqual([]);
	expect(await readRegistry(cwd)).toMatchObject([{ name, releasedAt: expect.any(String) }]);
	expect(readFileSync(join(dir, "result.txt"), "utf8")).toBe("original\n");
	expect(existsSync(join(root, ".recovery"))).toBe(false);
});
