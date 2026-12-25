import * as fs from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
import { startAutomationSession } from "../../../tests/support/automation.ts";
import agentBrowserExtension, {
	AGENT_BROWSER_SHARED_KEY,
	AGENT_BROWSER_STATUS_KEY,
	CHILD_SESSION_HOOKS,
	deriveBrowserSessionId,
	formatBrowserStatus,
	INSTALL_HINT,
	parseAgentBrowserArgv,
	runAgentBrowser,
	type ChildSessionHook,
} from "../index.ts";
import { closeTrackedSessions, formatCloseSummary, MAX_RESULT_LINES } from "../../automation-sessions.ts";

const extensionPath = fileURLToPath(new URL("../index.ts", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const skillsRoot = path.join(repoRoot, "extensions/agent-browser/skills");
const skillDir = path.join(skillsRoot, "agent-browser");

// Minimal valid 1x1 transparent PNG
const ONE_BY_ONE_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

interface RecordedInvocation {
	argv: string[];
	cwd: string;
	session: string | undefined;
}

let sandboxRoot: string;
let projectCwd: string;
let agentDir: string;
let sessionDir: string;
let fakeBinPath: string;
let logFilePath: string;
let prevAgentDir: string | undefined;
let prevBrowserBin: string | undefined;

async function createFakeAgentBrowserBinary(binPath: string, logPath: string): Promise<void> {
	const script = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");

const argv = process.argv.slice(2);
const record = {
	argv,
	cwd: process.cwd(),
	session: process.env.AGENT_BROWSER_SESSION,
};
const logFile = ${JSON.stringify(logPath)};
fs.appendFileSync(logFile, JSON.stringify(record) + "\\n", "utf8");

// Parse flags and subcommand
const valueFlags = new Set([
	"--session", "-s", "--session-name", "--restore-save", "--restore-check-url",
	"--restore-check-text", "--restore-check-fn", "--cdp", "--cdp-headers", "--provider", "-p",
	"--device", "--engine", "--config", "--namespace", "--profile", "--state", "--headers",
	"--executable-path", "--extension", "--extensions", "--init-script", "--enable", "--args",
	"--user-agent", "--proxy", "--proxy-bypass", "--ca-cert", "--allowed-domains",
	"--idle-timeout", "--max-output", "--capture", "--action-policy", "--confirm-actions",
	"--color-scheme", "--input-mode", "--screenshot-dir", "--screenshot-quality",
	"--screenshot-format", "--download-path", "--model",
]);
const shotValueFlags = new Set(["--selector", "-S", "--format", "--quality", "--clip", "--threshold"]);
const restoreCommands = new Set([
	"screenshot", "pdf", "trace", "state", "download", "record", "network", "profiler", "diff",
	"close", "skills", "doctor", "install", "upgrade", "help", "version",
]);

let subcommand;
let subIdx = -1;
let endOfFlags = false;
let isHelp = false;
for (let i = 0; i < argv.length; i++) {
	const tok = argv[i];
	if (!endOfFlags) {
		if (tok === "--") {
			endOfFlags = true;
			continue;
		}
		if (valueFlags.has(tok)) {
			i++;
			continue;
		}
		if (subcommand === "screenshot" && shotValueFlags.has(tok)) {
			i++;
			continue;
		}
		if (tok === "--help" || tok === "-h") {
			isHelp = true;
			continue;
		}
		if (tok === "--restore") {
			const next = argv[i + 1];
			if (subcommand === undefined && typeof next === "string" && !next.startsWith("-") && !restoreCommands.has(next)) {
				i++;
			}
			continue;
		}
		if (tok.startsWith("-")) {
			if (argv[i + 1] === "true" || argv[i + 1] === "false") i++;
			continue;
		}
	}
	if (subcommand === undefined) {
		subcommand = tok;
		subIdx = i;
	}
}

if (isHelp) {
	process.stdout.write("Usage: agent-browser " + (subcommand || "<command>") + " [options]\\n");
} else if (subcommand === "hang") {
	setTimeout(() => process.exit(0), 60000);
} else if (subcommand === "flood") {
	const lines = [];
	for (let i = 0; i < 2500; i++) {
		lines.push("line-" + i + "-payload");
	}
	process.stdout.write(lines.join("\\n") + "\\n");
} else if (subcommand === "large-output") {
	process.stdout.write("a".repeat(50 * 1024 - 1) + "€");
	process.stderr.write("err\\n".repeat(2000) + "x".repeat(4 * 1024 * 1024));
} else if (subcommand === "fail" || (subcommand === "close" && fs.existsSync(logFile + ".fail-close"))) {
	process.stderr.write("simulated browser error\\n");
	process.exitCode = 2;
} else if (subcommand === "doctor") {
	process.stdout.write("agent-browser doctor: OK (chromium ready)\\n");
} else if (subcommand === "skills") {
	process.stdout.write("# agent-browser core skill\\nopen -> snapshot -i -> click @e1 -> screenshot -> close\\n");
} else if (subcommand === "screenshot") {
	// screenshot [selector] [path]: the CLI keeps "--" itself as a positional.
	const positionals = [];
	let shotEndOfFlags = false;
	for (let i = subIdx + 1; i < argv.length; i++) {
		const tok = argv[i];
		if (!shotEndOfFlags) {
			if (tok === "--") {
				shotEndOfFlags = true;
				positionals.push(tok);
				continue;
			}
			if (valueFlags.has(tok) || shotValueFlags.has(tok)) {
				i++;
				continue;
			}
			if (tok.startsWith("-")) {
				if (argv[i + 1] === "true" || argv[i + 1] === "false") i++;
				continue;
			}
		}
		positionals.push(tok);
	}
	let targetPath;
	if (positionals.length >= 2) {
		targetPath = positionals[1];
	} else if (positionals.length === 1) {
		const first = positionals[0];
		const isRelativePath = first.startsWith("./") || first.startsWith("../");
		const isSelector = !isRelativePath && (first.startsWith(".") || first.startsWith("#") || first.startsWith("@"));
		const hasPathExtension = [".png", ".jpg", ".jpeg", ".webp"].some((ext) => first.toLowerCase().endsWith(ext));
		const isPath = isRelativePath || first.includes("/") || hasPathExtension;
		targetPath = isSelector || !isPath ? undefined : first;
	}
	if (targetPath) {
		const resolved = path.resolve(process.cwd(), targetPath);
		fs.mkdirSync(path.dirname(resolved), { recursive: true });
		fs.writeFileSync(resolved, Buffer.from(${JSON.stringify(ONE_BY_ONE_PNG_BASE64)}, "base64"));
		process.stdout.write("Saved screenshot to " + resolved + "\\n");
	} else {
		process.stdout.write("Screenshot captured\\n");
	}
} else if (subcommand === "snapshot") {
	process.stdout.write("- document:\\n  - button \\"Submit\\" [@e1]\\n  - textbox \\"Search\\" [@e2]\\n");
} else {
	process.stdout.write(JSON.stringify({ ok: true, subcommand, argv, session: process.env.AGENT_BROWSER_SESSION }) + "\\n");
}
`;
	await writeFile(binPath, script, "utf8");
	await chmod(binPath, 0o755);
}

async function readInvocations(): Promise<RecordedInvocation[]> {
	if (!fs.existsSync(logFilePath)) return [];
	const content = await readFile(logFilePath, "utf8");
	return content
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as RecordedInvocation);
}

beforeEach(async () => {
	sandboxRoot = await mkdtemp(path.join(os.tmpdir(), "pi-agent-browser-test-"));
	projectCwd = path.join(sandboxRoot, "project");
	agentDir = path.join(sandboxRoot, "agent");
	sessionDir = path.join(sandboxRoot, "sessions");
	fakeBinPath = path.join(sandboxRoot, "fake-agent-browser");
	logFilePath = path.join(sandboxRoot, "invocations.jsonl");

	await Promise.all([
		mkdir(projectCwd, { recursive: true }),
		mkdir(agentDir, { recursive: true }),
		mkdir(sessionDir, { recursive: true }),
	]);
	await createFakeAgentBrowserBinary(fakeBinPath, logFilePath);

	prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	prevBrowserBin = process.env.AGENT_BROWSER_BIN;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.AGENT_BROWSER_BIN = fakeBinPath;

	delete (globalThis as Record<symbol, unknown>)[AGENT_BROWSER_SHARED_KEY];
	delete (globalThis as Record<symbol, unknown>)[CHILD_SESSION_HOOKS];
});

afterEach(async () => {
	delete (globalThis as Record<symbol, unknown>)[AGENT_BROWSER_SHARED_KEY];
	delete (globalThis as Record<symbol, unknown>)[CHILD_SESSION_HOOKS];

	if (prevAgentDir === undefined) {
		delete process.env.PI_CODING_AGENT_DIR;
	} else {
		process.env.PI_CODING_AGENT_DIR = prevAgentDir;
	}
	if (prevBrowserBin === undefined) {
		delete process.env.AGENT_BROWSER_BIN;
	} else {
		process.env.AGENT_BROWSER_BIN = prevBrowserBin;
	}

	await rm(sandboxRoot, { recursive: true, force: true });
});

describe("AC-1 — Skill discovery and frontmatter contracts", () => {
	it("discovers the agent-browser skill via Pi's DefaultResourceLoader with valid frontmatter and workflow guidance", async () => {
		const loader = new DefaultResourceLoader({
			cwd: projectCwd,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			noExtensions: true,
			noSkills: true,
			noThemes: true,
			noContextFiles: true,
			noPromptTemplates: true,
			additionalSkillPaths: [skillsRoot],
		});
		await loader.reload();

		const { skills, diagnostics } = loader.getSkills();
		expect(diagnostics).toEqual([]);
		const matches = skills.filter((s) => s.name === "agent-browser");
		expect(matches).toHaveLength(1);

		const [skill] = matches;
		expect(skill!.filePath).toBe(path.join(skillDir, "SKILL.md"));
		expect(skill!.baseDir).toBe(skillDir);
		expect(skill!.disableModelInvocation).toBe(false);
		expect(skill!.description).toContain("Browser automation");
		expect(skill!.description).toContain("agent-browser");

		const skillContent = await readFile(skill!.filePath, "utf8");
		expect(skillContent).toContain("skills get core");
		expect(skillContent).toContain('["skills", "get", "core"]');
		expect(skillContent).toContain("agent_browser");
		expect(skillContent).toContain("snapshot -i");
		expect(skillContent).toContain("@e1");
		expect(skillContent).toContain("screenshot");
		expect(skillContent).toContain("close");
		expect(skillContent).not.toContain(repoRoot);
	});
});

describe("AC-2 & AC-3 — Direct argv execution, session isolation, and inline screenshots", () => {
	it("derives deterministic Pi-scoped browser session IDs and parses argv flags and screenshot paths", () => {
		expect(deriveBrowserSessionId()).toBe("pi-default");
		expect(deriveBrowserSessionId({ sessionId: "abc-123" })).toBe("pi-abc-123");
		expect(
			deriveBrowserSessionId({
				sessionManager: { getSessionId: () => "session/with spaces & symbols!" },
			}),
		).toBe("pi-session-with-spaces-symbols");
		expect(
			deriveBrowserSessionId({
				sessionManager: { getSessionFile: () => "/tmp/sessions/2026-session-xyz.jsonl" },
			}),
		).toBe("pi-2026-session-xyz");

		expect(parseAgentBrowserArgv(["open", "https://example.com"])).toEqual({
			explicitSession: undefined,
			subcommand: "open",
			screenshotPath: undefined,
			screenshotBase64: false,
		});
		expect(parseAgentBrowserArgv(["--session", "custom-1", "snapshot", "-i"])).toEqual({
			explicitSession: "custom-1",
			subcommand: "snapshot",
			screenshotPath: undefined,
			screenshotBase64: false,
		});
		expect(parseAgentBrowserArgv(["--session=custom-2", "--headed", "click", "@e1"])).toEqual({
			explicitSession: "custom-2",
			subcommand: "click",
			screenshotPath: undefined,
			screenshotBase64: false,
		});
		expect(parseAgentBrowserArgv(["screenshot", "--full", "--selector", "#app", "out/shot.png"])).toEqual({
			explicitSession: undefined,
			subcommand: "screenshot",
			screenshotPath: "out/shot.png",
			screenshotBase64: false,
		});
		expect(parseAgentBrowserArgv(["screenshot", "--base64"])).toEqual({
			explicitSession: undefined,
			subcommand: "screenshot",
			screenshotPath: undefined,
			screenshotBase64: true,
		});
	});

	it("treats -s as a selector without changing the browser session", async () => {
		const cases = [
			{ argv: ["snapshot", "-s", "#main"], session: "pi-default" },
			{ argv: ["-s", "#main", "snapshot"], session: "pi-default" },
			{ argv: ["snapshot", "-s=main"], session: "pi-default" },
			{ argv: ["snapshot", "--session", "explicit", "-s", "#main"], session: "explicit" },
		];
		for (const { argv, session } of cases) {
			const result = await runAgentBrowser({ argv, cwd: projectCwd });
			expect(result).toMatchObject({ ok: true, session, subcommand: "snapshot" });
			expect((await readInvocations()).at(-1)).toMatchObject({ argv, session });
		}

		const argv = ["snapshot", "-s", "main"];
		const fromParameter = await runAgentBrowser({ argv, session: "parameter", cwd: projectCwd });
		expect(fromParameter.session).toBe("parameter");
		expect((await readInvocations()).at(-1)).toMatchObject({ argv, session: "parameter" });
		const fromEnv = await runAgentBrowser({ argv, env: { AGENT_BROWSER_SESSION: "from-env" }, cwd: projectCwd });
		expect(fromEnv.session).toBe("from-env");
		expect((await readInvocations()).at(-1)).toMatchObject({ argv, session: "from-env" });

		expect(parseAgentBrowserArgv(["screenshot", "-s", "#main", "out.png"])).toMatchObject({
			explicitSession: undefined, subcommand: "screenshot", screenshotPath: "out.png",
		});
	});

	it("consumes values for every global value flag before and after subcommands", async () => {
		const flagCases: ReadonlyArray<readonly [flag: string, value: string]> = [
			["-s", "#main"],
			["--session-name", "persisted-auth"],
			["--restore-save", "always"],
			["--restore-check-url", "**/app"],
			["--restore-check-text", "Dashboard"],
			["--restore-check-fn", "window.ready"],
			["--cdp", "9222"],
			["--cdp-headers", '{"Authorization":"Bearer x"}'],
			["--provider", "browserbase"],
			["-p", "ios"],
			["--device", "iPhone 15"],
			["--engine", "chrome"],
			["--config", "agent-browser.json"],
			["--namespace", "team-a"],
			["--profile", "Default"],
			["--state", "auth/state.json"],
			["--headers", '{"Authorization":"Bearer x"}'],
			["--executable-path", "/usr/bin/chromium"],
			["--extension", "/ext/one"],
			["--extensions", "/ext/one,/ext/two"],
			["--init-script", "scripts/init.js"],
			["--enable", "react-devtools"],
			["--args", "--disable-gpu,--no-sandbox"],
			["--user-agent", "my-agent/1.0"],
			["--proxy", "http://127.0.0.1:7890"],
			["--proxy-bypass", "localhost,127.0.0.1"],
			["--ca-cert", "certs/ca.pem"],
			["--allowed-domains", "example.com"],
			["--idle-timeout", "10m"],
			["--max-output", "5000"],
			["--capture", "flow"],
			["--action-policy", "policy.json"],
			["--confirm-actions", "download"],
			["--color-scheme", "dark"],
			["--input-mode", "human"],
			["--screenshot-dir", "shots"],
			["--screenshot-quality", "80"],
			["--screenshot-format", "jpeg"],
			["--download-path", "/tmp/downloads"],
			["--model", "gpt-5"],
		];

		for (const [flag, value] of flagCases) {
			// Space-separated before regular subcommand
			expect(parseAgentBrowserArgv([flag, value, "open", "https://example.com"])).toEqual({
				explicitSession: undefined,
				subcommand: "open",
				screenshotPath: undefined,
				screenshotBase64: false,
			});

			// Equals-separated before regular subcommand
			expect(parseAgentBrowserArgv([`${flag}=${value}`, "open", "https://example.com"])).toEqual({
				explicitSession: undefined,
				subcommand: "open",
				screenshotPath: undefined,
				screenshotBase64: false,
			});

			// Space-separated before screenshot (no explicit path)
			expect(parseAgentBrowserArgv([flag, value, "screenshot"])).toEqual({
				explicitSession: undefined,
				subcommand: "screenshot",
				screenshotPath: undefined,
				screenshotBase64: false,
			});

			// Equals-separated before screenshot with explicit path
			expect(parseAgentBrowserArgv([`${flag}=${value}`, "screenshot", "out/shot.png"])).toEqual({
				explicitSession: undefined,
				subcommand: "screenshot",
				screenshotPath: "out/shot.png",
				screenshotBase64: false,
			});

			// Space-separated after screenshot does not consume value as screenshotPath
			expect(parseAgentBrowserArgv(["screenshot", flag, value, "out/shot.png"])).toEqual({
				explicitSession: undefined,
				subcommand: "screenshot",
				screenshotPath: "out/shot.png",
				screenshotBase64: false,
			});

			// Space-separated before meta-subcommand (close)
			expect(parseAgentBrowserArgv([flag, value, "close"])).toEqual({
				explicitSession: undefined,
				subcommand: "close",
				screenshotPath: undefined,
				screenshotBase64: false,
			});

			// Equals-separated before meta-subcommand (close)
			expect(parseAgentBrowserArgv([`${flag}=${value}`, "close"])).toEqual({
				explicitSession: undefined,
				subcommand: "close",
				screenshotPath: undefined,
				screenshotBase64: false,
			});
		}

		// Multiple global value flags chained together with --session
		expect(
			parseAgentBrowserArgv([
				"--session-name",
				"work",
				"--executable-path",
				"/opt/chrome",
				"--extensions",
				"/ext/a",
				"--args",
				"--headless=new",
				"--proxy-bypass",
				"*.internal",
				"--state",
				"state.json",
				"--download-path",
				"/tmp/dl",
				"--session",
				"explicit-1",
				"screenshot",
				"out/combined.png",
			]),
		).toEqual({
			explicitSession: "explicit-1",
			subcommand: "screenshot",
			screenshotPath: "out/combined.png",
			screenshotBase64: false,
		});

		// End-to-end check: runAgentBrowser still captures inline screenshot and prepends --session for close
		const shotRes = await runAgentBrowser({
			argv: ["--download-path", "/tmp/downloads", "screenshot"],
			session: "pi-flag-test",
			cwd: projectCwd,
		});
		expect(shotRes.ok).toBe(true);
		expect(shotRes.subcommand).toBe("screenshot");
		expect(shotRes.image).toBeDefined();
		expect(shotRes.image!.data).toBe(ONE_BY_ONE_PNG_BASE64);

		const closeRes = await runAgentBrowser({
			argv: ["--session-name", "persisted-auth", "close"],
			session: "pi-flag-test",
			cwd: projectCwd,
		});
		expect(closeRes.ok).toBe(true);
		expect(closeRes.subcommand).toBe("close");
		const invocations = await readInvocations();
		expect(invocations.at(-1)?.argv).toEqual([
			"--session",
			"pi-flag-test",
			"--session-name",
			"persisted-auth",
			"close",
		]);
	});

	it("parses screenshot [selector] [path], --restore [name], and optional boolean values like the CLI", async () => {
		// Two positionals: the first is a selector, the second is the path.
		expect(parseAgentBrowserArgv(["screenshot", "#main", "out/sel.png"])).toEqual({
			explicitSession: undefined,
			subcommand: "screenshot",
			screenshotPath: "out/sel.png",
			screenshotBase64: false,
		});
		// One positional: a plain selector writes to a temporary directory.
		for (const selector of ["#main", ".card", "@e3"]) {
			expect(parseAgentBrowserArgv(["screenshot", selector]), selector).toEqual({
				explicitSession: undefined,
				subcommand: "screenshot",
				screenshotPath: undefined,
				screenshotBase64: false,
			});
		}
		expect(parseAgentBrowserArgv(["screenshot", "out/shot.png"])).toMatchObject({ screenshotPath: "out/shot.png" });
		expect(parseAgentBrowserArgv(["screenshot", "shot.png"])).toMatchObject({ screenshotPath: "shot.png" });
		expect(parseAgentBrowserArgv(["screenshot", "./shot"])).toMatchObject({ screenshotPath: "./shot" });

		// `--restore [name]` never swallows a command, and a `--restore` after the command takes no name.
		expect(parseAgentBrowserArgv(["--restore", "screenshot", "out/shot.png"])).toMatchObject({
			subcommand: "screenshot",
			screenshotPath: "out/shot.png",
		});
		expect(parseAgentBrowserArgv(["--restore", "my-key", "screenshot", "out/shot.png"])).toMatchObject({
			subcommand: "screenshot",
			screenshotPath: "out/shot.png",
		});
		expect(parseAgentBrowserArgv(["--restore=my-key", "screenshot", "out/shot.png"])).toMatchObject({
			subcommand: "screenshot",
			screenshotPath: "out/shot.png",
		});
		expect(parseAgentBrowserArgv(["screenshot", "#main", "out/shot.png", "--restore", "my-key"])).toMatchObject({
			subcommand: "screenshot",
			screenshotPath: "out/shot.png",
		});
		expect(parseAgentBrowserArgv(["--restore", "close"])).toMatchObject({ subcommand: "close" });
		expect(parseAgentBrowserArgv(["--restore", "my-key", "close"])).toMatchObject({ subcommand: "close" });

		// Boolean flags take an optional `true`/`false` value that is never the command.
		expect(parseAgentBrowserArgv(["--hide-scrollbars", "false", "screenshot", "out/shot.png"])).toMatchObject({
			subcommand: "screenshot",
			screenshotPath: "out/shot.png",
		});
		expect(parseAgentBrowserArgv(["--headed", "true", "screenshot"])).toMatchObject({
			subcommand: "screenshot",
			screenshotPath: undefined,
		});
		// `-q` is the global quiet flag, so the next token is the path.
		expect(parseAgentBrowserArgv(["screenshot", "-q", "out/shot.png"])).toMatchObject({ screenshotPath: "out/shot.png" });

		// Execution: a selector-only screenshot still gets a temporary path appended after the selector.
		const selectorShot = await runAgentBrowser({
			argv: ["screenshot", "#main"],
			session: "pi-selector-test",
			cwd: projectCwd,
		});
		expect(selectorShot.ok).toBe(true);
		expect(selectorShot.subcommand).toBe("screenshot");
		expect(selectorShot.image).toBeDefined();
		expect(selectorShot.image!.data).toBe(ONE_BY_ONE_PNG_BASE64);
		expect(fs.existsSync(selectorShot.image!.path)).toBe(false);
		const selectorInvocation = (await readInvocations()).at(-1)!;
		expect(selectorInvocation.argv.slice(0, 2)).toEqual(["screenshot", "#main"]);
		expect(selectorInvocation.argv).toHaveLength(3);
		expect(selectorInvocation.argv[2]).toBe(selectorShot.image!.path);

		// Execution: with a selector and a path, the path is the second positional and stays on disk.
		const selectorPathShot = await runAgentBrowser({
			argv: ["screenshot", ".card", "artifacts/sel.png"],
			session: "pi-selector-test",
			cwd: projectCwd,
		});
		expect(selectorPathShot.image?.path).toBe(path.join(projectCwd, "artifacts/sel.png"));
		expect(fs.existsSync(path.join(projectCwd, "artifacts/sel.png"))).toBe(true);

		// Execution: an unlisted value flag no longer turns its value into the subcommand.
		const flaggedShot = await runAgentBrowser({
			argv: ["--color-scheme", "dark", "screenshot", "artifacts/flagged.png"],
			session: "pi-selector-test",
			cwd: projectCwd,
		});
		expect(flaggedShot.subcommand).toBe("screenshot");
		expect(flaggedShot.image?.path).toBe(path.join(projectCwd, "artifacts/flagged.png"));

		const restoreShot = await runAgentBrowser({
			argv: ["--restore", "my-key", "screenshot"],
			session: "pi-selector-test",
			cwd: projectCwd,
		});
		expect(restoreShot.subcommand).toBe("screenshot");
		expect(restoreShot.image).toBeDefined();
	});

	it("executes agent-browser without shell expansion, isolates AGENT_BROWSER_SESSION, and enforces timeout, truncation, and ENOENT install hints", async () => {
		const literalArg = "https://example.com/?q=$(echo injected);rm -rf /";
		const res = await runAgentBrowser({
			argv: ["open", literalArg],
			session: "pi-session-1",
			cwd: projectCwd,
		});
		expect(res.ok).toBe(true);
		expect(res.status).toBe("success");
		expect(res.session).toBe("pi-session-1");

		const invocations = await readInvocations();
		expect(invocations).toHaveLength(1);
		expect(invocations[0]!.argv).toEqual(["open", literalArg]);
		expect(invocations[0]!.session).toBe("pi-session-1");

		// Explicit --session in argv overrides options.session
		const overrideRes = await runAgentBrowser({
			argv: ["--session", "override-sess", "snapshot", "-i"],
			session: "pi-session-1",
			cwd: projectCwd,
		});
		expect(overrideRes.ok).toBe(true);
		expect(overrideRes.session).toBe("override-sess");

		// Output truncation
		const floodRes = await runAgentBrowser({
			argv: ["flood"],
			session: "pi-session-1",
			cwd: projectCwd,
		});
		expect(floodRes.ok).toBe(true);
		expect(floodRes.status).toBe("truncated");
		expect(floodRes.stdoutTruncated).toBe(true);
		expect(floodRes.stdout.split("\n").length).toBeLessThanOrEqual(MAX_RESULT_LINES);

		// Timeout
		const timeoutRes = await runAgentBrowser({
			argv: ["hang"],
			session: "pi-session-1",
			cwd: projectCwd,
			timeoutMs: 150,
		});
		expect(timeoutRes.ok).toBe(false);
		expect(timeoutRes.status).toBe("timeout");
		expect(timeoutRes.stderr).toBe("agent-browser timed out after 150 ms.");

		// Missing binary (ENOENT)
		const missingRes = await runAgentBrowser({
			argv: ["open", "https://example.com"],
			binary: path.join(sandboxRoot, "does-not-exist-agent-browser"),
			cwd: projectCwd,
		});
		expect(missingRes.ok).toBe(false);
		expect(missingRes.status).toBe("unavailable");
		expect(missingRes.message).toBe(INSTALL_HINT);
		expect(missingRes.stderr).toContain("npm install -g agent-browser && agent-browser install");
	});

	it("bounds stdout by UTF-8 bytes and stderr by lines independently", async () => {
		const result = await runAgentBrowser({ argv: ["large-output"], cwd: projectCwd });
		expect(result.status).toBe("truncated");
		expect(result.stdoutTruncated).toBe(true);
		expect(result.stderrTruncated).toBe(true);
		expect(result.stdout).toBe("a".repeat(50 * 1024 - 1));
		expect(result.stderr).toBe(Array(2000).fill("err").join("\n"));
		expect(result.message).toBe("Output exceeded 2000 lines or 50 KiB and was truncated.");
		expect(result).not.toHaveProperty("rawStdout");
	});

	it("keeps exit diagnostics separate from a synchronous spawn failure", async () => {
		const failed = await runAgentBrowser({ argv: ["fail"], cwd: projectCwd });
		expect(failed).toMatchObject({
			status: "error",
			exitCode: 2,
			stderr: "simulated browser error\n",
			message: "agent-browser exited with code 2.",
		});

		const invalid = await runAgentBrowser({ argv: ["open", "bad\0arg"], cwd: projectCwd });
		expect(invalid.status).toBe("error");
		expect(invalid.exitCode).toBeNull();
		expect(invalid.message).toContain(`Failed to execute ${fakeBinPath}:`);
		expect(invalid.stderr).toBe(invalid.message);
		expect(await readInvocations()).toHaveLength(1);
	});

	it("skips spawning on pre-abort and leaves base64 screenshot argv intact", async () => {
		const cancelled = await runAgentBrowser({ argv: ["open"], signal: AbortSignal.abort() });
		expect(cancelled).toMatchObject({
			status: "cancelled",
			message: "agent-browser invocation was cancelled before spawn.",
			stderr: "",
		});
		expect(await readInvocations()).toEqual([]);

		const argv = ["screenshot", "--base64"];
		const shot = await runAgentBrowser({ argv, cwd: projectCwd, env: { AGENT_BROWSER_SESSION: "from-env" } });
		expect(shot.ok).toBe(true);
		expect(shot.image).toBeUndefined();
		expect((await readInvocations())[0]).toMatchObject({ argv, session: "from-env" });
	});

	it("AC-3 captures screenshots via temporary file (cleaned up afterward) or caller-supplied path and returns inline image data", async () => {
		// 1. Default screenshot without explicit path -> temp file created, read, and deleted
		const defaultShot = await runAgentBrowser({
			argv: ["screenshot"],
			session: "pi-shot-test",
			cwd: projectCwd,
		});
		expect(defaultShot.ok).toBe(true);
		expect(defaultShot.image).toBeDefined();
		expect(defaultShot.image!.mimeType).toBe("image/png");
		expect(defaultShot.image!.data).toBe(ONE_BY_ONE_PNG_BASE64);
		// Temp file must be cleaned up in finally
		expect(fs.existsSync(defaultShot.image!.path)).toBe(false);
		expect(fs.existsSync(path.dirname(defaultShot.image!.path))).toBe(false);

		// 2. Caller-supplied path -> file kept on disk and returned inline
		const customRelPath = "artifacts/custom-shot.png";
		const customFullPath = path.join(projectCwd, customRelPath);
		const customShot = await runAgentBrowser({
			argv: ["screenshot", customRelPath],
			session: "pi-shot-test",
			cwd: projectCwd,
		});
		expect(customShot.ok).toBe(true);
		expect(customShot.image).toBeDefined();
		expect(customShot.image!.mimeType).toBe("image/png");
		expect(customShot.image!.data).toBe(ONE_BY_ONE_PNG_BASE64);
		expect(customShot.image!.path).toBe(customFullPath);
		expect(fs.existsSync(customFullPath)).toBe(true);
	});

	it("AC-16 respects -- end-of-flags and --help/-h without misclassifying subcommands or targets", async () => {
		// Tokens after -- are positional, not flags
		expect(parseAgentBrowserArgv(["screenshot", "--", "--hyphen.png"])).toEqual({
			explicitSession: undefined,
			subcommand: "screenshot",
			screenshotPath: "--hyphen.png",
			screenshotBase64: false,
		});
		expect(parseAgentBrowserArgv(["screenshot", "--", "--base64"])).toEqual({
			explicitSession: undefined,
			subcommand: "screenshot",
			screenshotPath: "--base64",
			screenshotBase64: false,
		});
		expect(parseAgentBrowserArgv(["screenshot", "--", "--session", "fake-sess"])).toEqual({
			explicitSession: undefined,
			subcommand: "screenshot",
			screenshotPath: "--session",
			screenshotBase64: false,
		});
		expect(
			parseAgentBrowserArgv([
				"--session",
				"real-sess",
				"fill",
				"@e1",
				"--",
				"--session",
				"fake-sess",
				"-s",
				"fake-short",
				"--help",
				"-h",
			]),
		).toEqual({
			explicitSession: "real-sess",
			subcommand: "fill",
			screenshotPath: undefined,
			screenshotBase64: false,
		});
		expect(parseAgentBrowserArgv(["--", "open", "https://example.com"])).toEqual({
			explicitSession: undefined,
			subcommand: "open",
			screenshotPath: undefined,
			screenshotBase64: false,
		});
		expect(parseAgentBrowserArgv(["screenshot", "--", "--help"])).toEqual({
			explicitSession: undefined,
			subcommand: "screenshot",
			screenshotPath: "--help",
			screenshotBase64: false,
		});

		// --help / -h before -- turns the invocation into help without screenshot/close targets
		expect(parseAgentBrowserArgv(["screenshot", "--help"])).toEqual({
			explicitSession: undefined,
			subcommand: "--help",
			screenshotPath: undefined,
			screenshotBase64: false,
		});
		expect(parseAgentBrowserArgv(["screenshot", "existing.png", "-h"])).toEqual({
			explicitSession: undefined,
			subcommand: "-h",
			screenshotPath: undefined,
			screenshotBase64: false,
		});
		expect(parseAgentBrowserArgv(["screenshot", "--base64", "--help"])).toEqual({
			explicitSession: undefined,
			subcommand: "--help",
			screenshotPath: undefined,
			screenshotBase64: false,
		});
		expect(parseAgentBrowserArgv(["close", "--help"])).toEqual({
			explicitSession: undefined,
			subcommand: "--help",
			screenshotPath: undefined,
			screenshotBase64: false,
		});
		expect(parseAgentBrowserArgv(["close", "-h"])).toEqual({
			explicitSession: undefined,
			subcommand: "-h",
			screenshotPath: undefined,
			screenshotBase64: false,
		});
		expect(parseAgentBrowserArgv(["--help", "screenshot", "out.png"])).toEqual({
			explicitSession: undefined,
			subcommand: "--help",
			screenshotPath: undefined,
			screenshotBase64: false,
		});

		// Execution: screenshot --help must not append a temp path or attach an existing image
		const preExistingShot = path.join(projectCwd, "preexisting.png");
		await writeFile(preExistingShot, Buffer.from(ONE_BY_ONE_PNG_BASE64, "base64"));

		const shotHelp = await runAgentBrowser({
			argv: ["screenshot", "--help"],
			session: "pi-help-test",
			cwd: projectCwd,
		});
		expect(shotHelp.ok).toBe(true);
		expect(shotHelp.image).toBeUndefined();
		expect((await readInvocations()).at(-1)?.argv).toEqual(["screenshot", "--help"]);

		const shotExistingHelp = await runAgentBrowser({
			argv: ["screenshot", "preexisting.png", "-h"],
			session: "pi-help-test",
			cwd: projectCwd,
		});
		expect(shotExistingHelp.ok).toBe(true);
		expect(shotExistingHelp.image).toBeUndefined();
		expect((await readInvocations()).at(-1)?.argv).toEqual(["screenshot", "preexisting.png", "-h"]);

		// Execution: close --help must not prepend --session
		const closeHelp = await runAgentBrowser({
			argv: ["close", "--help"],
			session: "pi-help-test",
			cwd: projectCwd,
		});
		expect(closeHelp.ok).toBe(true);
		expect((await readInvocations()).at(-1)?.argv).toEqual(["close", "--help"]);

		// Execution: screenshot -- --hyphen.png treats --hyphen.png as the target path
		const hyphenShot = await runAgentBrowser({
			argv: ["screenshot", "--", "--hyphen.png"],
			session: "pi-help-test",
			cwd: projectCwd,
		});
		expect(hyphenShot.ok).toBe(true);
		expect(hyphenShot.image).toBeDefined();
		expect(hyphenShot.image!.path).toBe(path.join(projectCwd, "--hyphen.png"));
		expect((await readInvocations()).at(-1)?.argv).toEqual(["screenshot", "--", "--hyphen.png"]);
	});

	it("AC-16 normalizes blank session/cwd and distinguishes missing cwd from missing CLI on ENOENT", async () => {
		// Blank session/cwd treated as omitted
		const blankRes = await runAgentBrowser({
			argv: ["doctor"],
			session: "   ",
			cwd: "   ",
		});
		expect(blankRes.ok).toBe(true);
		expect(blankRes.session).toBe("pi-default");
		expect(blankRes.cwd).toBe(process.cwd());

		// Nonexistent cwd with valid binary -> working-directory error, NOT unavailable/INSTALL_HINT
		const missingCwd = path.join(sandboxRoot, "does-not-exist-dir");
		const missingCwdRes = await runAgentBrowser({
			argv: ["doctor"],
			cwd: missingCwd,
		});
		expect(missingCwdRes.ok).toBe(false);
		expect(missingCwdRes.status).toBe("error");
		expect(missingCwdRes.message).toContain("Working directory does not exist");
		expect(missingCwdRes.message).toContain(missingCwd);
		expect(missingCwdRes.stderr).not.toContain("npm install -g agent-browser");

		// File path passed as cwd -> working-directory error, NOT unavailable/INSTALL_HINT
		const notADirPath = path.join(sandboxRoot, "not-a-dir.txt");
		await writeFile(notADirPath, "hello", "utf8");
		const notADirRes = await runAgentBrowser({
			argv: ["doctor"],
			cwd: notADirPath,
		});
		expect(notADirRes.ok).toBe(false);
		expect(notADirRes.status).toBe("error");
		expect(notADirRes.message).toContain("Working directory is not a directory");
		expect(notADirRes.message).toContain(notADirPath);
		expect(notADirRes.stderr).not.toContain("npm install -g agent-browser");

		// Existing cwd with missing binary -> unavailable with INSTALL_HINT
		const missingBinRes = await runAgentBrowser({
			argv: ["doctor"],
			binary: path.join(sandboxRoot, "missing-agent-browser-bin"),
			cwd: projectCwd,
		});
		expect(missingBinRes.ok).toBe(false);
		expect(missingBinRes.status).toBe("unavailable");
		expect(missingBinRes.message).toBe(INSTALL_HINT);
	});
});

describe("AC-2, AC-3, AC-4 — Real Pi session integration, UI status, daemon cleanup, and /agent-browser", () => {
	function startPiSession() {
		return startAutomationSession({
			cwd: projectCwd,
			agentDir,
			sessionDir,
			extensionPath,
			api: "agent-browser-test-api",
			provider: "agent-browser-test",
		});
	}

	it("passes a snapshot selector through the tool in the default Pi session", async () => {
		const h = await startPiSession();
		const session = deriveBrowserSessionId(h.session);
		const argv = ["snapshot", "-s", "#main"];
		try {
			h.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("agent_browser", { argv })]),
				fauxAssistantMessage("snapshot complete"),
			]);
			await h.session.prompt("take a snapshot");
			expect((await readInvocations()).at(-1)).toMatchObject({ argv, session });
			expect(h.ui.currentStatuses.get(AGENT_BROWSER_STATUS_KEY)).toBe(`browser: ${session}`);
		} finally {
			await h.dispose();
		}
	});

	it("omits blank optional tool fields while preserving required argv items and rejecting other invalid values", async () => {
		const h = await startPiSession();
		try {
			const raw = { argv: ["snapshot", "-i"], session: "", cwd: " ", timeoutMs: 0 };
			const original = structuredClone(raw);
			h.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("agent_browser", raw)]),
				fauxAssistantMessage("snapshot complete"),
			]);
			await h.session.prompt("take a snapshot");
			expect(raw).toEqual(original);
			expect(h.toolResultMessages()[0]?.isError).toBe(false);
			const invocation = (await readInvocations()).at(-1)!;
			expect(invocation.argv).toEqual(raw.argv);
			expect(invocation.cwd).toBe(await fs.promises.realpath(projectCwd));
			expect(invocation.session).toBe(deriveBrowserSessionId(h.session));

			h.faux.setResponses([
				fauxAssistantMessage([
					fauxToolCall("agent_browser", { argv: ["snapshot"], timeoutMs: 1 }),
					fauxToolCall("agent_browser", { argv: [""] }),
				]),
				fauxAssistantMessage("invalid calls rejected"),
			]);
			await h.session.prompt("reject invalid calls");
			const results = h.toolResultMessages();
			expect(results.at(-2)?.isError).toBe(true);
			expect(results.at(-2)?.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("timeoutMs") });
			expect(results.at(-1)?.isError).toBe(true);
			expect(results.at(-1)?.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("argv.0") });
			expect(await readInvocations()).toHaveLength(1);
		} finally {
			await h.dispose();
		}
	});

	it("keeps two Pi runtimes independent when one shuts down", async () => {
		function hasBrowserHook() {
			const hooks = (globalThis as Record<symbol, unknown>)[CHILD_SESSION_HOOKS] as Set<ChildSessionHook> | undefined;
			return [...(hooks ?? [])].some((hook) => hook.name === "agent-browser");
		}

		const first = await startPiSession();
		const firstId = deriveBrowserSessionId(first.session);
		try {
			const second = await startPiSession();
			const secondId = deriveBrowserSessionId(second.session);
			try {
				expect(secondId).not.toBe(firstId);
				expect(second.runtime.services.modelRuntime).not.toBe(first.runtime.services.modelRuntime);
				expect(second.getPiApi()).not.toBe(first.getPiApi());
				expect(second.ui.statusHistory).not.toBe(first.ui.statusHistory);
				first.faux.setResponses([
					fauxAssistantMessage([fauxToolCall("agent_browser", { argv: ["snapshot"] })]),
					fauxAssistantMessage("snapshot complete"),
				]);
				second.faux.setResponses([
					fauxAssistantMessage([fauxToolCall("agent_browser", { argv: ["open", "https://example.com"] })]),
					fauxAssistantMessage("opened page"),
				]);
				await second.session.prompt("open example.com");
				await second.session.prompt("/agent-browser status");
				expect(second.ui.currentStatuses.get(AGENT_BROWSER_STATUS_KEY)).toBe(`browser: ${secondId}`);
				expect(first.ui.currentStatuses.has(AGENT_BROWSER_STATUS_KEY)).toBe(false);
				expect(first.ui.notes).toEqual([]);
				expect(first.toolResultMessages()).toEqual([]);
			} finally {
				await second.dispose();
			}
			expect((await readInvocations()).at(-1)?.argv).toEqual(["--session", secondId, "close"]);
			expect(hasBrowserHook()).toBe(true);
			await first.session.prompt("take a snapshot");
			expect((await readInvocations()).at(-1)).toMatchObject({ argv: ["snapshot"], session: firstId });
			expect(first.ui.currentStatuses.get(AGENT_BROWSER_STATUS_KEY)).toBe(`browser: ${firstId}`);
		} finally {
			await first.dispose();
		}
		expect((await readInvocations()).at(-1)?.argv).toEqual(["--session", firstId, "close"]);
		expect(hasBrowserHook()).toBe(false);
	});

	it("registers agent_browser, publishes UI status, returns inline screenshots, and closes daemons on close/switch/shutdown", async () => {
		const h = await startPiSession();
		try {
			const piApi = h.getPiApi();
			expect(piApi.getAllTools()).toContainEqual(
				expect.objectContaining({ name: "agent_browser" }),
			);

			// Child-session hook is registered
			const hooks = (globalThis as Record<symbol, unknown>)[CHILD_SESSION_HOOKS] as Set<ChildSessionHook> | undefined;
			expect(hooks).toBeInstanceOf(Set);
			expect([...(hooks ?? [])].some((item) => item.name === "agent-browser")).toBe(true);

			const expectedSession = deriveBrowserSessionId({
				sessionManager: h.session.sessionManager,
			});

			// 1. Run skills get core (meta command -> does not activate browser status), open, snapshot, screenshot
			h.faux.setResponses([
				fauxAssistantMessage([
					fauxToolCall("agent_browser", { argv: ["skills", "get", "core"] }),
				]),
				fauxAssistantMessage([
					fauxToolCall("agent_browser", { argv: ["open", "https://example.com"] }),
					fauxToolCall("agent_browser", { argv: ["snapshot", "-i"] }),
					fauxToolCall("agent_browser", { argv: ["screenshot"] }),
				]),
				fauxAssistantMessage("browser sequence complete"),
			]);
			await h.session.prompt("open example.com and take screenshot");

			// UI status should show active browser session
			expect(h.ui.currentStatuses.get(AGENT_BROWSER_STATUS_KEY)).toBe(`browser: ${expectedSession}`);

			// Tool results should include inline image block from screenshot
			const toolMessages = h.toolResultMessages();
			const screenshotMsg = toolMessages.find((m) =>
				(m.content ?? []).some((block) => block.type === "image"),
			);
			expect(screenshotMsg).toBeDefined();
			const imgBlock = screenshotMsg!.content!.find((block) => block.type === "image");
			expect(imgBlock).toEqual({
				type: "image",
				data: ONE_BY_ONE_PNG_BASE64,
				mimeType: "image/png",
			});

			// 2. Test /agent-browser status and /agent-browser doctor
			await h.session.prompt("/agent-browser status");
			expect(h.ui.notes.at(-1)?.message).toContain(`Agent Browser: active (${expectedSession}`);

			await h.session.prompt("/agent-browser doctor");
			expect(h.ui.notes.at(-1)?.message).toContain("agent-browser doctor: OK");

			// 3. Test closing via agent_browser tool with ["close"]
			h.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("agent_browser", { argv: ["close"] })]),
				fauxAssistantMessage("closed browser"),
			]);
			await h.session.prompt("close the browser");
			expect(h.ui.currentStatuses.get(AGENT_BROWSER_STATUS_KEY)).toBeUndefined();

			let invocations = await readInvocations();
			expect(
				invocations.some(
					(inv) =>
						inv.argv.includes("close") &&
						inv.argv.includes("--session") &&
						inv.session === expectedSession,
				),
			).toBe(true);

			// 4. Open again and verify session switch (newSession -> session_shutdown) closes the daemon and clears status
			h.faux.setResponses([
				fauxAssistantMessage([
					fauxToolCall("agent_browser", { argv: ["open", "https://example.com/page2"] }),
				]),
				fauxAssistantMessage("opened page 2"),
			]);
			await h.session.prompt("open page 2");
			expect(h.ui.currentStatuses.get(AGENT_BROWSER_STATUS_KEY)).toBe(`browser: ${expectedSession}`);

			const invCountBeforeSwitch = (await readInvocations()).length;
			await h.runtime.newSession();
			expect(h.ui.currentStatuses.get(AGENT_BROWSER_STATUS_KEY)).toBeUndefined();

			invocations = await readInvocations();
			expect(invocations.length).toBeGreaterThan(invCountBeforeSwitch);
			expect(invocations.at(-1)?.argv).toEqual(["--session", expectedSession, "close"]);

			// 5. In the new session, test /agent-browser close
			const secondSession = deriveBrowserSessionId({
				sessionManager: h.session.sessionManager,
			});
			expect(secondSession).not.toBe(expectedSession);
			expect(h.getPiApi()).not.toBe(piApi);
			expect(h.toolResultMessages()).toEqual([]);
			h.faux.setResponses([
				fauxAssistantMessage([
					fauxToolCall("agent_browser", { argv: ["open", "https://example.com/page3"] }),
				]),
				fauxAssistantMessage("opened page 3"),
			]);
			await h.session.prompt("open page 3");
			expect(h.toolResultMessages()).toHaveLength(1);
			expect(h.ui.currentStatuses.get(AGENT_BROWSER_STATUS_KEY)).toBe(`browser: ${secondSession}`);

			await h.session.prompt("/agent-browser close");
			expect(h.ui.notes.at(-1)?.message).toContain(`Closed agent-browser session(s): ${secondSession}`);
			expect(h.ui.currentStatuses.get(AGENT_BROWSER_STATUS_KEY)).toBeUndefined();
		} finally {
			await h.dispose();
		}
	});

	it("keeps sessions across a cancelled switch and failed closes, then closes them on shutdown", async () => {
		const h = await startPiSession();
		const closes = async () =>
			(await readInvocations()).map(({ argv }) => argv).filter((argv) => argv.includes("close"));
		const failing = `${logFilePath}.fail-close`;
		const session = deriveBrowserSessionId(h.session);
		let disposed = false;
		try {
			h.getPiApi().on("session_before_switch", () => ({ cancel: true }));
			h.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("agent_browser", { argv: ["open", "https://example.com"] })]),
				fauxAssistantMessage("opened"),
				fauxAssistantMessage([fauxToolCall("agent_browser", { argv: ["close"] })]),
				fauxAssistantMessage("close failed"),
			]);
			await h.session.prompt("open");
			expect(await h.runtime.newSession()).toMatchObject({ cancelled: true });
			expect(await closes()).toEqual([]);

			await writeFile(failing, "");
			await h.session.prompt("close");
			expect(await closes()).toHaveLength(1);
			await h.session.prompt("/agent-browser close");
			expect(h.ui.notes.at(-1)).toEqual({
				message: `Failed to close agent-browser session(s): ${session} (agent-browser exited with code 2.)`,
				type: "warning",
			});
			expect(h.ui.currentStatuses.get(AGENT_BROWSER_STATUS_KEY)).toBe(`browser: ${session}`);

			await rm(failing);
			await h.dispose();
			disposed = true;
			expect((await closes()).slice(2)).toEqual([["--session", session, "close"]]);
		} finally {
			if (!disposed) await h.dispose();
		}
	});

	it("AC-16 treats blank session/cwd as omitted and keeps session tracking intact on --help in tool execute()", async () => {
		const h = await startPiSession();
		try {
			const expectedSession = deriveBrowserSessionId({
				sessionManager: h.session.sessionManager,
			});

			// 1. screenshot --help while idle does not mark session active or attach an image
			h.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("agent_browser", { argv: ["screenshot", "--help"] })]),
				fauxAssistantMessage("shown help"),
			]);
			await h.session.prompt("show screenshot help");
			expect(h.ui.currentStatuses.get(AGENT_BROWSER_STATUS_KEY)).toBeUndefined();
			expect(
				h.toolResultMessages().some((m) => (m.content ?? []).some((b) => b.type === "image")),
			).toBe(false);

			// 2. Blank/whitespace session and cwd fall back to derived session and session cwd
			h.faux.setResponses([
				fauxAssistantMessage([
					fauxToolCall("agent_browser", {
						argv: ["open", "https://example.com"],
						session: "   ",
						cwd: "   ",
					}),
					fauxToolCall("agent_browser", {
						argv: ["snapshot", "-i"],
						session: "",
						cwd: "",
					}),
				]),
				fauxAssistantMessage("opened with default session and cwd"),
			]);
			await h.session.prompt("open with blank session and cwd");
			expect(h.ui.currentStatuses.get(AGENT_BROWSER_STATUS_KEY)).toBe(`browser: ${expectedSession}`);

			const invocations = await readInvocations();
			const lastTwo = invocations.slice(-2);
			expect(lastTwo).toHaveLength(2);
			for (const inv of lastTwo) {
				expect(inv.session).toBe(expectedSession);
				expect(fs.realpathSync(inv.cwd)).toBe(fs.realpathSync(projectCwd));
			}

			// 3. close --help while active does NOT drop active session tracking
			h.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("agent_browser", { argv: ["close", "--help"] })]),
				fauxAssistantMessage("shown close help"),
			]);
			await h.session.prompt("show close help");
			expect(h.ui.currentStatuses.get(AGENT_BROWSER_STATUS_KEY)).toBe(`browser: ${expectedSession}`);
		} finally {
			await h.dispose();
		}
	});

	it("deduplicates binding to the same pi instance via WeakSet and formats multi-session status", () => {
		expect(formatBrowserStatus(new Set())).toBeUndefined();
		expect(formatBrowserStatus(new Set(["pi-a"]))).toBe("browser: pi-a");
		expect(formatBrowserStatus(new Set(["pi-a", "pi-b", "pi-c"]))).toBe("browser: pi-a (+2)");

		let toolCount = 0;
		let commandCount = 0;
		const fakePi = {
			on: () => () => {},
			registerTool: () => {
				toolCount++;
			},
			registerCommand: () => {
				commandCount++;
			},
		} as any;
		agentBrowserExtension(fakePi);
		agentBrowserExtension(fakePi);
		expect(toolCount).toBe(1);
		expect(commandCount).toBe(1);
	});
});

describe("Shared session closing", () => {
	it("forgets closed sessions and keeps failed ones, with their reasons, for a retry", async () => {
		// "pi-old" stands for a Pi session whose close failed when this instance moved on to "pi-new".
		const activeByPiKey = new Map([["pi-new", new Set(["good", "bad", "slow", "broken"])], ["pi-old", new Set(["old"])]]);
		const run = vi.fn(async ({ session }: { session: string }) => {
			if (session === "broken") throw new Error("spawn failed");
			if (session === "bad") return { ok: false, status: "error" };
			if (session === "slow") return { ok: false, status: "timeout", message: "timed out after 15000 ms." };
			return { ok: true, status: "success" };
		});
		const close = (explicitTargets?: string[]) => closeTrackedSessions({
			activeByPiKey, explicitTargets, config: { statusKey: "test", closeArgv: (session) => ["close", session], run },
		});

		const outcomes = await close(["untracked"]);
		expect(outcomes).toEqual([
			{ session: "untracked" }, { session: "good" }, { session: "bad", failure: "error" },
			{ session: "slow", failure: "timed out after 15000 ms." }, { session: "broken", failure: "spawn failed" }, { session: "old" },
		]);
		expect(formatCloseSummary("test", outcomes)).toBe(
			"Closed test session(s): untracked, good, old; Failed to close test session(s): bad (error), slow (timed out after 15000 ms.), broken (spawn failed)",
		);
		expect(activeByPiKey).toEqual(new Map([["pi-new", new Set(["bad", "slow", "broken"])]]));

		run.mockClear();
		run.mockResolvedValue({ ok: true, status: "success" });
		expect(formatCloseSummary("test", await close())).toBe("Closed test session(s): bad, slow, broken");
		expect(activeByPiKey.size).toBe(0);
	});
});

describe("AC-5 — Repository manifest and documentation contracts", () => {
	it("registers agent-browser skill and extension in package.json before workspace, wires test:agent-browser, and documents it", async () => {
		const [pkgRaw, extReadme] = await Promise.all([
			readFile(path.join(repoRoot, "package.json"), "utf8"),
			readFile(path.join(repoRoot, "extensions/agent-browser/README.md"), "utf8"),
		]);

		const manifest = JSON.parse(pkgRaw) as {
			scripts: Record<string, string>;
			dependencies: Record<string, string>;
			pi: { skills: string[]; extensions: string[] };
		};

		expect(manifest.scripts["test:agent-browser"]).toBe("vitest run extensions/agent-browser");
		expect(manifest.pi.skills).toContain("./extensions/agent-browser/skills");

		const exts = manifest.pi.extensions;
		const agentBrowserIdx = exts.indexOf("./extensions/agent-browser/index.ts");
		const workspaceIdx = exts.indexOf("./extensions/workspace/index.ts");

		expect(agentBrowserIdx).toBeGreaterThanOrEqual(0);
		expect(agentBrowserIdx).toBeLessThan(workspaceIdx);

		for (const expected of [
			"npm install -g agent-browser && agent-browser install",
			"skills get core",
			"agent_browser",
			"AGENT_BROWSER_SESSION",
			"/agent-browser status",
			"/agent-browser close",
			"/agent-browser doctor",
			"npm run test:agent-browser",
		]) {
			expect(extReadme).toContain(expected);
		}
	});
});
