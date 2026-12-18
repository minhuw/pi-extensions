import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { join, relative } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, beforeEach, expect, it } from "vitest";
import { policyFilePath } from "../policy.ts";
import { inspectApproval } from "../sandbox-grants.ts";
import { createWorkspaceSandbox, startWorkspaceSession, type WorkspaceSandbox, type WorkspaceSessionHarness } from "./support/session-harness.ts";

let fixture: WorkspaceSandbox;
let main: string, linked: string;
let h: WorkspaceSessionHarness;

function git(cwd: string, ...args: string[]) {
	return execFileSync("git", ["-C", cwd, ...args], {
		env: { PATH: process.env.PATH, HOME: fixture.sandboxRoot, GIT_CONFIG_NOSYSTEM: "1" }, encoding: "utf8", stdio: "pipe",
	}).trimEnd();
}

beforeEach(async () => {
	fixture = await createWorkspaceSandbox("pi-direct-git-");
	main = fs.realpathSync.native(fixture.projectCwd);
	// Place the common directory outside the linked checkout's first temp path component.
	linked = fs.realpathSync.native(fs.mkdtempSync("/tmp/pi-direct-linked-"));
	git(main, "init", "-q");
	git(main, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "base", "--allow-empty");
	git(main, "worktree", "add", "--detach", linked);
});

afterEach(async () => {
	await h?.dispose();
	fs.rmSync(linked, { recursive: true, force: true });
	await fixture.cleanup();
});

async function start(cwd: string, sandbox = true, choices: string[] = []) {
	fs.mkdirSync(cwd, { recursive: true });
	h = await startWorkspaceSession({ cwd, sandbox, choices, agentDir: fixture.agentDir, sessionDir: fixture.sessionDir });
}

it.each(["main", "linked"])("asks before write and edit in parent %s Git metadata until checkout approval", async (kind) => {
	const top = kind === "main" ? main : linked;
	const admin = join(git(top, "rev-parse", "--absolute-git-dir"), "write-marker");
	const shared = join(main, ".git", "edit-marker");
	fs.writeFileSync(shared, "original");
	await start(join(top, "sub"));
	async function writeMarkers() {
		h.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: admin, content: "created" })]),
			fauxAssistantMessage([fauxToolCall("edit", { path: shared, edits: [{ oldText: "original", newText: "edited" }] })]),
			fauxAssistantMessage("done"),
		]);
		await h.session.prompt("update the two markers");
	}
	await writeMarkers();
	expect(h.toolResults().map(({ isError }) => isError)).toEqual([true, true]);
	for (const result of h.toolResults()) expect(result.text).toContain(`/workspace allow ${top}.`);
	expect(h.prompts).toEqual([admin, shared].map((file) => `Allow write outside workspace (${file})?`));
	expect(fs.existsSync(admin)).toBe(false);
	expect(fs.readFileSync(shared, "utf8")).toBe("original");
	const alias = join(main, ".GIT", "edit-marker");
	if (fs.existsSync(alias)) expect(await guard("edit", alias)).toMatchObject({ block: true });

	const prompts = h.prompts.length;
	await h.session.prompt(`/workspace allow ${top}`);
	await writeMarkers();
	expect(h.prompts).toHaveLength(prompts);
	expect(fs.readFileSync(admin, "utf8")).toBe("created");
	expect(fs.readFileSync(shared, "utf8")).toBe("edited");
	expect(h.errors).toEqual([]);
});

function guard(toolName: "write" | "edit", path: string) {
	return h.session.extensionRunner.emitToolCall({ type: "tool_call", toolCallId: "direct", toolName, input: { path } });
}

it("honors exact file and one-time approvals without reopening the checkout through a broader grant", async () => {
	const cwd = join(main, "sub");
	await start(cwd, true, ["Allow once"]);
	const exact = join(main, ".git", "exact");
	fs.writeFileSync(exact, "seed");
	fs.writeFileSync(policyFilePath(cwd), JSON.stringify({ grants: [inspectApproval(fixture.sandboxRoot), inspectApproval(exact)] }));
	expect(await guard("edit", exact)).toBeUndefined();
	expect(await guard("write", "../.git/other")).toBeUndefined();
	expect(await guard("edit", "../.git/other")).toMatchObject({ block: true });
	expect(await guard("write", "../sibling")).toMatchObject({ block: true });
	expect(await guard("write", "local")).toBeUndefined();
	expect(h.ui.prompts[0]?.options).toEqual(["Allow once", "Deny"]);
	expect(h.prompts).toHaveLength(3);
});

it.each([
	{ sandbox: true, subdir: "" },
	{ sandbox: false, subdir: "sub" },
])("keeps linked Git access at the root or with protection off ($sandbox, $subdir)", async ({ sandbox, subdir }) => {
	const cwd = join(linked, subdir);
	await start(cwd, sandbox);
	// Relative traversal excludes the ordinary temporary-file allowance. Only emit guard events for devices.
	expect(await guard("edit", relative(cwd, join(main, ".git", "config")))).toBeUndefined();
	expect(h.prompts).toEqual([]);
	for (const tool of ["write", "edit"] as const) expect(await guard(tool, "/dev/null")).toMatchObject({ block: true });
});
