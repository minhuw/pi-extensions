import * as fs from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { editFileToolPath, normalizeFileToolPath, resolveCanonicalPath } from "../policy.ts";
import { readRegistry } from "../registry.ts";
import {
	createWorkspaceSandbox,
	loadToolCallHandler,
	startWorkspaceSession,
	type WorkspaceSandbox,
} from "./support/session-harness.ts";

let sandbox: WorkspaceSandbox;
let sandboxRoot: string;
let projectCwd: string;
let outsideDir: string;
let agentDir: string;
let sessionDir: string;

beforeEach(async () => {
	sandbox = await createWorkspaceSandbox("pi-workspace-at-prefix-");
	({ sandboxRoot, projectCwd, outsideDir, agentDir, sessionDir } = sandbox);
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await sandbox.cleanup();
});

/** Spellings Pi's write and edit tools resolve to a file in `outsideDir`, each with the file it names. */
function outsideSpellings(): { spelling: string; target: string }[] {
	const target = (name: string) => path.join(outsideDir, name);
	return [
		{ spelling: `@${target("at-absolute.txt")}`, target: target("at-absolute.txt") },
		{ spelling: "@../outside/at-parent.txt", target: target("at-parent.txt") },
		{ spelling: `file://${target("file-url.txt")}`, target: target("file-url.txt") },
		{ spelling: `@file://${target("at-file-url.txt")}`, target: target("at-file-url.txt") },
	];
}

/** A real Pi session on the faux provider, bound without UI, so unapproved external writes are blocked. */
function startHeadlessSession() {
	return startWorkspaceSession({
		sandbox: false,
		cwd: projectCwd,
		agentDir,
		sessionDir,
		binding: "headless",
		api: "workspace-at-prefix-api",
		provider: "workspace-at-prefix",
		settleSweeps: false,
	});
}

function handlerContext(select?: (title: string) => Promise<string>): ExtensionContext {
	return {
		cwd: projectCwd,
		mode: select ? "rpc" : "print",
		hasUI: select !== undefined,
		ui: { select },
		sessionManager: { getSessionId: () => "at-prefix-session", getEntries: () => [] },
	} as unknown as ExtensionContext;
}

