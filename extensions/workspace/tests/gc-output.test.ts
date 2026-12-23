import { existsSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createEventBus, SessionManager } from "@earendil-works/pi-coding-agent";
import { SANDBOX_ENTRY } from "../../sandbox-contract.ts";
import type {
	ExtensionAPI, ExtensionCommandContext, ExtensionHandler, ExtensionToolContext, RegisteredCommand, SessionStartEvent, ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import workspaceExtension, { buildWorkspaceSystemPromptSection, settleWorkspaceSweeps, type WorkspaceToolParameters } from "../index.ts";
import { workspacesDir } from "../policy.ts";
import { listRecoveries } from "../recovery.ts";
import * as registry from "../registry.ts";
import * as removal from "../removal.ts";
import { createRecordingUi, createWorkspaceSandbox, type WorkspaceSandbox } from "./support/session-harness.ts";

let sandbox: WorkspaceSandbox;

beforeEach(async () => {
	sandbox = await createWorkspaceSandbox("pi-gc-output-");
});

afterEach(async () => {
	vi.restoreAllMocks();
	await sandbox.cleanup();
});

function register(...choices: string[]) {
	const ui = createRecordingUi(async () => choices.shift());
	const sessionManager = SessionManager.inMemory(sandbox.projectCwd);
	sessionManager.appendCustomEntry(SANDBOX_ENTRY, { enabled: false });
	const ctx = { sessionManager, cwd: sandbox.projectCwd, mode: "rpc", hasUI: true, ui: ui.context } as unknown as ExtensionCommandContext & ExtensionToolContext;
	const appendEntry = vi.fn();
	let start!: ExtensionHandler<SessionStartEvent>;
	let tool!: ToolDefinition<typeof WorkspaceToolParameters>;
	let command!: RegisteredCommand;
	workspaceExtension({
		events: createEventBus(),
		on(event: string, handler: typeof start) { if (event === "session_start") start = handler; },
		registerTool(definition: typeof tool) { tool = definition; },
		registerCommand(name: string, definition: typeof command) { if (name === "workspace") command = definition; },
		appendEntry,
	} as unknown as ExtensionAPI);
	return {
		ui, appendEntry, description: tool.description,
		async start() {
			await start({ type: "session_start", reason: "startup" }, ctx);
			await settleWorkspaceSweeps();
		},
		async run(args: string) {
			await command.handler(args, ctx);
			return ui.noteMessages.at(-1)!;
		},
		async tool(action: "list" | "release" | "create" | "pin" | "unpin") {
			const result = await tool.execute("call", { action, name: "demo" }, undefined, undefined, ctx);
			const [part] = result.content;
			if (part.type !== "text") throw new Error("Expected workspace text");
			return { text: part.text, details: result.details };
		},
	};
}

async function scratch(cwd: string, text: string) {
	const { entry } = await registry.touchWorkspace(cwd, { name: "demo", source: "tool", ttlMs: 0 });
	await writeFile(join(entry.path, "private-name"), text);
	return entry;
}

it("explains the lifecycle and skips scanning active and pinned workspaces", async () => {
	const h = register();
	await h.start();
	const scan = vi.spyOn(removal, "inspectRemoval");
	const created = await h.tool("create");
	for (const text of [h.description, buildWorkspaceSystemPromptSection(sandbox.projectCwd), created.text]) {
		expect(text).toMatch(/release.*24h/);
		expect(text).toMatch(/permanently deletes.*uncommitted.*unpushed.*without backup/);
		expect(text).toMatch(/pin important work.*move permanent results out.*release/i);
	}
	const dir = join(workspacesDir(sandbox.projectCwd), "demo");
	await writeFile(join(dir, "private-name"), "secret");
	const list = await h.tool("list");
	expect(list.details).toMatchObject({ workspaces: [{ status: "ACTIVE", sizeUnknown: true }] });
	expect(list.text).toMatch(/ACTIVE.*size unknown.*GC would keep/);
	expect(await h.run("gc --yes")).toContain("demo (ACTIVE, size unknown)");
	expect((await h.tool("pin")).text).toContain("until you unpin");
	const release = await h.tool("release");
	expect(release.details).toMatchObject({ status: "PINNED", removed: false, sizeUnknown: true });
	expect(release.text).not.toMatch(/released|delete|release it again/i);
	expect(scan).not.toHaveBeenCalled();
	expect((await h.tool("unpin")).text).toContain("without backup");
	expect((await h.tool("release")).text).toContain("permanently without backup");
	expect(scan).toHaveBeenCalled();
	expect(existsSync(dir)).toBe(false);
	expect(await listRecoveries(sandbox.projectCwd)).toEqual([]);
});

it("previews permanent deletion and reports only removed bytes across projects", async () => {
	const h = register();
	await h.start();
	const local = await scratch(sandbox.projectCwd, "secret");
	const other = await scratch(sandbox.outsideDir, "abc");
	const list = await h.tool("list");
	expect(list.details).toMatchObject({ workspaces: [{ status: "SAFE", sizeBytes: 6 }] });
	expect(list.details).not.toHaveProperty("workspaces.0.plan");
	for (const text of [list.text, await h.run("list")]) {
		expect(text).toMatch(/SAFE.*6 B logical.*GC would permanently remove/);
	}
	const preview = await h.run("gc --dry-run");
	expect(preview).toContain("6 B to remove");
	expect(preview).toContain("Would permanently remove (1)");
	expect(preview).toContain("without backup");
	expect(existsSync(local.path)).toBe(true);
	const gc = await h.run("gc --all --yes");
	for (const entry of [local, other]) {
		expect(gc).toContain(entry.path);
		expect(existsSync(entry.path)).toBe(false);
	}
	expect(gc).toContain("9 B removed");
	expect(h.ui.prompts).toEqual([]);
	expect(h.appendEntry).toHaveBeenCalledWith("pi-extensions.workspace", expect.objectContaining({ event: "sweep", trigger: "manual", bytesFreed: 9 }));
	expect(JSON.stringify([list, preview, gc, h.appendEntry.mock.calls])).not.toMatch(/private-name|secret|recovery|artifacts/i);
	for (const cwd of [sandbox.projectCwd, sandbox.outsideDir]) expect(await listRecoveries(cwd)).toEqual([]);
});

it("requires explicit review for an older tool-created workspace, even after a new claim and release", async () => {
	const h = register("Keep for now", "Pin permanently", "Remove anyway");
	await h.start();
	const legacy = await scratch(sandbox.projectCwd, "secret");
	delete legacy.disposable;
	await registry.writeRegistry(sandbox.projectCwd, [legacy]);
	const claim = await h.tool("create");
	expect(claim.text).toContain("manual review");
	expect(claim.details).toMatchObject({ workspace: { managedId: legacy.managedId } });
	const release = await h.tool("release");
	expect(release.details).toMatchObject({ removed: false, status: "REVIEW", sizeBytes: 6 });
	expect(release.text).toContain("/workspace gc");
	expect(release.text).not.toMatch(/release it again|recover/i);
	for (const args of ["gc --dry-run", "gc --yes"]) {
		expect(await h.run(args)).toContain("demo (REVIEW, 6 B logical)");
	}
	expect(h.ui.prompts).toEqual([]);
	expect(await h.run("gc")).toContain("Kept (1)");
	expect(h.ui.prompts[0].title).toMatch(/demo.*6 B logical.*permanently deletes.*uncommitted.*unpushed.*without backup/);
	expect(h.ui.prompts[0].options).toEqual(["Keep for now", "Pin permanently", "Remove anyway"]);
	expect(await h.run("gc")).toContain("Newly pinned (1): demo");
	expect(existsSync(legacy.path)).toBe(true);
	await h.run("unpin demo");
	expect(await h.run("gc")).toContain("6 B removed");
	expect(existsSync(legacy.path)).toBe(false);
	expect(await listRecoveries(sandbox.projectCwd)).toEqual([]);
});

it("separates unknown sizes from the measured review total in a single sweep notice", async () => {
	const h = register();
	const entry = await scratch(sandbox.projectCwd, "secret");
	await writeFile(join(entry.path, ".git"), "gitdir: missing\n");
	const known = registry.WORKSPACE_LIMITS.reviewNoticeThreshold - 1;
	for (let i = 0; i < known; i++) {
		const dir = join(workspacesDir(sandbox.projectCwd), `legacy-${i}`);
		await mkdir(dir);
		await writeFile(join(dir, "draft"), "x");
	}
	await h.start();
	expect(h.ui.notes).toHaveLength(1);
	expect(h.ui.notes[0].message).toContain(`need review (${known} B known, 1 of unknown size)`);
	expect(h.ui.notes[0].message).toContain("/workspace gc");
});

it("surfaces a blocked startup removal once and never offers to override it", async () => {
	const h = register("Remove anyway");
	const entry = await scratch(sandbox.projectCwd, "secret");
	await rename(entry.path, join(sandbox.outsideDir, "original"));
	await mkdir(entry.path);
	await h.start();
	expect(h.ui.notes).toEqual([{ type: "error", message: expect.stringContaining("workspace directory changed") }]);
	expect(h.ui.notes[0].message).toContain("Kept demo (REVIEW, size unknown)");
	const release = await h.tool("release");
	expect(release.details).toMatchObject({ status: "REVIEW", removed: false, removalBlocked: true, sizeUnknown: true });
	expect(release.text).not.toMatch(/release it again|\/workspace gc|recover/i);
	expect(await h.run("gc")).toContain("workspace directory changed");
	expect(h.ui.notes.at(-1)?.type).toBe("warning");
	expect(h.ui.prompts).toEqual([]);
	expect(existsSync(entry.path)).toBe(true);
});
