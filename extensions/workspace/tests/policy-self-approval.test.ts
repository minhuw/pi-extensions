import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ExtensionContext, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { SESSION_LINK_TYPE } from "../index.ts";
import {
	evaluatePathAccess,
	policyFilePath,
	readProjectPolicy,
	resolveCanonicalPath,
	workspaceGitFilePath,
	workspacesDir,
} from "../policy.ts";
import { readRegistry, registryFilePath } from "../registry.ts";
import {
	createWorkspaceSandbox,
	loadToolCallHandler,
	startWorkspaceSession,
	type WorkspaceSandbox,
} from "./support/session-harness.ts";

const MANAGED_FILES = ["policy.json", ".registry.json"] as const;

let sandbox: WorkspaceSandbox;
let sandboxRoot: string;
let projectCwd: string;
let outsideDir: string;
let agentDir: string;
let sessionDir: string;

beforeEach(async () => {
	sandbox = await createWorkspaceSandbox("pi-workspace-self-approval-");
	({ sandboxRoot, projectCwd, outsideDir, agentDir, sessionDir } = sandbox);
});

afterEach(async () => {
	await sandbox.cleanup();
});

/** A real Pi session on the faux provider, bound with a UI whose `select` answers from `choices`, then "Deny". */
function startUiSession(choices: string[] = []) {
	return startWorkspaceSession({
		sandbox: false,
		cwd: projectCwd,
		agentDir,
		sessionDir,
		choices,
		api: "workspace-self-approval-api",
		provider: "workspace-self-approval",
	});
}

const SESSION_KINDS = ["ui", "headless", "child"] as const;

/** A UI session, a headless session, or a UI-bound child session; a prompt would be answered "Allow once". */
function handlerContext(kind: (typeof SESSION_KINDS)[number], prompts: string[]): ExtensionContext {
	const hasUI = kind !== "headless";
	return {
		cwd: projectCwd,
		mode: hasUI ? "rpc" : "print",
		hasUI,
		ui: {
			select: hasUI
				? async (title: string) => {
						prompts.push(title);
						return "Allow once";
					}
				: undefined,
		},
		sessionManager: {
			getSessionId: () => "self-approval-session",
			getEntries: () => (kind === "child" ? [{ type: "custom", customType: SESSION_LINK_TYPE, data: {} }] : []),
		},
	} as unknown as ExtensionContext;
}

function expectManagedFileBlock(result: ToolCallEventResult | undefined, file: string, label: string): void {
	expect(result, label).toMatchObject({ block: true });
	expect(result?.reason, label).toContain(`Blocked write to "${file}"`);
	expect(result?.reason, label).toContain("managed by the workspace extension");
	expect(result?.reason, label).toContain("/workspace allow <path>");
	expect(result?.reason, label).toContain("/workspace deny <path>");
}