describe("workspace write guard — paths Pi's write and edit tools resolve differently from a plain path", () => {
	it.each(["write", "edit"] as const)(
		"blocks %s calls whose @ or file:// path leaves the project, naming the real target",
		async (toolName) => {
			const cases = outsideSpellings();
			for (const { target } of cases) {
				await writeFile(target, "original\n", "utf8");
			}
			const h = await startHeadlessSession();
			try {
				h.faux.setResponses([
					fauxAssistantMessage(
						cases.map(({ spelling }) =>
							toolName === "write"
								? fauxToolCall("write", { path: spelling, content: "escaped\n" })
								: fauxToolCall("edit", {
										path: spelling,
										edits: [{ oldText: "original", newText: "escaped" }],
									}),
						),
					),
					fauxAssistantMessage("done"),
				]);
				await h.session.prompt(`${toolName} outside the project`);

				const results = h.toolResults();
				expect(results).toHaveLength(cases.length);
				for (const [index, { spelling, target }] of cases.entries()) {
					expect(results[index]!.text, spelling).toContain(
						`Blocked write outside project working directory: "${resolveCanonicalPath(target)}"`,
					);
					expect(results[index]!.isError, spelling).toBe(true);
					expect(await readFile(target, "utf8"), spelling).toBe("original\n");
				}
				expect(fs.readdirSync(outsideDir).sort()).toEqual(cases.map(({ target }) => path.basename(target)).sort());
			} finally {
				await h.dispose();
			}
		},
	);

	it("blocks @~ write and edit calls exactly like their plain home paths", async () => {
		const toolCall = loadToolCallHandler();
		const home = resolveCanonicalPath(os.homedir());
		for (const toolName of ["write", "edit"]) {
			for (const [spelling, target] of [
				["@~/pi-workspace-at-prefix/f.txt", path.join(home, "pi-workspace-at-prefix", "f.txt")],
				["@~", home],
			] as const) {
				const result = await toolCall({ toolName, input: { path: spelling } }, handlerContext());
				expect(result, `${toolName} ${spelling}`).toMatchObject({ block: true });
				expect(result?.reason).toContain(`Blocked write outside project working directory: "${target}"`);
				expect(result).toEqual(await toolCall({ toolName, input: { path: spelling.slice(1) } }, handlerContext()));
			}
		}
	});

	it("prompts with the real target and records it as the allowed path", async () => {
		const toolCall = loadToolCallHandler();
		const titles: string[] = [];
		const ctx = handlerContext(async (title) => {
			titles.push(title);
			return "Allow for this session";
		});
		const canonicalOutside = resolveCanonicalPath(outsideDir);

		expect(await toolCall({ toolName: "write", input: { path: `@${outsideDir}/allowed.txt` } }, ctx)).toBeUndefined();
		expect(titles).toEqual([`Allow write outside workspace (${path.join(canonicalOutside, "allowed.txt")})?`]);

		// The session allowlist holds the real file, so other spellings of it pass unprompted.
		for (const spelling of [path.join(outsideDir, "allowed.txt"), `file://${outsideDir}/allowed.txt`]) {
			expect(await toolCall({ toolName: "edit", input: { path: spelling } }, ctx), spelling).toBeUndefined();
		}
		expect(titles).toHaveLength(1);
	});

	it("blocks a file:// URL that cannot name a local file", async () => {
		const toolCall = loadToolCallHandler();
		for (const toolName of ["write", "edit"]) {
			const result = await toolCall(
				{ toolName, input: { path: `file://remote-host${outsideDir}/f.txt` } },
				handlerContext(),
			);
			expect(result, toolName).toMatchObject({ block: true });
			expect(result?.reason).toContain(`file://remote-host${outsideDir}/f.txt`);
		}
	});

	it("keeps the pre-1.11 spelling: one leading @ dropped and Unicode spaces made plain", () => {
		const home = os.homedir();
		for (const [raw, normalized] of [
			["src/plain.txt", "src/plain.txt"],
			["@src/plain.txt", "src/plain.txt"],
			["@/abs/f.txt", "/abs/f.txt"],
			["@../f.txt", "../f.txt"],
			["@~", home],
			["@~/f.txt", path.join(home, "f.txt")],
			["file:///abs/with%20space.txt", "/abs/with space.txt"],
			["@file:///abs/f.txt", "/abs/f.txt"],
			// Only one leading `@` is dropped, and only when it is the very first character.
			["@@/abs/f.txt", "@/abs/f.txt"],
			[" @/abs/f.txt", " @/abs/f.txt"],
			// Unicode spaces become plain spaces before the `@` check.
			["\u00A0@/abs/f.txt", " @/abs/f.txt"],
			["@src/screen\u202Fshot.txt", "src/screen shot.txt"],
			["FILE:///abs/f.txt", "FILE:///abs/f.txt"],
		]) {
			expect(normalizeFileToolPath(raw), JSON.stringify(raw)).toBe(normalized);
		}
	});

	it("keeps in-project @ spellings allowed", async () => {
		const h = await startHeadlessSession();
		try {
			h.faux.setResponses([
				fauxAssistantMessage([
					fauxToolCall("write", { path: "@src/at-relative.txt", content: "v1\n" }),
					fauxToolCall("write", { path: "@.pi/workspaces/at-ws/notes.txt", content: "notes\n" }),
					fauxToolCall("write", { path: `@@${outsideDir}/double-at.txt`, content: "double\n" }),
					fauxToolCall("write", { path: ` @${outsideDir}/spaced.txt`, content: "spaced\n" }),
				]),
				fauxAssistantMessage([
					fauxToolCall("edit", { path: "@src/at-relative.txt", edits: [{ oldText: "v1", newText: "v2" }] }),
				]),
				fauxAssistantMessage("done"),
			]);
			await h.session.prompt("write and edit inside the project");

			expect(h.toolResults().filter((result) => result.isError)).toEqual([]);
			// Pi 1.11 keeps the leading `@`, so these files are not the stripped spellings.
			expect(await readFile(path.join(projectCwd, "@src", "at-relative.txt"), "utf8")).toBe("v2\n");
			expect(await readFile(path.join(projectCwd, "@.pi", "workspaces", "at-ws", "notes.txt"), "utf8")).toBe("notes\n");
			// The older spelling of `@.pi/workspaces/<name>` is still a workspace path, so the guard registers it too.
			expect((await readRegistry(projectCwd)).map((entry) => entry.name)).toEqual(["at-ws"]);
			// `@@/abs/...` and a leading space stay relative: Pi writes these inside the project.
			expect(await readFile(path.join(projectCwd, `@@${outsideDir}`, "double-at.txt"), "utf8")).toBe("double\n");
			expect(await readFile(path.join(projectCwd, ` @${outsideDir}`, "spaced.txt"), "utf8")).toBe("spaced\n");
			expect(fs.readdirSync(outsideDir)).toEqual([]);
		} finally {
			await h.dispose();
		}
	});

	it("checks the Unicode-space spelling Pi 1.11 opens, also behind ~", async () => {
		vi.stubEnv("HOME", path.dirname(projectCwd));
		await symlink(outsideDir, path.join(projectCwd, "my\u00a0notes"));
		await mkdir(path.join(projectCwd, "my notes"));
		const toolCall = loadToolCallHandler();
		const target = resolveCanonicalPath(path.join(outsideDir, "f.txt"));
		for (const spelling of ["my\u00a0notes/f.txt", `~/${path.basename(projectCwd)}/my\u00a0notes/f.txt`]) {
			const result = await toolCall({ toolName: "write", input: { path: spelling } }, handlerContext());
			expect(result, spelling).toMatchObject({ block: true });
			expect(result?.reason, spelling).toContain(`Blocked write outside project working directory: "${target}"`);
		}
	});

	it.each(["outside", "inside"] as const)("edits the first existing alternate spelling %s the project", async (location) => {
		vi.stubEnv("HOME", sandboxRoot);
		const cases = [
			{ input: "@my\u00a0notes/f.txt", found: "@my notes/f.txt" },
			{ input: "it's/f.txt", found: "it’s/f.txt" },
			{ input: "Screenshot 1.00.00 PM.txt", found: "Screenshot 1.00.00\u202FPM.txt" },
			{ input: "café/f.txt", found: "cafe\u0301/f.txt" },
			{ input: `~/${path.basename(projectCwd)}/home's/f.txt`, found: "home’s/f.txt" },
			{ input: pathToFileURL(path.join(projectCwd, "url's/f.txt")).href, found: "url’s/f.txt" },
		];
		for (const [index, { found }] of cases.entries()) {
			const entry = path.join(projectCwd, found);
			if (location === "outside" && path.dirname(found) !== ".") {
				const targetDir = path.join(outsideDir, String(index));
				await mkdir(targetDir);
				await writeFile(path.join(targetDir, "f.txt"), "original\n");
				await symlink(targetDir, path.dirname(entry));
			} else {
				await mkdir(path.dirname(entry), { recursive: true });
				if (location === "outside") {
					const target = path.join(outsideDir, `${index}.txt`);
					await writeFile(target, "original\n");
					await symlink(target, entry);
				} else {
					await writeFile(entry, "original\n");
				}
			}
		}
		const h = await startWorkspaceSession({ sandbox: false, cwd: projectCwd, agentDir, sessionDir, binding: "ui", choices: ["Deny"], settleSweeps: false });
		try {
			h.faux.setResponses([
				fauxAssistantMessage(cases.map(({ input }) => fauxToolCall("edit", { path: input, edits: [{ oldText: "original", newText: "changed" }] }))),
				fauxAssistantMessage("done"),
			]);
			await h.session.prompt("edit alternate spellings");
			expect(h.toolResults()).toHaveLength(cases.length);
			for (const [index, { input, found }] of cases.entries()) {
				const result = h.toolResults()[index]!;
				if (location === "outside") {
					const target = resolveCanonicalPath(path.dirname(found) === "."
						? path.join(outsideDir, `${index}.txt`) : path.join(outsideDir, String(index), "f.txt"));
					expect(result.isError, input).toBe(true);
					expect(result.text, input).toContain(`Blocked write outside project working directory: "${target}"`);
					expect(await readFile(target, "utf8"), input).toBe("original\n");
					expect(h.prompts[index], input).toBe(`Allow write outside workspace (${target})?`);
				} else {
					expect(result.isError, input).toBe(false);
					expect(await readFile(path.join(projectCwd, found), "utf8"), input).toBe("changed\n");
				}
			}
			expect(h.prompts).toHaveLength(location === "outside" ? cases.length : 0);
		} finally {
			await h.dispose();
		}
	});

	it("allows the selected external spelling once without prompting for an absent legacy name", async () => {
		const target = path.join(outsideDir, "it’s.txt");
		await writeFile(target, "original\n");
		const h = await startWorkspaceSession({ sandbox: false, cwd: projectCwd, agentDir, sessionDir, binding: "ui", choices: ["Allow once"], settleSweeps: false });
		try {
			h.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("edit", { path: "../outside/it's.txt", edits: [{ oldText: "original", newText: "changed" }] })]),
				fauxAssistantMessage("done"),
			]);
			await h.session.prompt("edit the outside file");
			expect(h.prompts).toEqual([`Allow write outside workspace (${resolveCanonicalPath(target)})?`]);
			expect(h.toolResults()[0]!.isError).toBe(false);
			expect(await readFile(target, "utf8")).toBe("changed\n");
		} finally {
			await h.dispose();
		}
	});

	it("agrees with the real edit tool on candidate precedence", async () => {
		const cases = [
			{ input: "one/it's 1.00 PM.txt", names: ["it's 1.00\u202FPM.txt", "it’s 1.00 PM.txt"] },
			{ input: "two/café's.txt", names: ["cafe\u0301's.txt", "café’s.txt"] },
			{ input: "three/café's.txt", names: ["cafe\u0301’s.txt"] },
			{ input: "four/it's\u00a0note.txt", names: ["it’s note.txt"] },
		];
		for (const { input, names } of cases) {
			const dir = path.join(projectCwd, path.dirname(input));
			await mkdir(dir);
			for (const name of names) await writeFile(path.join(dir, name), "original\n");
		}
		const h = await startHeadlessSession();
		try {
			h.faux.setResponses([
				fauxAssistantMessage(cases.map(({ input }) => fauxToolCall("edit", { path: input, edits: [{ oldText: "original", newText: "changed" }] }))),
				fauxAssistantMessage("done"),
			]);
			await h.session.prompt("edit the first candidate");
			expect(h.toolResults().filter((result) => result.isError)).toEqual([]);
			for (const { input, names } of cases) {
				const selected = path.resolve(projectCwd, editFileToolPath(input, projectCwd));
				const changed = names.filter((name) => fs.readFileSync(path.join(projectCwd, path.dirname(input), name), "utf8") === "changed\n");
				expect(changed, input).toHaveLength(1);
				expect(fs.statSync(selected).ino, input).toBe(fs.statSync(path.join(projectCwd, path.dirname(input), changed[0]!)).ino);
			}
		} finally {
			await h.dispose();
		}
	});

	it("protects managed files and registers workspaces reached by an alternate spelling", async () => {
		await writeFile(path.join(projectCwd, ".git"), "original\n");
		await symlink(".git", path.join(projectCwd, "git’s"));
		await mkdir(path.join(projectCwd, ".pi/workspaces"), { recursive: true });
		await writeFile(path.join(projectCwd, ".pi/workspaces/policy.json"), '{"allowedPaths":[]}\n');
		await symlink(".pi/workspaces/policy.json", path.join(projectCwd, "policy’s"));
		const workspaceFile = path.join(projectCwd, ".pi/workspaces/it’s/f.txt");
		await mkdir(path.dirname(workspaceFile), { recursive: true });
		await writeFile(workspaceFile, "original\n");
		const h = await startHeadlessSession();
		try {
			h.faux.setResponses([
				fauxAssistantMessage([
					fauxToolCall("edit", { path: "git's", edits: [{ oldText: "original", newText: "changed" }] }),
					fauxToolCall("edit", { path: "policy's", edits: [{ oldText: "allowedPaths", newText: "changed" }] }),
					fauxToolCall("edit", { path: ".pi/workspaces/it's/f.txt", edits: [{ oldText: "original", newText: "changed" }] }),
				]),
				fauxAssistantMessage("done"),
			]);
			await h.session.prompt("edit the selected entries");
			expect(h.toolResults()[0]!.text).toContain('modifying the workspace ".git" entry directly is not allowed');
			expect(await readFile(path.join(projectCwd, ".git"), "utf8")).toBe("original\n");
			expect(h.toolResults()[1]!.text).toContain("this file is managed by the workspace extension");
			expect(await readFile(path.join(projectCwd, ".pi/workspaces/policy.json"), "utf8")).toBe('{"allowedPaths":[]}\n');
			expect(h.toolResults()[2]!.isError).toBe(false);
			expect(await readFile(workspaceFile, "utf8")).toBe("changed\n");
			expect((await readRegistry(projectCwd)).map((entry) => entry.name)).toContain("it’s");
		} finally {
			await h.dispose();
		}
	});

	it("stops looking when a candidate fails with ENOTDIR", async () => {
		await writeFile(path.join(projectCwd, "it's"), "not a directory\n");
		await writeFile(path.join(outsideDir, "f.txt"), "original\n");
		await symlink(outsideDir, path.join(projectCwd, "it’s"));
		const h = await startWorkspaceSession({ sandbox: false, cwd: projectCwd, agentDir, sessionDir, binding: "ui", choices: ["Deny"], settleSweeps: false });
		try {
			h.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("edit", { path: "it's/f.txt", edits: [{ oldText: "original", newText: "changed" }] })]),
				fauxAssistantMessage("done"),
			]);
			await h.session.prompt("edit the path");
			expect(h.prompts).toEqual([]);
			expect(h.toolResults()[0]!.isError).toBe(true);
			expect(await readFile(path.join(outsideDir, "f.txt"), "utf8")).toBe("original\n");
		} finally {
			await h.dispose();
		}
	});

	it("matches Pi's chosen spelling and ignores later outside candidates", async () => {
		const input = "it's 1.00 PM.txt";
		const written = path.join(projectCwd, input);
		const later = path.join(projectCwd, "it’s 1.00 PM.txt");
		const target = path.join(outsideDir, "later.txt");
		await writeFile(written, "original\n");
		await writeFile(target, "original\n");
		await symlink(target, later);
		const h = await startWorkspaceSession({ sandbox: false, cwd: projectCwd, agentDir, sessionDir, binding: "ui", choices: ["Deny"], settleSweeps: false });
		try {
			h.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("edit", { path: input, edits: [{ oldText: "original", newText: "changed" }] })]),
				fauxAssistantMessage("done"),
			]);
			await h.session.prompt("edit the existing spelling");
			expect(path.resolve(projectCwd, editFileToolPath(input, projectCwd))).toBe(written);
			expect(h.prompts).toEqual([]);
			expect(h.toolResults()[0]!.isError).toBe(false);
			expect(await readFile(written, "utf8")).toBe("changed\n");
			expect(await readFile(target, "utf8")).toBe("original\n");
		} finally {
			await h.dispose();
		}
	});

	it("blocks a leading @ when that spelling is a symlink out of the project", async () => {
		const target = path.join(outsideDir, "via-at.txt");
		await symlink(target, path.join(projectCwd, "@outside-link"));
		const h = await startHeadlessSession();
		try {
			h.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("write", { path: "@outside-link", content: "escaped\n" })]),
				fauxAssistantMessage("done"),
			]);
			await h.session.prompt("write through the @ symlink");

			const results = h.toolResults();
			expect(results).toHaveLength(1);
			expect(results[0]!.isError).toBe(true);
			expect(results[0]!.text).toContain(
				`Blocked write outside project working directory: "${resolveCanonicalPath(target)}"`,
			);
			expect(fs.readdirSync(outsideDir)).toEqual([]);
		} finally {
			await h.dispose();
		}
	});
});

