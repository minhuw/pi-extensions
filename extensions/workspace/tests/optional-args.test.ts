import { realpathSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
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
let harness: WorkspaceSessionHarness | undefined;

beforeEach(async () => {
	sandbox = await createWorkspaceSandbox("pi-workspace-optional-args-");
	cwd = realpathSync(sandbox.projectCwd);
	const { agentDir, sessionDir } = sandbox;
	harness = await startWorkspaceSession({ cwd, agentDir, sessionDir, sandbox: false });
});

afterEach(async () => {
	try {
		await harness?.dispose();
	} finally {
		harness = undefined;
		await sandbox.cleanup();
	}
});

/** A real tool call through Pi's argument preparation and validation. */
async function workspace(args: Record<string, string | number>) {
	const { faux, session, toolResults } = harness!;
	faux.setResponses([fauxAssistantMessage([fauxToolCall("workspace", args)]), fauxAssistantMessage("done")]);
	const count = toolResults().length;
	await session.prompt("go");
	const results = toolResults().slice(count);
	expect(results).toHaveLength(1);
	return results[0]!;
}

it("lists workspaces when the other fields are blank", async () => {
	const result = await workspace({ action: "list", name: "", purpose: "", ttlHours: "" });
	expect(result).toMatchObject({ isError: false, text: expect.stringContaining("No workspaces in") });
});

it("creates with the default retention and no purpose when both are blank", async () => {
	const result = await workspace({ action: "create", name: "exp", purpose: " ", ttlHours: "" });
	expect(result.isError).toBe(false);
	expect(result.text).toContain("on release or 24h after the owning session closes");
	const [entry] = await readRegistry(cwd);
	expect(entry).toMatchObject({ name: "exp", disposable: true, managedId: expect.any(String), ttlMs: 24 * 3600_000 });
	expect(entry).not.toHaveProperty("purpose");
});

it("keeps ttlHours 0", async () => {
	const result = await workspace({ action: "create", name: "exp", purpose: "try it", ttlHours: 0 });
	expect(result.isError).toBe(false);
	expect(result.text).toContain("on release or as soon as the owning session closes");
	expect(await readRegistry(cwd)).toMatchObject([{ name: "exp", purpose: "try it", disposable: true, ttlMs: 0 }]);
});

it.each(["create", "release", "pin", "unpin"])("reports the missing name when %s gets a blank one", async (action) => {
	expect(await workspace({ action, name: " " })).toEqual({ isError: true, text: `Workspace "name" is required for action "${action}".` });
	expect(await readRegistry(cwd)).toEqual([]);
});