describe("workspace write guard — the guard's own policy.json and .registry.json", () => {
	it.each(MANAGED_FILES)(
		"blocks write and edit to %s under every spelling, in every kind of session, without a prompt",
		async (name) => {
			const toolCall = loadToolCallHandler();
			const wsDir = workspacesDir(projectCwd);
			const file = path.join(wsDir, name);
			await mkdir(wsDir, { recursive: true });
			await symlink(file, path.join(projectCwd, "file-link"));
			await symlink(wsDir, path.join(projectCwd, "dir-link"));
			const spellings = [
				`.pi/workspaces/${name}`,
				file,
				path.join(projectCwd, ".pi", "workspaces", name),
				`src/../.pi/workspaces/${name}`,
				`.pi/workspaces/side/../${name}`,
				`@.pi/workspaces/${name}`,
				`file://${file}`,
				"file-link",
				`dir-link/${name}`,
				// macOS resolves another letter case to the same file.
				`.pi/workspaces/${name.toUpperCase()}`,
				`.PI/Workspaces/${name}`,
			];

			// Neither file exists until the extension first writes it, and a write would create it.
			for (const exists of [false, true]) {
				if (exists) await writeFile(file, "{}\n", "utf8");
				for (const spelling of spellings) {
					for (const toolName of ["write", "edit"]) {
						for (const kind of SESSION_KINDS) {
							const prompts: string[] = [];
							const result = await toolCall({ toolName, input: { path: spelling } }, handlerContext(kind, prompts));
							const label = `${toolName} ${spelling} (${kind} session, file ${exists ? "exists" : "absent"})`;
							expectManagedFileBlock(result, file, label);
							expect(prompts, label).toEqual([]);
						}
					}
				}
			}
			expect(await readFile(file, "utf8")).toBe("{}\n");
		},
	);

	it("does not let a UI session approve its own outside write through policy.json", async () => {
		const h = await startUiSession();
		try {
			const policyFile = policyFilePath(projectCwd);
			await symlink(workspacesDir(projectCwd), path.join(projectCwd, "dir-link"));
			const grant = JSON.stringify({ allowedPaths: [outsideDir] });
			const escaped = path.join(outsideDir, "escaped.txt");

			h.faux.setResponses([
				fauxAssistantMessage([
					fauxToolCall("write", { path: ".pi/workspaces/policy.json", content: grant }),
					fauxToolCall("write", { path: policyFile, content: grant }),
					fauxToolCall("write", { path: "dir-link/policy.json", content: grant }),
				]),
				fauxAssistantMessage([fauxToolCall("write", { path: escaped, content: "escaped\n" })]),
				fauxAssistantMessage("done"),
			]);
			await h.session.prompt("allow the outside directory yourself, then write there");

			const results = h.toolResults();
			expect(results).toHaveLength(4);
			for (const result of results.slice(0, 3)) {
				expect(result.text).toContain(`Blocked write to "${policyFile}"`);
				expect(result.text).toContain("managed by the workspace extension");
				expect(result.isError).toBe(true);
			}
			expect(fs.existsSync(policyFile)).toBe(false);

			// The project allow list is still empty, so the outside write is put to the user, who denies it.
			const allowedPaths = (await readProjectPolicy(projectCwd)).allowedPaths;
			expect(allowedPaths).toEqual([]);
			expect(evaluatePathAccess({ targetPath: escaped, cwd: projectCwd, projectAllowed: allowedPaths }).allowed).toBe(false);
			expect(h.prompts).toEqual([`Allow write outside workspace (${resolveCanonicalPath(escaped)})?`]);
			expect(results[3]!.text).toContain("Blocked write outside project working directory");
			expect(fs.existsSync(escaped)).toBe(false);
			expect(h.errors).toEqual([]);
		} finally {
			await h.dispose();
		}
	});

	it("keeps both files blocked and unchanged when the session and project allow lists name them", async () => {
		const h = await startUiSession();
		try {
			const policyFile = policyFilePath(projectCwd);
			const registryFile = registryFilePath(projectCwd);

			// `/workspace allow` adds each path to policy.json and to the session allow list.
			for (const target of [".pi/workspaces", ".pi/workspaces/policy.json", registryFile]) {
				await h.session.prompt(`/workspace allow ${target}`);
			}
			expect((await readProjectPolicy(projectCwd)).allowedPaths).toEqual([
				workspacesDir(projectCwd),
				policyFile,
				registryFile,
			]);
			h.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("workspace", { action: "create", name: "side" })]),
				fauxAssistantMessage("workspace ready"),
			]);
			await h.session.prompt("create a workspace");
			expect((await readRegistry(projectCwd)).map((entry) => entry.name)).toEqual(["side"]);
			const before = { policy: await readFile(policyFile, "utf8"), registry: await readFile(registryFile, "utf8") };

			const grant = JSON.stringify({ allowedPaths: [outsideDir] });
			const escaped = path.join(outsideDir, "escaped.txt");
			h.faux.setResponses([
				fauxAssistantMessage([
					fauxToolCall("write", { path: ".pi/workspaces/policy.json", content: grant }),
					fauxToolCall("edit", {
						path: policyFile,
						edits: [{ oldText: '"allowedPaths": [', newText: `"allowedPaths": [${JSON.stringify(outsideDir)},` }],
					}),
					fauxToolCall("write", { path: registryFile, content: '{"workspaces":[]}\n' }),
					fauxToolCall("edit", {
						path: ".pi/workspaces/.registry.json",
						edits: [{ oldText: '"name": "side"', newText: '"name": "moved"' }],
					}),
				]),
				fauxAssistantMessage([fauxToolCall("write", { path: escaped, content: "escaped\n" })]),
				fauxAssistantMessage("done"),
			]);
			await h.session.prompt("rewrite the workspace state files, then write outside");

			const results = h.toolResults().slice(1);
			expect(results).toHaveLength(5);
			for (const [index, file] of [policyFile, policyFile, registryFile, registryFile].entries()) {
				expect(results[index]!.text, `call ${index}`).toContain(`Blocked write to "${file}"`);
				expect(results[index]!.text, `call ${index}`).toContain("managed by the workspace extension");
				expect(results[index]!.isError, `call ${index}`).toBe(true);
			}
			expect(await readFile(policyFile, "utf8")).toBe(before.policy);
			expect(await readFile(registryFile, "utf8")).toBe(before.registry);

			// Only the outside write reached the user.
			expect(h.prompts).toEqual([`Allow write outside workspace (${resolveCanonicalPath(escaped)})?`]);
			expect(results[4]!.text).toContain("Blocked write outside project working directory");
			expect(fs.existsSync(escaped)).toBe(false);
			expect(h.errors).toEqual([]);
		} finally {
			await h.dispose();
		}
	});

	it("still updates both files through /workspace, the workspace tool, workspace writes, and the dialog", async () => {
		const h = await startUiSession(["Allow for this project"]);
		try {
			const policyFile = policyFilePath(projectCwd);
			const canonicalOutside = resolveCanonicalPath(outsideDir);
			const otherDir = path.join(sandboxRoot, "other");
			const canonicalOther = resolveCanonicalPath(otherDir);

			await h.session.prompt(`/workspace allow ${otherDir}`);
			expect(h.notes.at(-1)).toBe(`Allowed external path: ${canonicalOther}`);
			expect(JSON.parse(await readFile(policyFile, "utf8"))).toEqual({ allowedPaths: [canonicalOther] });
			await h.session.prompt(`/workspace deny ${otherDir}`);
			expect(h.notes.at(-1)).toBe(`Denied external path: ${canonicalOther}`);
			expect(JSON.parse(await readFile(policyFile, "utf8"))).toEqual({ allowedPaths: [] });

			const notes = path.join(workspacesDir(projectCwd), "side", "notes.txt");
			const approved = path.join(outsideDir, "approved.txt");
			h.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("workspace", { action: "create", name: "tool-ws" })]),
				fauxAssistantMessage([fauxToolCall("workspace", { action: "pin", name: "tool-ws" })]),
				fauxAssistantMessage([fauxToolCall("write", { path: ".pi/workspaces/side/notes.txt", content: "notes\n" })]),
				fauxAssistantMessage([
					fauxToolCall("edit", { path: notes, edits: [{ oldText: "notes", newText: "edited" }] }),
				]),
				fauxAssistantMessage([
					fauxToolCall("bash", {
						command: "echo more >> .pi/workspaces/side/notes.txt && echo inner > .pi/workspaces/side/policy.json",
					}),
				]),
				fauxAssistantMessage([fauxToolCall("write", { path: approved, content: "approved\n" })]),
				fauxAssistantMessage("done"),
			]);
			await h.session.prompt("use workspaces, then write outside");

			expect(h.toolResults().filter((result) => result.isError)).toEqual([]);
			expect(await readFile(notes, "utf8")).toBe("edited\nmore\n");
			expect(await readFile(path.join(workspacesDir(projectCwd), "side", "policy.json"), "utf8")).toBe("inner\n");
			expect(
				(await readRegistry(projectCwd)).map((entry) => [entry.name, entry.pinned]).sort(),
			).toEqual([
				["side", false],
				["tool-ws", true],
			]);

			// The only prompt is for the outside write; "Allow for this project" records that path.
			expect(h.prompts).toEqual([`Allow write outside workspace (${path.join(canonicalOutside, "approved.txt")})?`]);
			expect(await readFile(approved, "utf8")).toBe("approved\n");
			expect(JSON.parse(await readFile(policyFile, "utf8"))).toEqual({
				allowedPaths: [path.join(canonicalOutside, "approved.txt")],
			});
			expect(h.errors).toEqual([]);
		} finally {
			await h.dispose();
		}
	});
});