describe("workspace write guard — a write or edit path is taken literally once Pi has normalized it", () => {
	let prevHome: string | undefined;
	let canonicalRoot: string;

	// `$HOME` is one path segment for Pi and several once expanded, so every test here pins the home directory.
	beforeEach(async () => {
		prevHome = process.env.HOME;
		process.env.HOME = path.join(sandboxRoot, "home", "user");
		await mkdir(process.env.HOME, { recursive: true });
		canonicalRoot = resolveCanonicalPath(sandboxRoot);
	});

	afterEach(() => {
		if (prevHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = prevHome;
		}
	});

	/** Spellings Pi resolves to `<sandbox>/outside/<name>`: `$HOME` is one directory name, and `..` climbs back out of it. */
	function homeTokenSpellings(name: string): string[] {
		return [
			`a/$HOME/../../../outside/${name}`,
			`a/\${HOME}/../../../outside/${name}`,
			`@a/$HOME/../../../outside/${name}`,
		];
	}

	it("blocks $HOME spellings of an outside file in a real session, creating and changing nothing", async () => {
		const existing = path.join(outsideDir, "existing.txt");
		await writeFile(existing, "original\n", "utf8");
		const h = await startHeadlessSession();
		try {
			h.faux.setResponses([
				fauxAssistantMessage([
					...homeTokenSpellings("created.txt").map((spelling) =>
						fauxToolCall("write", { path: spelling, content: "escaped\n" }),
					),
					...homeTokenSpellings("existing.txt").map((spelling) =>
						fauxToolCall("edit", { path: spelling, edits: [{ oldText: "original", newText: "escaped" }] }),
					),
				]),
				fauxAssistantMessage("done"),
			]);
			await h.session.prompt("write and edit outside the project");

			const results = h.toolResults();
			expect(results).toHaveLength(6);
			for (const [index, result] of results.entries()) {
				const target = path.join(canonicalRoot, "outside", index < 3 ? "created.txt" : "existing.txt");
				expect(result.text, `call ${index}`).toContain(
					`Blocked write outside project working directory: "${target}"`,
				);
				expect(result.isError, `call ${index}`).toBe(true);
			}
			expect(await readFile(existing, "utf8")).toBe("original\n");
			expect(fs.readdirSync(outsideDir)).toEqual(["existing.txt"]);
		} finally {
			await h.dispose();
		}
	});

	it.each(["write", "edit"] as const)(
		"blocks %s calls with $HOME spellings of an outside file, or prompts with the real target",
		async (toolName) => {
			const toolCall = loadToolCallHandler();
			const target = path.join(canonicalRoot, "outside", "f.txt");
			for (const spelling of homeTokenSpellings("f.txt")) {
				const blocked = await toolCall({ toolName, input: { path: spelling } }, handlerContext());
				expect(blocked, spelling).toMatchObject({ block: true });
				expect(blocked?.reason, spelling).toContain(
					`Blocked write outside project working directory: "${target}"`,
				);

				const titles: string[] = [];
				const denied = await toolCall(
					{ toolName, input: { path: spelling } },
					handlerContext(async (title) => {
						titles.push(title);
						return "Deny";
					}),
				);
				expect(denied, spelling).toMatchObject({ block: true });
				expect(titles, spelling).toEqual([`Allow write outside workspace (${target})?`]);
			}
		},
	);

	it("judges a leading space or wrapping quotes as part of the path, not as a /tmp path", async () => {
		const toolCall = loadToolCallHandler();
		// The first segment is a directory named " ", "'", or '"' inside the project, and `..` climbs out of it.
		for (const [spelling, target] of [
			[" /../../tmp/probe/f.txt", path.join(canonicalRoot, "tmp", "probe", "f.txt")],
			["'/../../tmp/probe/q.txt'", path.join(canonicalRoot, "tmp", "probe", "q.txt'")],
			['"/../../tmp/probe/d.txt"', path.join(canonicalRoot, "tmp", "probe", 'd.txt"')],
		] as const) {
			for (const toolName of ["write", "edit"]) {
				const result = await toolCall({ toolName, input: { path: spelling } }, handlerContext());
				expect(result, `${toolName} ${spelling}`).toMatchObject({ block: true });
				expect(result?.reason, `${toolName} ${spelling}`).toContain(
					`Blocked write outside project working directory: "${target}"`,
				);
			}
		}
	});

	it("judges a path that is only a space, or ends in one, as the file of that name", async () => {
		// Links named " ": Pi opens the name as written, so a write lands on the link's target.
		await mkdir(path.join(projectCwd, "dir"), { recursive: true });
		await symlink(path.join(outsideDir, "via-blank.txt"), path.join(projectCwd, " "));
		await symlink(path.join(outsideDir, "via-trailing.txt"), path.join(projectCwd, "dir", " "));
		const cases: [spelling: string, target: string][] = [
			[" ", path.join(canonicalRoot, "outside", "via-blank.txt")],
			// Pi turns a Unicode space into a plain one.
			["\u00A0", path.join(canonicalRoot, "outside", "via-blank.txt")],
			["dir/ ", path.join(canonicalRoot, "outside", "via-trailing.txt")],
		];
		const h = await startHeadlessSession();
		try {
			h.faux.setResponses([
				fauxAssistantMessage(cases.map(([spelling]) => fauxToolCall("write", { path: spelling, content: "escaped\n" }))),
				fauxAssistantMessage("done"),
			]);
			await h.session.prompt("write through the links");

			const results = h.toolResults();
			expect(results).toHaveLength(cases.length);
			for (const [index, [spelling, target]] of cases.entries()) {
				expect(results[index]!.text, JSON.stringify(spelling)).toContain(
					`Blocked write outside project working directory: "${target}"`,
				);
				expect(results[index]!.isError, JSON.stringify(spelling)).toBe(true);
			}
			expect(fs.readdirSync(outsideDir)).toEqual([]);
		} finally {
			await h.dispose();
		}
	});

	it("allows paths Pi keeps inside the project, without a prompt", async () => {
		const toolCall = loadToolCallHandler();
		const inProject: [spelling: string, file: string][] = [
			[" notes.txt", path.join(projectCwd, " notes.txt")],
			["$HOME/notes.txt", path.join(projectCwd, "$HOME", "notes.txt")],
			["${HOME}/notes.txt", path.join(projectCwd, "${HOME}", "notes.txt")],
			// ` ..` is a directory name, not the parent directory.
			[" ../notes.txt", path.join(projectCwd, " ..", "notes.txt")],
			["'quoted.txt'", path.join(projectCwd, "'quoted.txt'")],
		];
		const titles: string[] = [];
		const ctx = handlerContext(async (title) => {
			titles.push(title);
			return "Deny";
		});
		for (const [spelling] of inProject) {
			for (const toolName of ["write", "edit"]) {
				expect(await toolCall({ toolName, input: { path: spelling } }, ctx), `${toolName} ${spelling}`).toBeUndefined();
			}
		}
		expect(titles).toEqual([]);

		const h = await startHeadlessSession();
		try {
			h.faux.setResponses([
				fauxAssistantMessage(inProject.map(([spelling]) => fauxToolCall("write", { path: spelling, content: "v1\n" }))),
				fauxAssistantMessage(
					inProject.map(([spelling]) =>
						fauxToolCall("edit", { path: spelling, edits: [{ oldText: "v1", newText: "v2" }] }),
					),
				),
				fauxAssistantMessage("done"),
			]);
			await h.session.prompt("write and edit inside the project");

			expect(h.toolResults().filter((result) => result.isError)).toEqual([]);
			for (const [spelling, file] of inProject) {
				expect(await readFile(file, "utf8"), spelling).toBe("v2\n");
			}
			expect(fs.readdirSync(outsideDir)).toEqual([]);
			expect(fs.readdirSync(os.homedir())).toEqual([]);
		} finally {
			await h.dispose();
		}
	});

	it("keeps the ../ rule for the path as Pi reads it", async () => {
		const toolCall = loadToolCallHandler();
		const sibling = `${path.basename(sandboxRoot)}-sibling`;
		const target = path.join(resolveCanonicalPath(os.tmpdir()), sibling, "f.txt");

		// A temp path outside this sandbox is allowed by its absolute spelling, but not by climbing out with `../`.
		expect(await toolCall({ toolName: "write", input: { path: target } }, handlerContext())).toBeUndefined();
		for (const spelling of [`../../${sibling}/f.txt`, `@../../${sibling}/f.txt`]) {
			for (const toolName of ["write", "edit"]) {
				const result = await toolCall({ toolName, input: { path: spelling } }, handlerContext());
				expect(result, `${toolName} ${spelling}`).toMatchObject({ block: true });
				expect(result?.reason, `${toolName} ${spelling}`).toContain(
					`Blocked write outside project working directory: "${target}"`,
				);
			}
		}
		// With a leading space the first segment is a directory named ` ..`, so Pi stays inside the project.
		expect(
			await toolCall({ toolName: "write", input: { path: ` ../../${sibling}/f.txt` } }, handlerContext()),
		).toBeUndefined();
	});

	it("follows a dangling symlink's target text the way the OS does", async () => {
		const toolCall = loadToolCallHandler();
		// The OS reads link text literally: `$HOME` and " " are directory names to climb out of.
		await mkdir(path.join(projectCwd, "a", "$HOME"), { recursive: true });
		await mkdir(path.join(projectCwd, " "), { recursive: true });
		await mkdir(path.join(sandboxRoot, "tmp", "probe"), { recursive: true });
		await symlink("$HOME/../../../outside/via-home.txt", path.join(projectCwd, "a", "home-link"));
		await symlink(" /../../tmp/probe/via-space.txt", path.join(projectCwd, "space-link"));
		const links: [spelling: string, target: string][] = [
			["a/home-link", path.join(canonicalRoot, "outside", "via-home.txt")],
			["space-link", path.join(canonicalRoot, "tmp", "probe", "via-space.txt")],
		];

		for (const [spelling, target] of links) {
			for (const toolName of ["write", "edit"]) {
				const result = await toolCall({ toolName, input: { path: spelling } }, handlerContext());
				expect(result, `${toolName} ${spelling}`).toMatchObject({ block: true });
				expect(result?.reason, `${toolName} ${spelling}`).toContain(
					`Blocked write outside project working directory: "${target}"`,
				);
			}
		}

		// Writing through each link creates exactly the file the guard named.
		for (const [spelling, target] of links) {
			await writeFile(path.join(projectCwd, spelling), "followed\n", "utf8");
			expect(await readFile(target, "utf8"), spelling).toBe("followed\n");
		}
	});
});
