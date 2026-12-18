import * as fs from "node:fs";
import { symlink } from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inspectBashCommand, readProjectPolicy, resolveCanonicalPath } from "../policy.ts";
import { readRegistry } from "../registry.ts";
import { bashExternalWritePaths, bashWritePaths } from "./support/policy-helpers.ts";
import { createWorkspaceSandbox, startWorkspaceSession, type WorkspaceSandbox } from "./support/session-harness.ts";

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return { ...actual, lstatSync: vi.fn(actual.lstatSync) };
});

let sandbox: WorkspaceSandbox;
let projectCwd: string;
let outside: string;

beforeEach(async () => {
	sandbox = await createWorkspaceSandbox("pi-workspace-streams-");
	projectCwd = sandbox.projectCwd;
	outside = resolveCanonicalPath(sandbox.outsideDir);
});

afterEach(async () => {
	vi.mocked(fs.lstatSync).mockReset();
	await sandbox.cleanup();
});

describe("shell output targets", () => {
	it("skips only the stream outputs of redirects, tee and dd after shell quoting", () => {
		for (const target of ["/dev/null", "/dev/zero", "/dev/tty", "/dev/stdout", "/dev/stderr", "/dev/fd/1", "/dev/fd/2"]) {
			for (const command of [`printf x > ${target}`, `tee ${target}`, `dd of=${target} count=1`]) {
				expect(bashWritePaths(command, projectCwd), command).toEqual([]);
			}
		}
		for (const command of [
			`env /usr/bin/tee -a -- '/dev/stderr' /dev/"zero" 2>>/dev/fd/2`,
			`/bin/dd if=/dev/stdin of="/dev/stdout"`,
		]) {
			expect(bashWritePaths(`cd ../outside && ${command}`, projectCwd), command).toEqual([]);
		}
	});

	it("keeps reads, descriptor duplication and closing, and Bash network redirects out of write targets", () => {
		for (const command of [
			"head -c 1 /dev/zero",
			"cat < /dev/stdin; cat < /dev/fd/9; cat < ../outside/input",
			"printf x 2>&1",
			"printf x >&2 3>&- 4>&9",
			"exec 3<>/dev/tcp/host/80 4>/dev/udp/host/53",
		]) {
			expect(bashWritePaths(command, projectCwd), command).toEqual([]);
		}
	});

	it("keeps every other target, including missing files under a symlinked directory", async () => {
		await symlink(outside, path.join(projectCwd, "link"));
		const first = path.join(outside, "result.txt");
		const second = path.join(outside, "nested", "log");
		expect(bashWritePaths("tee /dev/stderr ../outside/result.txt", projectCwd)).toEqual([first]);
		for (const command of [
			"tee -a -- /dev/stdout link/result.txt /dev/fd/1 link/nested/log /dev/zero",
			"dd of=/dev/null of=link/result.txt of=/dev/stderr of=link/nested/log",
			"printf x >link/result.txt 2>/dev/fd/2 >>link/nested/log",
		]) {
			expect(bashExternalWritePaths(command, projectCwd), command).toEqual([first, second]);
		}
	});

	it("requires an exact output name and checks other devices, descriptors and ordinary files", async () => {
		await symlink("/dev/null", path.join(projectCwd, "sink"));
		for (const target of ["sink", "/dev/./null", "/dev/random", "/dev/disk0", "/dev/fd/99999", "/dev/fd/0", "/dev/stdin"]) {
			for (const command of [`printf x > ${target}`, `tee ${target}`, `dd of=${target}`]) {
				expect(bashWritePaths(command, projectCwd), command).toEqual([resolveCanonicalPath(target, projectCwd)]);
			}
		}
		for (const command of ["tee /dev/tcp/host/80", "dd of=/dev/udp/host/53"]) {
			expect(bashExternalWritePaths(command, projectCwd), command).toHaveLength(1);
		}
	});

	it("still identifies a managed file that resolves to the output path", async () => {
		const state = path.join(projectCwd, "policy.json");
		await symlink("/dev/null", state);
		for (const command of ["tee /dev/null", "dd of=/dev/null", "printf x >/dev/null"]) {
			expect(inspectBashCommand(command, projectCwd, projectCwd, [state]).namedStateFile, command).toBe(state);
		}
	});

	it("checks paths normally if a device is replaced or its metadata cannot be read", () => {
		const stat = vi.mocked(fs.lstatSync);
		stat.mockReturnValueOnce(fs.statSync("/dev/random"));
		expect(bashExternalWritePaths("dd of=/dev/tty", projectCwd)).toEqual(["/dev/tty"]);
		stat.mockReturnValueOnce(fs.statSync(import.meta.filename));
		expect(bashExternalWritePaths("tee /dev/null", projectCwd)).toEqual(["/dev/null"]);
		stat.mockImplementationOnce(() => {
			throw new Error("access denied");
		});
		expect(bashExternalWritePaths("printf x > /dev/zero", projectCwd)).toEqual(["/dev/zero"]);
	});

	it("checks mutations of directory entries even when the same command also writes to a stream", () => {
		for (const command of [
			"rm /dev/null",
			"rmdir /dev/null",
			"mkdir /dev/null",
			"touch /dev/null",
			"touch -m /dev/null",
			"mv /dev/null local",
			"cp local /dev/null",
			"ln -sf local /dev/null",
			"install local /dev/null",
			"mv local /dev/null",
		]) {
			expect(bashExternalWritePaths(`${command} 2>/dev/null`, projectCwd), command).toEqual(["/dev/null"]);
		}
	});
});