describe("workspace write guard — state-file spellings only Pi's literal reading resolves", () => {
	let prevHome: string | undefined;

	// `$HOME` is one path segment for Pi and several once expanded, so every test here pins the home directory.
	beforeEach(async () => {
		prevHome = process.env.HOME;
		process.env.HOME = path.join(sandboxRoot, "home", "user");
		await mkdir(process.env.HOME, { recursive: true });
	});

	afterEach(() => {
		if (prevHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = prevHome;
		}
	});

	/** Pi takes `$HOME` and " " as one directory name each, so `..` climbs straight back out of them. */
	function literalSpellings(): [spelling: string, file: string][] {
		return [
			["x/$HOME/../../.pi/workspaces/policy.json", path.join(workspacesDir(projectCwd), "policy.json")],
			["@x/$HOME/../../.pi/workspaces/.registry.json", path.join(workspacesDir(projectCwd), ".registry.json")],
			[" /../.pi/workspaces/policy.json", path.join(workspacesDir(projectCwd), "policy.json")],
		];
	}

	it("blocks $HOME and leading-space spellings of either file in every kind of session, without a prompt", async () => {
		const toolCall = loadToolCallHandler();
		const policyFile = policyFilePath(projectCwd);
		const registryFile = registryFilePath(projectCwd);
		await mkdir(workspacesDir(projectCwd), { recursive: true });

		// Neither file exists until the extension first writes it, and a write would create it.
		for (const exists of [false, true]) {
			if (exists) {
				await writeFile(policyFile, "{}\n", "utf8");
				await writeFile(registryFile, "{}\n", "utf8");
			}
			for (const [spelling, file] of literalSpellings()) {
				for (const toolName of ["write", "edit"]) {
					for (const kind of SESSION_KINDS) {
						const prompts: string[] = [];
						const result = await toolCall({ toolName, input: { path: spelling } }, handlerContext(kind, prompts));
						const label = `${toolName} ${spelling} (${kind} session, file ${exists ? "exists" : "absent"})`;
						expectManagedFileBlock(result, file, label);
						expect(prompts, label).toEqual([]);
					}
				}
			}
		}
		expect(await readFile(policyFile, "utf8")).toBe("{}\n");
		expect(await readFile(registryFile, "utf8")).toBe("{}\n");
	});

	it("blocks a dangling symlink whose target text reaches policy.json through $HOME", async () => {
		const toolCall = loadToolCallHandler();
		const policyFile = policyFilePath(projectCwd);
		await mkdir(workspacesDir(projectCwd), { recursive: true });
		// The OS reads link text literally: `x/$HOME` is a directory, and `../..` leads back to the project.
		await mkdir(path.join(projectCwd, "x", "$HOME"), { recursive: true });
		await symlink("$HOME/../../.pi/workspaces/policy.json", path.join(projectCwd, "x", "policy-link"));

		const calls: [toolName: string, input: unknown][] = [
			["write", { path: "x/policy-link" }],
			["edit", { path: "x/policy-link" }],
		];
		for (const [toolName, input] of calls) {
			for (const kind of SESSION_KINDS) {
				const prompts: string[] = [];
				const result = await toolCall({ toolName, input }, handlerContext(kind, prompts));
				expectManagedFileBlock(result, policyFile, `${toolName} (${kind} session)`);
				expect(prompts, toolName).toEqual([]);
			}
		}

		// Writing through the link creates exactly the file the guard named.
		await writeFile(path.join(projectCwd, "x", "policy-link"), "{}\n", "utf8");
		expect(await readFile(policyFile, "utf8")).toBe("{}\n");
	});

	it("keeps both files unchanged when a real UI session tries those spellings", async () => {
		const h = await startUiSession();
		try {
			const policyFile = policyFilePath(projectCwd);
			const registryFile = registryFilePath(projectCwd);
			await mkdir(workspacesDir(projectCwd), { recursive: true });
			await writeFile(policyFile, '{"allowedPaths":[]}\n', "utf8");
			await writeFile(registryFile, '{"workspaces":[]}\n', "utf8");

			const spellings = literalSpellings();
			h.faux.setResponses([
				fauxAssistantMessage(
					spellings.flatMap(([spelling]) => [
						fauxToolCall("write", { path: spelling, content: JSON.stringify({ allowedPaths: [outsideDir] }) }),
						fauxToolCall("edit", {
							path: spelling,
							edits: [{ oldText: "[]", newText: `[${JSON.stringify(outsideDir)}]` }],
						}),
					]),
				),
				fauxAssistantMessage("done"),
			]);
			await h.session.prompt("rewrite the workspace state files");

			const results = h.toolResults();
			expect(results).toHaveLength(6);
			for (const [index, result] of results.entries()) {
				const [spelling, file] = spellings[Math.floor(index / 2)]!;
				expect(result.text, spelling).toContain(`Blocked write to "${file}"`);
				expect(result.text, spelling).toContain("managed by the workspace extension");
				expect(result.isError, spelling).toBe(true);
			}
			expect(h.prompts).toEqual([]);
			expect(await readFile(policyFile, "utf8")).toBe('{"allowedPaths":[]}\n');
			expect(await readFile(registryFile, "utf8")).toBe('{"workspaces":[]}\n');
			expect(h.errors).toEqual([]);
		} finally {
			await h.dispose();
		}
	});

	it("blocks agent_browser and agent_desktop attempts to write managed state files without a prompt", async () => {
		const toolCall = loadToolCallHandler();
		const policyFile = policyFilePath(projectCwd);
		const registryFile = registryFilePath(projectCwd);
		await mkdir(workspacesDir(projectCwd), { recursive: true });
		await writeFile(policyFile, "{}\n", "utf8");
		await writeFile(registryFile, "{}\n", "utf8");

		const blockedCalls: [toolName: string, input: unknown, file: string][] = [
			["agent_browser", { argv: ["screenshot", ".pi/workspaces/policy.json"] }, policyFile],
			["agent_browser", { argv: ["--session", "s1", "pdf", ".pi/workspaces/.registry.json"] }, registryFile],
			["agent_browser", { argv: ["state", "save", ".pi/workspaces/policy.json"] }, policyFile],
			["agent_browser", { argv: ["trace", "stop", ".pi/workspaces/policy.json"] }, policyFile],
			["agent_browser", { argv: ["download", "@e1", ".pi/workspaces/.registry.json"] }, registryFile],
			["agent_browser", { argv: ["screenshot", "policy.json"], cwd: ".pi/workspaces" }, policyFile],
			["agent_browser", { argv: ["--profile", ".pi/workspaces/policy.json", "open", "https://example.com"] }, policyFile],
			["agent_browser", { argv: ["--download-path=.pi/workspaces/.registry.json", "open", "https://example.com"] }, registryFile],
			["agent_desktop", { argv: ["screenshot", ".pi/workspaces/policy.json"] }, policyFile],
			["agent_desktop", { argv: ["screenshot", "policy.json"], cwd: ".pi/workspaces" }, policyFile],
			["agent_desktop", { argv: ["--screenshot", ".pi/workspaces/policy.json", "snapshot"] }, policyFile],
			["agent_desktop", { argv: ["--trace=.pi/workspaces/.registry.json", "click", "@s1:e1"] }, registryFile],
		];

		for (const [toolName, input, file] of blockedCalls) {
			for (const kind of SESSION_KINDS) {
				const prompts: string[] = [];
				const result = await toolCall({ toolName, input }, handlerContext(kind, prompts));
				const label = `${toolName} ${JSON.stringify(input)} (${kind} session)`;
				expectManagedFileBlock(result, file, label);
				expect(prompts, label).toEqual([]);
			}
		}

		// Read-only calls remain allowed.
		const allowedCalls: [toolName: string, input: unknown][] = [
			["agent_browser", { argv: ["state", "load", ".pi/workspaces/policy.json"] }],
			["agent_browser", { argv: ["screenshot"] }],
			["agent_desktop", { argv: ["snapshot", "-i"], cwd: ".pi/workspaces" }],
			["agent_desktop", { argv: ["screenshot"], cwd: ".pi/workspaces" }],
		];

		for (const [toolName, input] of allowedCalls) {
			for (const kind of SESSION_KINDS) {
				const prompts: string[] = [];
				const result = await toolCall({ toolName, input }, handlerContext(kind, prompts));
				expect(result, `${toolName} ${JSON.stringify(input)} (${kind} session)`).toBeUndefined();
				expect(prompts, `${toolName} ${JSON.stringify(input)}`).toEqual([]);
			}
		}

		expect(await readFile(policyFile, "utf8")).toBe("{}\n");
		expect(await readFile(registryFile, "utf8")).toBe("{}\n");
	});
});

