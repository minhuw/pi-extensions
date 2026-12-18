import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createEventBus, SessionManager } from "@earendil-works/pi-coding-agent";
import { SANDBOX_ENTRY } from "../../sandbox-contract.ts";
import type {
	ExtensionAPI, ExtensionCommandContext, ExtensionHandler, ExtensionToolContext, RegisteredCommand, SessionStartEvent, ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import workspaceExtension, { settleWorkspaceSweeps, type WorkspaceToolParameters } from "../index.ts";
import * as recovery from "../recovery.ts";
import * as registry from "../registry.ts";
import { createRecordingUi, createWorkspaceSandbox, type WorkspaceSandbox } from "./support/session-harness.ts";

let sandbox: WorkspaceSandbox;

beforeEach(async () => {
	sandbox = await createWorkspaceSandbox("pi-gc-output-");
});

afterEach(async () => {
	vi.restoreAllMocks();
	await sandbox.cleanup();
});

function register() {
	const ui = createRecordingUi();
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
		ui, appendEntry,
		async start() {
			await start({ type: "session_start", reason: "startup" }, ctx);
			await settleWorkspaceSweeps();
		},
		async run(args: string) {
			await command.handler(args, ctx);
			return ui.noteMessages.at(-1)!;
		},
		async tool(action: "list" | "release") {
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

it("shows artifact and recovery estimates without exposing the list inspection", async () => {
	const h = register();
	await h.start();
	const entry = await scratch(sandbox.projectCwd, "secret");
	vi.spyOn(registry, "inspectWorkspaceSafety").mockResolvedValue({
		entry, status: "SAFE", reasons: ["save local files for recovery before removal", "discard ignored build artifacts"],
		sizeBytes: 42, isWorktree: false, snapshot: "internal-hash",
		inventory: { eligible: true, files: ["private-name"], artifacts: ["node_modules", "target"], preserveBytes: 6, discardBytes: 31 },
	});
	const list = await h.tool("list");
	expect(list.details).toMatchObject({ workspaces: [{ status: "SAFE", reasons: expect.any(Array) }] });
	expect(JSON.stringify(list)).not.toMatch(/private-name|internal-hash|secret/);
	for (const text of [list.text, await h.run("list"), await h.run("gc --dry-run")]) {
		for (const value of ["node_modules/", "target/", "31 B", "6 B", "42 B"]) expect(text).toContain(value);
		expect(text).toMatch(/permanently discard/i);
		expect(text).toMatch(/hand-written/i);
		expect(text).not.toMatch(/saved|removed workspace|private-name|secret/i);
	}
	const gc = await h.run("gc --yes");
	const [{ id }] = await recovery.listRecoveries(sandbox.projectCwd);
	expect(gc).toMatch(/42 B removed.*6 B retained in recovery/);
	expect(gc).toMatch(/permanently discarded node_modules\/ and target\/.*31 B/);
	expect(gc).toContain(`/workspace recover ${id}`);
});

it("distinguishes projects and keeps saved bytes separate when verification blocks removal", async () => {
	const h = register();
	await h.start();
	expect(h.ui.notes).toEqual([]);
	const local = await scratch(sandbox.projectCwd, "secret");
	const other = await scratch(sandbox.outsideDir, "abc");
	const verify = vi.spyOn(recovery, "verifyRecovery");
	verify.mockRejectedValueOnce(new Error("verification failed"));
	const release = await h.tool("release");
	const [{ id }] = await recovery.listRecoveries(sandbox.projectCwd);
	expect(release.text).toContain(`/workspace recover ${id}`);
	expect(release.text).toContain("verification failed");
	expect(release.text).not.toMatch(/release it again|delete|discard/i);
	expect(release.details).toMatchObject({ removed: false, status: "REVIEW", recoveryId: id });
	verify.mockRejectedValueOnce(new Error("verification failed"));
	const gc = await h.run("gc --all --yes");
	const [saved] = await recovery.listRecoveries(sandbox.outsideDir);
	for (const value of [local.path, other.path, `/workspace recover ${id}`, `/workspace recover ${saved.id}`, "verification failed"]) {
		expect(gc).toContain(value);
	}
	expect(gc).toMatch(/3 B removed.*9 B retained in recovery/);
	expect(JSON.stringify([release, gc, h.appendEntry.mock.calls])).not.toMatch(/private-name|secret/);
});

it("surfaces blocked startup cleanup once and leaves pinned releases unchanged", async () => {
	const h = register();
	await scratch(sandbox.projectCwd, "secret");
	vi.spyOn(recovery, "verifyRecovery").mockRejectedValueOnce(new Error("verification failed"));
	await h.start();
	const [{ id }] = await recovery.listRecoveries(sandbox.projectCwd);
	expect(h.ui.notes).toEqual([{ type: "error", message: expect.stringContaining("verification failed") }]);
	expect(h.ui.notes[0].message).toContain(`/workspace recover ${id}`);
	await registry.setWorkspacePin(sandbox.projectCwd, "demo", true);
	const release = await h.tool("release");
	expect(release.text).toContain("PINNED");
	expect(release.text).not.toMatch(/released|delete|release it again/i);
});