describe("workspace output guard", () => {
	it("saves only the approved file and registers a workspace only after every target passes", async () => {
		const h = await startWorkspaceSession({
			sandbox: false,
			cwd: projectCwd,
			agentDir: sandbox.agentDir,
			sessionDir: sandbox.sessionDir,
			choices: ["Allow for this project", "Deny"],
		});
		try {
			const command = "tee /dev/stdout ../outside/first /dev/fd/2 .pi/workspaces/logs/file";
			const guard = (toolName: string, command: string) => h.session.extensionRunner.emitToolCall({
				type: "tool_call", toolCallId: "mixed", toolName, input: { command },
			});
			expect(await guard("process_start", `${command} ../outside/second`)).toMatchObject({ block: true });
			expect(await readRegistry(projectCwd)).toEqual([]);
			expect(await guard("bash", command)).toBeUndefined();
			expect((await readRegistry(projectCwd)).map((entry) => entry.name)).toEqual(["logs"]);
			expect(h.prompts).toEqual(["first", "second"].map((name) => `Allow write outside workspace (${path.join(outside, name)})?`));
			expect((await readProjectPolicy(projectCwd)).allowedPaths).toEqual([path.join(outside, "first")]);
			expect(h.errors).toEqual([]);
		} finally {
			await h.dispose();
		}
	});

	it.each(["ui", "child", "headless"] as const)("checks bash and process_start targets in a %s session", async (binding) => {
		const h = await startWorkspaceSession({
			sandbox: false,
			cwd: projectCwd,
			agentDir: sandbox.agentDir,
			sessionDir: sandbox.sessionDir,
			binding,
		});
		// Emit the real guard event only. No command or file tool is executed.
		const call = (toolName: string, input: Record<string, unknown>) => h.session.extensionRunner.emitToolCall({
			type: "tool_call", toolCallId: "streams", toolName, input,
		});
		try {
			const file = path.join(outside, "result.txt");
			const expectedPrompts: string[] = [];
			for (const toolName of ["bash", "process_start"]) {
				const check = (command: string) => call(toolName, { command });
				expect(await check("tee /dev/stderr /dev/zero | dd of=/dev/stdout 2>/dev/fd/2")).toBeUndefined();
				const blocked = await check("tee /dev/stderr .pi/workspaces/pending/file ../outside/result.txt");
				expect(blocked).toMatchObject({ block: true, reason: expect.stringContaining(file) });
				expectedPrompts.push(`Allow write outside workspace (${file})?`);
				for (const command of [
					"tee /dev/zero ../outside/result.txt .pi/workspaces/policy.json",
					"dd of=/dev/stdout of=.pi/workspaces/.registry.json",
					"cat >.pi/workspaces/policy.json 2>/dev/null",
				]) {
					expect(await check(command), command).toMatchObject({
						block: true,
						reason: expect.stringContaining("managed by the workspace extension"),
					});
				}
			}
			for (const toolName of ["write", "edit"]) {
				expect(await call(toolName, { path: "/dev/null" })).toMatchObject({ block: true });
				expectedPrompts.push("Allow write outside workspace (/dev/null)?");
			}
			expect(h.prompts).toEqual(binding === "ui" ? expectedPrompts : []);
			expect(await readRegistry(projectCwd)).toEqual([]);
			expect((await readProjectPolicy(projectCwd)).allowedPaths).toEqual([]);
			expect(h.errors).toEqual([]);
		} finally {
			await h.dispose();
		}
	});
});
