import { mkdir, symlink } from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { allowProjectPath, workspacesDir } from "../policy.ts";
import { readRegistry } from "../registry.ts";
import { createWorkspaceSandbox, startWorkspaceSession, type WorkspaceSandbox } from "./support/session-harness.ts";

const recovery = ".pi/workspaces/.recovery";
const manifest = `${recovery}/copy/manifest.json`;
let sandbox: WorkspaceSandbox;

beforeEach(async () => {
	sandbox = await createWorkspaceSandbox("pi-workspace-recovery-guard-");
});

afterEach(async () => {
	await sandbox.cleanup();
});

// Send events to the registered guard without executing the tools or commands.
async function startGuard(binding: "ui" | "headless" | "child" = "ui") {
	const { projectCwd, agentDir, sessionDir } = sandbox;
	const h = await startWorkspaceSession({ sandbox: false, cwd: projectCwd, agentDir, sessionDir, binding, selectHandler: async () => "Allow once" });
	const call = (toolName: string, input: Record<string, unknown>) => h.session.extensionRunner.emitToolCall({
		type: "tool_call", toolCallId: "recovery", toolName, input,
	});
	return { ...h, call };
}

describe("workspace recovery guard", () => {
	it.each(["ui", "headless", "child"] as const)("protects the recovery tree before approvals or registration in %s sessions", async (binding) => {
		const { projectCwd } = sandbox;
		const root = path.join(workspacesDir(projectCwd), ".recovery");
		await allowProjectPath(projectCwd, root);
		await symlink(root, path.join(projectCwd, "copies"));
		await symlink(path.join(root, "copy", "files", "new"), path.join(projectCwd, "missing-link"));
		const h = await startGuard(binding);
		try {
			const calls: [string, Record<string, unknown>][] = [
				["write", { path: recovery }],
				["edit", { path: `@${manifest.toUpperCase()}` }],
				["write", { path: `file://${root}/copy/files/new` }],
				["edit", { path: "copies/copy/files/nested/output" }],
				["write", { path: "missing-link" }],
				["agent_browser", { argv: ["--profile", "copies/copy", "open", "about:blank"] }],
				["agent_browser", { argv: ["screenshot", "out.png"], cwd: recovery }],
				["agent_desktop", { argv: ["--trace=copies/copy/trace", "snapshot"] }],
				["agent_desktop", { argv: ["screenshot", "out.png"], cwd: "copies" }],
				["process_start", { command: "cat in > files/new", cwd: `${recovery}/copy` }],
				["bash", { command: `tee ../outside/log .pi/workspaces/new/file ${manifest}` }],
			];
			for (const exists of [false, true]) {
				if (exists) await mkdir(path.join(root, "copy", "files"), { recursive: true });
				for (const [toolName, input] of calls) {
					expect(await h.call(toolName, input), `${toolName} ${JSON.stringify(input)}`).toMatchObject({
						block: true,
						reason: expect.stringContaining("/workspace recover"),
					});
				}
			}
			expect(h.prompts).toEqual([]);
			expect(await readRegistry(projectCwd)).toEqual([]);
			expect(h.errors).toEqual([]);
		} finally {
			await h.dispose();
		}
	});

	it("blocks shell words, redirections and destructive changes to ancestors", async () => {
		const h = await startGuard();
		try {
			await symlink(workspacesDir(sandbox.projectCwd), path.join(sandbox.projectCwd, "ws"));
			for (const command of [
				`cat input >> ${manifest}`,
				`tee /dev/stderr ${recovery}/copy/files/new`,
				`dd of=${manifest}`,
				`sed -i s/a/b/ ${manifest}`,
				`python3 tool.py --out=${manifest.toUpperCase()}`,
				"env -C ws truncate -s 0 .recovery/copy/files/new",
				`cd ${recovery}/copy && echo x > files/new`,
				"cp -R /tmp/.recovery .pi/workspaces",
				"rm -rf .pi/workspaces",
				"sudo /bin/rm -rf -- .PI",
				"rmdir ws",
				"mv .pi/workspaces old",
				"cd .pi && mv workspaces ../old",
				"rm -rf .pi/workspaces && mkdir -p .pi/workspaces",
			]) {
				for (const toolName of ["bash", "process_start"]) {
					expect(await h.call(toolName, { command }), `${toolName} ${command}`).toMatchObject({
						block: true,
						reason: expect.stringContaining("/workspace recover"),
					});
				}
			}
			expect(h.prompts).toEqual([]);
			expect(h.errors).toEqual([]);
		} finally {
			await h.dispose();
		}
	});

	it("protects the directory entry when a link inside recovery points outside", async () => {
		const h = await startGuard();
		try {
			const root = path.join(workspacesDir(sandbox.projectCwd), ".recovery");
			await mkdir(root);
			await symlink(path.join(sandbox.projectCwd, "ordinary-file"), path.join(root, "link"));
			const calls: [string, Record<string, unknown>][] = [
				["bash", { command: `rm ${recovery}/link` }],
				["bash", { command: `mv ${recovery}/link ordinary` }],
				["bash", { command: `ln -sf file ${recovery}/link` }],
				["bash", { command: `cat input > ${recovery}/link` }],
				["write", { path: `${recovery}/link` }],
				["edit", { path: path.join(root, "link") }],
				["agent_browser", { argv: ["screenshot", `${recovery}/link`] }],
				["agent_desktop", { argv: ["screenshot", "link"], cwd: recovery }],
			];
			for (const [toolName, input] of calls) {
				expect(await h.call(toolName, input), `${toolName} ${JSON.stringify(input)}`).toMatchObject({
					block: true, reason: expect.stringContaining("/workspace recover"),
				});
			}
			expect(h.prompts).toEqual([]);
		} finally {
			await h.dispose();
		}
	});

	it("allows reads, harmless parent operations and work outside the protected subtree", async () => {
		const h = await startGuard();
		try {
			for (const command of [
				"mkdir -p .pi/workspaces",
				`ls ${recovery}; cat ${manifest} > copy.json`,
				`cd ${recovery} && pwd && head -n 1 copy/manifest.json`,
				"cd .pi/workspaces && touch side/result && rm -rf other",
				"mv .pi/workspaces/side/file .",
				"git status && mkdir -p build && mv output build/result",
				`tee ${recovery}-old/file .pi/workspaces/side/.recovery/file`,
			]) {
				expect(await h.call("bash", { command }), command).toBeUndefined();
			}
			expect(await h.call("process_start", { cwd: recovery, command: "ls" })).toBeUndefined();
			expect(await h.call("edit", { path: ".pi/workspaces/side/notes" })).toBeUndefined();
			expect(await h.call("agent_desktop", { cwd: recovery, argv: ["snapshot"] })).toBeUndefined();
			expect(h.prompts).toEqual([]);
			expect(h.errors).toEqual([]);
		} finally {
			await h.dispose();
		}
	});
});