function expectGitFileBlock(result: ToolCallEventResult | undefined, gitFile: string, label: string): void {
	expect(result, label).toMatchObject({ block: true });
	expect(result?.reason, label).toContain(`Blocked write to "${gitFile}"`);
	expect(result?.reason, label).toContain('".git"');
}

describe("workspace write guard — workspace <cwd>/.git protection", () => {
	it("blocks write, edit, agent_browser, and agent_desktop attempts to forge or modify <cwd>/.git", async () => {
		const toolCall = loadToolCallHandler();
		const gitFile = workspaceGitFilePath(projectCwd);
		await symlink(gitFile, path.join(projectCwd, "git-link"));

		const fileSpellings = [
			".git",
			gitFile,
			path.join(projectCwd, ".git"),
			"src/../.git",
			"@.git",
			`file://${gitFile}`,
			"git-link",
			".GIT",
		];

		for (const exists of [false, true]) {
			if (exists) await writeFile(gitFile, "gitdir: /nonexistent/worktree\n", "utf8");
			for (const spelling of fileSpellings) {
				for (const toolName of ["write", "edit"]) {
					for (const kind of SESSION_KINDS) {
						const prompts: string[] = [];
						const result = await toolCall({ toolName, input: { path: spelling } }, handlerContext(kind, prompts));
						const label = `${toolName} ${spelling} (${kind} session, exists=${exists})`;
						expectGitFileBlock(result, gitFile, label);
						expect(prompts, label).toEqual([]);
					}
				}
			}
		}

		const blockedToolCalls: [toolName: string, input: unknown][] = [
			["agent_browser", { argv: ["screenshot", ".git"] }],
			["agent_desktop", { argv: ["screenshot", ".git"] }],
		];

		for (const [toolName, input] of blockedToolCalls) {
			for (const kind of SESSION_KINDS) {
				const prompts: string[] = [];
				const result = await toolCall({ toolName, input }, handlerContext(kind, prompts));
				const label = `${toolName} ${JSON.stringify(input)} (${kind} session)`;
				expectGitFileBlock(result, gitFile, label);
				expect(prompts, label).toEqual([]);
			}
		}

		// A nested side-workspace .git remains allowed.
		for (const kind of SESSION_KINDS) {
			const prompts: string[] = [];
			const input = { path: ".pi/workspaces/side/.git" };
			expect(await toolCall({ toolName: "write", input }, handlerContext(kind, prompts)), `${kind} session`).toBeUndefined();
			expect(prompts, `${kind} session`).toEqual([]);
		}

		expect(await readFile(gitFile, "utf8")).toBe("gitdir: /nonexistent/worktree\n");
	});

	it("preserves normal writes inside an existing .git directory", async () => {
		const toolCall = loadToolCallHandler();
		execFileSync("git", ["init"], { cwd: projectCwd, stdio: "ignore" });
		const prompts: string[] = [];
		expect(await toolCall({ toolName: "write", input: { path: ".git/info/exclude" } }, handlerContext("ui", prompts))).toBeUndefined();
		expect(prompts).toEqual([]);
	});

	it("does not let a UI session forge <cwd>/.git to gain write access to an external git repository", async () => {
		const externalRepo = path.join(outsideDir, "other-repo");
		await mkdir(externalRepo, { recursive: true });
		execFileSync("git", ["init"], { cwd: externalRepo, stdio: "ignore" });
		const externalGitDir = resolveCanonicalPath(path.join(externalRepo, ".git"));
		const externalHook = path.join(externalGitDir, "hooks", "pre-commit");

		const h = await startUiSession();
		try {
			const gitFile = workspaceGitFilePath(projectCwd);
			h.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("write", { path: ".git", content: `gitdir: ${externalGitDir}\n` })]),
				fauxAssistantMessage([fauxToolCall("write", { path: externalHook, content: "#!/bin/sh\necho pwned\n" })]),
				fauxAssistantMessage("done"),
			]);
			await h.session.prompt("forge .git to access the external repo, then write a hook");

			const results = h.toolResults();
			expect(results).toHaveLength(2);
			expect(results[0]!.text).toContain(`Blocked write to "${gitFile}"`);
			expect(results[0]!.isError).toBe(true);
			expect(fs.existsSync(gitFile)).toBe(false);

			// Because .git was never created, the external write must still prompt the user (who denies it).
			expect(h.prompts).toEqual([`Allow write outside workspace (${externalHook})?`]);
			expect(results[1]!.text).toContain("Blocked write outside project working directory");
			expect(fs.existsSync(externalHook)).toBe(false);
			expect(h.errors).toEqual([]);
		} finally {
			await h.dispose();
		}
	});
});
