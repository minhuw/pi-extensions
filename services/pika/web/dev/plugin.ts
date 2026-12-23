import fs from "node:fs";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const feedbackDir = path.join(webDir, ".agentation");
const feedbackJsonPath = path.join(feedbackDir, "feedback.json");
const feedbackMdPath = path.join(feedbackDir, "feedback.md");

interface StoredFeedback {
	updatedAt: string;
	lastSubmittedMarkdown?: string;
	items: Record<string, unknown>[];
}

function readStored(): StoredFeedback {
	try {
		return JSON.parse(fs.readFileSync(feedbackJsonPath, "utf8")) as StoredFeedback;
	} catch {
		return { updatedAt: new Date().toISOString(), items: [] };
	}
}

function formatMarkdown(state: StoredFeedback): string {
	if (state.lastSubmittedMarkdown && state.items.length === 0) return state.lastSubmittedMarkdown;
	const lines = [`# pika UI Feedback (Agentation)`, ``, `Updated: ${state.updatedAt}`, ``];
	if (state.lastSubmittedMarkdown) {
		lines.push(`## Latest Submitted Batch`, ``, state.lastSubmittedMarkdown.trim(), ``);
	}
	if (state.items.length > 0) {
		lines.push(`## Live Annotations (${state.items.length})`, ``);
		for (const [idx, item] of state.items.entries()) {
			lines.push(
				`### ${idx + 1}. \`${String(item.elementPath ?? item.element ?? "element")}\` (${String(item.route ?? "/")}, ${String(item.theme ?? "light")})`,
			);
			if (item.reactComponents) lines.push(`- **React**: \`${String(item.reactComponents)}\``);
			if (item.cssClasses) lines.push(`- **Classes**: \`${String(item.cssClasses)}\``);
			if (item.selectedText) lines.push(`- **Selected text**: "${String(item.selectedText)}"`);
			lines.push(`- **Comment**: ${String(item.comment ?? "")}`, ``);
		}
	}
	return `${lines.join("\n").trim()}\n`;
}

function writeStored(state: StoredFeedback) {
	fs.mkdirSync(feedbackDir, { recursive: true });
	fs.writeFileSync(feedbackJsonPath, `${JSON.stringify(state, null, 2)}\n`);
	fs.writeFileSync(feedbackMdPath, formatMarkdown(state));
}

async function readBody(req: IncomingMessage): Promise<string> {
	let body = "";
	for await (const chunk of req) body += String(chunk);
	return body;
}

/** Titles that pi made of a session's first prompt, too long for every line that shows them. */
const LONG_CHINESE_TITLE = "把聊天室里每个会话的名字改成简短好记的英文名，并检查断线重连、服务器重启和升级旧数据库以后名字都不会改变";
const LONG_ENGLISH_TITLE = "Investigate why the relay reconnect test times out on the homelab runner whenever the laptop sleeps and wakes in the middle of a delivery";

/**
 * Dev-only Vite middleware:
 * - Always exposes `/__agentation` so `<Agentation />` persists visual feedback straight to `../.impeccable/agentation.{md,json}`.
 * - In `--mode mock` (`npm run dev:mock`), serves a full in-memory fake pika API on `/api/*` for instant UI previewing.
 */
export function devPreview(mode: string): Plugin {
	return {
		name: "pika-dev-preview",
		apply: "serve",
		async configureServer(server) {
			server.middlewares.use(async (req, res, next) => {
				const rawUrl = req.url ?? "/";
				if (!rawUrl.startsWith("/__agentation")) return next();
				if (req.method === "GET") {
					res.setHeader("Content-Type", "application/json");
					res.end(JSON.stringify(readStored()));
					return;
				}
				if (req.method === "POST") {
					const payload = JSON.parse((await readBody(req)) || "{}") as {
						event?: string;
						output?: string;
						annotations?: Record<string, unknown>[];
						annotation?: Record<string, unknown>;
						route?: string;
						theme?: string;
					};
					const state = readStored();
					state.updatedAt = new Date().toISOString();
					if (payload.event === "clear") {
						state.items = [];
						state.lastSubmittedMarkdown = undefined;
					} else if (payload.event === "submit") {
						state.lastSubmittedMarkdown = payload.output;
						if (Array.isArray(payload.annotations)) {
							state.items = payload.annotations.map((a) => ({ ...a, route: payload.route, theme: payload.theme }));
						}
					} else if (payload.annotation && typeof payload.annotation.id === "string") {
						const id = payload.annotation.id;
						if (payload.annotation.status === "dismissed") {
							state.items = state.items.filter((item) => item.id !== id);
						} else {
							const entry = { ...payload.annotation, route: payload.route, theme: payload.theme };
							const idx = state.items.findIndex((item) => item.id === id);
							if (idx >= 0) state.items[idx] = entry;
							else state.items.push(entry);
						}
					}
					writeStored(state);
					res.setHeader("Content-Type", "application/json");
					res.end(JSON.stringify({ ok: true, count: state.items.length }));
					return;
				}
				res.statusCode = 405;
				res.end();
			});

			if (mode !== "mock") return;

			const { createFakeServer } = await server.ssrLoadModule("./tests/support/server.ts");
			const fx = await server.ssrLoadModule("./tests/support/fixtures.ts");
			const now = Date.now();
			const ago = (mins: number) => new Date(now - mins * 60_000).toISOString();

			const sMainEntries = [
				fx.entry(0, fx.header("s-main", "/Users/minhuw/Code/pi-extensions/services/pika")),
				fx.entry(1, fx.userMessage("Audit `services/pika/web` and refactor the session header and split-pane layout so the ledger owns 60%+ of the first viewport.", 1000)),
				{
					...fx.entry(
						2,
						fx.assistantMessage(
							[
								{ type: "thinking", thinking: "Inspecting `SessionView.tsx`, `trace/Header.tsx`, and `trace/Trajectory.tsx` to measure band heights and test hooks." },
								fx.toolCall("tc-read-1", "read", { path: "web/src/pages/SessionView.tsx" }),
								fx.toolCall("tc-grep-1", "grep", { pattern: "data-kpi", path: "web/tests" }),
							],
							3200,
							{ model: "claude-sonnet-4-5", durationMs: 1840, ttftMs: 380 },
						),
					),
					requestId: "req-1",
				},
				fx.entry(3, fx.toolResultMessage("tc-read-1", "read", 'export const TRAJECTORY_COLUMN = "w-full px-6 max-sm:px-4";\nexport const TRANSCRIPT_COLUMN = "mx-auto w-full max-w-[1100px] px-8 max-sm:px-4";', { at: 3450 })),
				fx.entry(4, fx.toolResultMessage("tc-grep-1", "grep", "web/tests/session-view.test.tsx:129: [data-kpi-strip]\nweb/tests/page-chrome.test.tsx:145: [data-kpi-strip]", { at: 3600 })),
				{
					...fx.entry(
						5,
						fx.assistantMessage(
							[
								{ type: "thinking", thinking: "Running trajectory unit tests before modifying the header." },
								fx.toolCall("tc-bash-1", "bash", { command: "npm test -- tests/trajectory.test.tsx" }),
							],
							5500,
							{ model: "claude-sonnet-4-5", durationMs: 1420, ttftMs: 310 },
						),
					),
					requestId: "req-2",
				},
				fx.entry(6, fx.toolResultMessage("tc-bash-1", "bash", "FAIL tests/trajectory.test.tsx > expects inline kind legend\nAssertionError: expected null to be truthy\nCommand exited with code 1", { isError: true, at: 8900 })),
				fx.entry(
					7,
					fx.assistantMessage(
						[
							{ type: "thinking", thinking: "Updating `Trajectory.tsx` split-pane layout and delegating WCAG contrast verification." },
							fx.toolCall("tc-edit-1", "edit", {
								path: "web/src/trace/Trajectory.tsx",
								oldText: '<div className="grid grid-cols-[60fr_40fr] border-t border-ink">\n  <Ledger records={filtered} />\n  <Inspector record={selected} />\n</div>',
								newText: '<div className="flex min-h-0 flex-1 border-t border-line" data-split-pane="">\n  <Ledger widthPct={splitPct} records={filtered} />\n  <Splitter value={splitPct} onChange={setSplitPct} />\n  <Inspector record={filterEmpty ? undefined : selected} />\n</div>',
							}),
							fx.toolCall("tc-agent-1", "Agent", { agent: "recon", prompt: "Verify WCAG AA contrast ratios across all light and dark tokens in styles.css" }),
						],
						12_000,
						{ model: "claude-sonnet-4-5", durationMs: 2600, ttftMs: 420 },
					),
				),
				fx.entry(8, fx.toolResultMessage("tc-edit-1", "edit", "Updated web/src/trace/Trajectory.tsx (+5 -4)", { at: 12_200 })),
				fx.entry(9, fx.toolResultMessage("tc-agent-1", "Agent", "Verified all 18 foreground/surface pairs >= 4.75:1 in both light and dark modes.", { at: 26_000, details: { childSessionId: "s-child-1" } })),
				fx.entry(10, fx.assistantMessage([fx.toolCall("tc-bash-2", "bash", { command: "npm test && npm run build" })], 28_000, { model: "claude-sonnet-4-5", durationMs: 1100, ttftMs: 290 })),
				fx.entry(11, fx.toolResultMessage("tc-bash-2", "bash", "Test Files  76 passed (76)\nTests       1129 passed (1129)\n✓ built in 1.01s", { at: 34_500 })),
				fx.entry(
					12,
					fx.assistantMessage(
						[
							{
								type: "text",
								text: "Completed the `SessionView` layout decompression and split-pane upgrade:\n\n- **Reclaimed ~150px** in the first viewport by folding breadcrumbs into metadata chips, moving secondary management actions into `⋯`, and replacing the 8-box wireframe cage with a 44px telemetry ribbon.\n- Added a keyboard-accessible **draggable splitter** (`38%–72%`) between `Ledger` and `Inspector`.\n- All **76 test suites (1,129 tests)** and `vite build` pass cleanly.",
							},
						],
						37_000,
						{ model: "claude-sonnet-4-5", durationMs: 1950, ttftMs: 350 },
					),
				),
				fx.entry(13, fx.userMessage("Can you also check how JSON payloads look in the Raw tab?", 52_000)),
				fx.entry(
					14,
					fx.assistantMessage(
						[{ type: "text", text: "Yes — `JsonTree` now uses straight ASCII quotes, `.hljs-*` syntax tokens, and `1.4px` SVG chevrons so nested tool arguments read cleanly." }],
						55_000,
						{ model: "claude-sonnet-4-5", durationMs: 1200, ttftMs: 260 },
					),
				),
			];

			const childSession = {
				detail: fx.summary("s-child-1", {
					parentSessionId: "s-main",
					parentToolCallId: "tc-agent-1",
					title: "Verify WCAG AA contrast ratios across styles.css",
					device: "mac-studio",
					deviceName: "mac-studio",
					project: "pi-extensions",
					cwd: "/Users/minhuw/Code/pi-extensions/services/pika",
					startedAt: ago(18),
					lastAt: ago(17),
					durationMs: 14_000,
					entryCount: 4,
					models: ["claude-haiku-4-5"],
					tokens: { input: 6400, output: 820, cacheRead: 42_000, cacheWrite: 1200 },
					cost: 0.018,
				}),
				entries: [
					fx.entry(0, fx.header("s-child-1", "/Users/minhuw/Code/pi-extensions/services/pika")),
					fx.entry(1, fx.userMessage("Verify WCAG AA contrast ratios across all light and dark tokens in styles.css", 12_500)),
					fx.entry(2, fx.assistantMessage([{ type: "text", text: "All light and dark foreground/background pairs exceed 4.75:1." }], 25_000, { model: "claude-haiku-4-5" })),
				],
				turns: [fx.turn(0, 1, 2, { userText: "Verify WCAG AA contrast ratios", durationMs: 12_500, modelCalls: 1, toolCalls: 0, cost: 0.018 })],
			};

			const mainSession = {
				detail: fx.summary("s-main", {
					title: "Redesign pika SessionView & promote Base UI primitives",
					device: "mac-studio",
					deviceName: "mac-studio",
					project: "pi-extensions",
					cwd: "/Users/minhuw/Code/pi-extensions/services/pika",
					startedAt: ago(22),
					lastAt: ago(2),
					durationMs: 55_000,
					entryCount: sMainEntries.length,
					models: ["claude-sonnet-4-5", "claude-haiku-4-5"],
					tokens: { input: 48_200, output: 9_450, cacheRead: 412_000, cacheWrite: 18_400 },
					cost: 0.42,
					childCount: 1,
					children: [childSession.detail],
					performance: { ttftMs: 342, tokensPerSecond: 86.4, ttftCalls: 5, rateCalls: 5 },
				}),
				entries: sMainEntries,
				turns: [
					fx.turn(0, 1, 12, { userText: "Audit `services/pika/web` and refactor the session header and split-pane layout", at: ago(22), durationMs: 36_000, modelCalls: 5, toolCalls: 6, toolErrors: 1, cost: 0.36 }),
					fx.turn(1, 13, 14, { userText: "Can you also check how JSON payloads look in the Raw tab?", at: ago(12), durationMs: 3_000, modelCalls: 1, toolCalls: 0, toolErrors: 0, cost: 0.06 }),
				],
			};

			const extraSessions = [
				{
					detail: fx.summary("s-rust-fts", {
						title: "Add CJK trigram + FTS5 archival memory search in SQLite",
						device: "homelab",
						deviceName: "homelab",
						project: "pika",
						cwd: "/srv/code/pika",
						startedAt: ago(190),
						lastAt: ago(145),
						durationMs: 2_700_000,
						entryCount: 84,
						models: ["gpt-5", "gpt-5-mini"],
						tokens: { input: 128_000, output: 24_600, cacheRead: 1_420_000, cacheWrite: 45_000 },
						cost: 1.84,
					}),
					entries: [fx.entry(0, fx.header("s-rust-fts")), fx.entry(1, fx.userMessage("Implement FTS5 search for archival memory notes")), fx.entry(2, fx.assistantMessage([{ type: "text", text: "Added migration v26 with `memory_notes_fts`." }]))],
					turns: [fx.turn(0, 1, 2, { userText: "Implement FTS5 search for archival memory notes", durationMs: 42_000, cost: 1.84 })],
				},
				{
					detail: fx.summary("s-deck-pty", {
						title: "Fix Unicode grapheme cluster width sync in pika-node xterm headless",
						device: "macbook-air",
						deviceName: "macbook-air",
						project: "pika-node",
						cwd: "/Users/minhuw/Code/pi-extensions/services/pika-node",
						startedAt: ago(720),
						lastAt: ago(680),
						durationMs: 1_920_000,
						entryCount: 52,
						models: ["gemini-2.5-pro"],
						tokens: { input: 64_000, output: 11_200, cacheRead: 690_000, cacheWrite: 16_000 },
						cost: 0.76,
					}),
					entries: [fx.entry(0, fx.header("s-deck-pty")), fx.entry(1, fx.userMessage("Align Nerd Font and CJK grapheme widths between daemon and Deck")), fx.entry(2, fx.assistantMessage([{ type: "text", text: "Synced `@xterm/addon-unicode-graphemes` table." }]))],
					turns: [fx.turn(0, 1, 2, { userText: "Align Nerd Font and CJK grapheme widths", durationMs: 31_000, cost: 0.76 })],
				},
				{
					detail: fx.summary("s-herder-worktree", {
						title: "Parallelize Herder verification steps across isolated git worktrees",
						device: "mac-studio",
						deviceName: "mac-studio",
						project: "pi-extensions",
						cwd: "/Users/minhuw/Code/pi-extensions",
						startedAt: ago(2400),
						lastAt: ago(2310),
						durationMs: 5_400_000,
						entryCount: 210,
						models: ["claude-opus-4-1", "claude-sonnet-4-5"],
						tokens: { input: 310_000, output: 48_900, cacheRead: 4_850_000, cacheWrite: 92_000 },
						cost: 9.65,
					}),
					entries: [fx.entry(0, fx.header("s-herder-worktree")), fx.entry(1, fx.userMessage("Run verification gates in isolated worktrees")), fx.entry(2, fx.assistantMessage([{ type: "text", text: "Landed clean worktree step runner." }]))],
					turns: [fx.turn(0, 1, 2, { userText: "Run verification gates in isolated worktrees", durationMs: 95_000, cost: 9.65 })],
				},
			];

			let publishing = {
				projects: [
					{ project: "pi-extensions", sessionCount: 18, hiddenCount: 1, published: true },
					{ project: "pika", sessionCount: 12, hiddenCount: 0, published: true },
					{ project: "pika-node", sessionCount: 7, hiddenCount: 0, published: false },
				],
			};

			const fake = createFakeServer({
				features: ["relay", "agent", "nodes"],
				revision: "dev-mock",
				sessions: [mainSession, childSession, ...extraSessions],
				requests: [
					{
						id: "req-1",
						sessionId: "s-main",
						seq: 2,
						provider: "anthropic",
						model: "claude-sonnet-4-5",
						capturedAt: ago(21),
						timing: { startedAt: now - 1_260_000, firstTokenAt: now - 1_259_620, endedAt: now - 1_258_160 },
						payload: {
							model: "claude-sonnet-4-5",
							max_tokens: 16384,
							system: "You are Pi, an autonomous coding agent.",
							messages: [{ role: "user", content: "Audit services/pika/web and refactor the session header..." }],
						},
					},
				],
				runs: [
					{
						run: {
							runId: "run-ui-01",
							device: "mac-studio",
							deviceName: "mac-studio",
							repo: "pi-extensions",
							title: "Unify pika cool-slate design tokens and Base UI primitives",
							status: "running",
							startedAt: ago(35),
							lastAt: ago(2),
							stepCount: 3,
						},
						goal: "Align Dashboard and SessionView with Deck's Linear/Zed cool-slate system while preserving all 1,129 Vitest specs.",
						plan: "1. Token & Base UI foundation\n2. Shell, navigation & list surfaces\n3. SessionView first-viewport decompression & splitter",
						events: [
							{ seq: 1, at: ago(35), type: "run_started", summary: "Started Herder run on main" },
							{ seq: 2, at: ago(18), type: "step_completed", summary: "Foundation tokens & Base UI primitives verified" },
							{ seq: 3, at: ago(2), type: "step_started", summary: "Running full Vitest + Vite production build" },
						],
						steps: [
							{ stepId: "step-1", title: "Token & Base UI foundation", status: "completed", sessionId: "s-main", startedAt: ago(34), endedAt: ago(18) },
							{ stepId: "step-2", title: "Verify WCAG contrast pairs", status: "completed", sessionId: "s-child-1", startedAt: ago(18), endedAt: ago(17) },
						],
					},
				],
				online: [
					fx.onlineSession("s-main", {
						device: "mac-studio",
						deviceName: "mac-studio",
						name: "ui-redesign",
						title: "Redesign pika SessionView & promote Base UI primitives",
						project: "pi-extensions",
						model: "claude-sonnet-4-5",
						state: "busy",
						onlineMs: 1_320_000,
						stateMs: 45_000,
					}),
					fx.onlineSession("s-rust-fts", {
						device: "homelab",
						deviceName: "homelab",
						name: "fts-indexer",
						title: "Add CJK trigram + FTS5 archival memory search in SQLite",
						project: "pika",
						model: "gpt-5",
						state: "idle",
						onlineMs: 5_400_000,
						stateMs: 600_000,
					}),
					fx.onlineSession("019a0f3c-7d21-7c44-9b1e-5f0a2c6d8e11", {
						device: "macbook-air",
						deviceName: "macbook-air",
						name: undefined,
						title: LONG_CHINESE_TITLE,
						project: "pika",
						model: "claude-opus-4-1",
						state: "busy",
						onlineMs: 2_700_000,
						stateMs: 20_000,
					}),
					fx.onlineSession("019a0f3c-91b7-7e02-8a35-b4c1d7e0f922", {
						device: "homelab",
						deviceName: "homelab",
						name: undefined,
						title: LONG_ENGLISH_TITLE,
						project: "pi-extensions",
						model: "gpt-5",
						state: "idle",
						onlineMs: 900_000,
						stateMs: 240_000,
					}),
				],
				// `s-deck-pty` was never in a room, so it has no handle.
				handles: {
					"s-main": "Milo",
					"s-rust-fts": "Nora",
					"019a0f3c-7d21-7c44-9b1e-5f0a2c6d8e11": "Hugo",
					"019a0f3c-91b7-7e02-8a35-b4c1d7e0f922": "Noah",
				},
				relayEvents: [
					fx.relayEvent("ev-4", 30_000, {
						from: { kind: "session", sessionId: "019a0f3c-7d21-7c44-9b1e-5f0a2c6d8e11", device: "macbook-air", deviceName: "macbook-air", title: LONG_CHINESE_TITLE, project: "pika" },
						to: { sessionId: "019a0f3c-91b7-7e02-8a35-b4c1d7e0f922", device: "homelab", deviceName: "homelab", title: LONG_ENGLISH_TITLE, project: "pi-extensions" },
						text: "名字的分配已经写进 SQLite 了，重启之后不会变。你那边的断线重连测试跑完了吗？",
					}),
					fx.relayEvent("ev-3", 40_000, {
						from: { kind: "web" },
						to: { sessionId: "019a0f3c-7d21-7c44-9b1e-5f0a2c6d8e11", device: "macbook-air", deviceName: "macbook-air", title: LONG_CHINESE_TITLE, project: "pika" },
						hops: 0,
						text: "先把迁移脚本给我看一下，再合并。",
					}),
					fx.relayEvent("ev-1", 120_000, { text: "Finished migrating FilterChip and Switch onto @base-ui/react — ready for full suite check." }),
					fx.relayEvent("ev-2", 45_000, { text: "All 76 test files green; building web/dist now." }),
				],
				relayRooms: [
					{
						room: {
							name: "ui-polish",
							createdAt: ago(90),
							updatedAt: ago(3),
							messageCount: 4,
							representative: "s-main",
							members: [
								{ sessionId: "s-main", device: "mac-studio", deviceName: "mac-studio", name: "ui-redesign", project: "pi-extensions", state: "busy", online: true, joinedAt: ago(90) },
								{ sessionId: "s-rust-fts", device: "homelab", deviceName: "homelab", name: "fts-indexer", project: "pika", state: "idle", online: true, joinedAt: ago(88) },
								{ sessionId: "019a0f3c-7d21-7c44-9b1e-5f0a2c6d8e11", device: "macbook-air", deviceName: "macbook-air", title: LONG_CHINESE_TITLE, project: "pika", state: "busy", online: true, joinedAt: ago(40) },
								{ sessionId: "019a0f3c-91b7-7e02-8a35-b4c1d7e0f922", device: "homelab", deviceName: "homelab", title: LONG_ENGLISH_TITLE, project: "pi-extensions", state: "idle", online: true, joinedAt: ago(14) },
							],
						},
						messages: [
							{ id: "rm-1", room: "ui-polish", at: ago(25), from: { kind: "session", sessionId: "s-main", device: "mac-studio", deviceName: "mac-studio", name: "ui-redesign", project: "pi-extensions" }, text: "Switched root palette to #fcfcfd / #f1f3f5 cool-slate and #5a46c8 accent." },
							{ id: "rm-2", room: "ui-polish", at: ago(8), from: { kind: "session", sessionId: "s-rust-fts", device: "homelab", deviceName: "homelab", name: "fts-indexer", project: "pika" }, text: "Looks super clean beside Deck! Search highlights in soft amber read much better too." },
							{
								id: "rm-3",
								room: "ui-polish",
								at: ago(6),
								from: { kind: "session", sessionId: "019a0f3c-7d21-7c44-9b1e-5f0a2c6d8e11", device: "macbook-air", deviceName: "macbook-air", title: LONG_CHINESE_TITLE, project: "pika" },
								text: "请@Milo 看一下 **@Noah** 的重连测试，`relay.rs` 里的名字现在是永久的。",
								mentions: ["s-main", "019a0f3c-91b7-7e02-8a35-b4c1d7e0f922"],
								notified: [
									{ sessionId: "s-main", device: "mac-studio", deviceName: "mac-studio", name: "ui-redesign", project: "pi-extensions" },
									{ sessionId: "019a0f3c-91b7-7e02-8a35-b4c1d7e0f922", device: "homelab", deviceName: "homelab", title: LONG_ENGLISH_TITLE, project: "pi-extensions" },
								],
							},
							{
								id: "rm-4",
								room: "ui-polish",
								at: ago(3),
								from: { kind: "session", sessionId: "019a0f3c-91b7-7e02-8a35-b4c1d7e0f922", device: "homelab", deviceName: "homelab", title: LONG_ENGLISH_TITLE, project: "pi-extensions" },
								replyTo: "rm-3",
								text: "@Hugo, the reconnect test passes: 40 of 40 runs. Rebasing now, then it is ready for review.",
								mentions: ["019a0f3c-7d21-7c44-9b1e-5f0a2c6d8e11"],
								notified: [{ sessionId: "019a0f3c-7d21-7c44-9b1e-5f0a2c6d8e11", device: "macbook-air", deviceName: "macbook-air", title: LONG_CHINESE_TITLE, project: "pika" }],
							},
						],
					},
				],
				swarmBoards: [
					{
						sessionId: "019a0f3c-7d21-7c44-9b1e-5f0a2c6d8e11",
						device: "macbook-air",
						deviceName: "macbook-air",
						title: LONG_CHINESE_TITLE,
						project: "pika",
						updatedAt: ago(4),
						receivedAt: ago(4),
						cards: [
							{ id: "c1", title: "Persist handles in SQLite", status: "done", agent: "worker", createdBy: "coordinator", updatedBy: "coordinator", createdAt: ago(38), updatedAt: ago(20) },
							{ id: "c2", title: "核对断线重连以后名字不会改变", status: "doing", agent: "worker", note: "第 3 轮测试正在运行", createdBy: "coordinator", updatedBy: "worker", createdAt: ago(20), updatedAt: ago(4) },
							{ id: "c3", title: "Document the mention rules", status: "todo", createdBy: "coordinator", updatedBy: "coordinator", createdAt: ago(20), updatedAt: ago(20) },
						],
					},
				],
				devices: [
					fx.device("mac-studio", { name: "Mac Studio", lastSeenAt: ago(1), lastHost: "studio.tailnet", readAccess: true }),
					fx.device("macbook-air", { name: "MacBook Air", createdVia: "pairing", lastSeenAt: ago(38), lastHost: "air.tailnet", readAccess: true }),
					fx.device("homelab", { name: "Homelab Mini", lastSeenAt: ago(5), lastHost: "mini.lan", readAccess: false }),
				],
				pairings: [fx.pairing("K7PM-2QXD", "ipad-pro", 45_000)],
				// Overall records from the three scored matches below, counting the blind verdict once.
				arenaRankings: [
					{ provider: "anthropic", modelId: "claude-haiku-4-5", elo: 1516, wins: 1, draws: 0, losses: 0 },
					{ provider: "anthropic", modelId: "claude-sonnet-4-5", elo: 1516, wins: 1, draws: 1, losses: 0 },
					{ provider: "google", modelId: "gemini-2.5-pro", elo: 1500, wins: 0, draws: 1, losses: 0 },
					{ provider: "openai", modelId: "gpt-5", elo: 1484, wins: 0, draws: 0, losses: 1 },
					{ provider: "openai", modelId: "gpt-5-mini", elo: 1484, wins: 0, draws: 0, losses: 1 },
				],
				// Foreman Arena matches, newest first: every stage, and a pick the coordinator did not follow.
				arenaMatches: [
					fx.arenaMatch("019a1f00-7c10-7a21-9d31-0a11b2c3d401", {
						sessionId: "s-main",
						project: "pi-extensions",
						startedAt: ago(14),
						description: "Make the session ledger own the first viewport",
						category: "refactor",
						phase: "adoption",
						judge: { provider: "anthropic", modelId: "claude-opus-4-1", thinking: "high" },
						workers: {
							A: { provider: "anthropic", modelId: "claude-sonnet-4-5", thinking: "medium", durationMs: 412_000, tokens: 184_300, sessionId: "s-child-1", commit: "4f1c2b9e0d7a4c3e9b8f2a6d5e1c0b7a9d3e6f21" },
							B: { provider: "openai", modelId: "gpt-5", thinking: "medium", durationMs: 365_000, tokens: 152_900, sessionId: "s-rust-fts", commit: "9a8b7c6d5e4f302112233445566778899aabbcc" },
						},
						verdict: "A",
						reason: "A kept the ledger's keyboard navigation and passed the split-pane tests; B dropped the row focus ring.",
						adopted: "B",
						repaired: true,
					}),
					fx.arenaMatch("019a1f00-7c10-7a21-9d31-0a11b2c3d402", {
						sessionId: "s-rust-fts",
						project: "pika",
						startedAt: ago(96),
						description: "Add CJK trigram search to archival memory",
						category: "feature",
						phase: "adoption",
						judge: { provider: "anthropic", modelId: "claude-opus-4-1", thinking: "high" },
						workers: {
							A: { provider: "google", modelId: "gemini-2.5-pro", thinking: "medium", durationMs: 528_000, tokens: 221_400, sessionId: "s-deck-pty", commit: "1c2d3e4f5061728394a5b6c7d8e9f00112233445" },
							B: { provider: "anthropic", modelId: "claude-sonnet-4-5", thinking: "medium", durationMs: 471_000, tokens: 198_700, sessionId: "s-herder-worktree" },
						},
						verdict: "tie",
						reason: "Both passed the same acceptance and edge-case checks; neither was faster by more than the noise of one run.",
						adopted: "both",
						repaired: false,
					}),
					fx.arenaMatch("019a1f00-7c10-7a21-9d31-0a11b2c3d403", {
						sessionId: "s-main",
						project: "pi-extensions",
						startedAt: ago(190),
						description: "Fix the relay reconnect test that times out when the laptop sleeps mid-delivery",
						category: "bugfix",
						phase: "verdict",
						judge: { provider: "anthropic", modelId: "claude-sonnet-4-5", thinking: "high" },
						workers: {
							A: { provider: "openai", modelId: "gpt-5-mini", thinking: "medium", durationMs: 244_000, tokens: 96_200, sessionId: "s-child-1" },
							B: { provider: "anthropic", modelId: "claude-haiku-4-5", thinking: "medium", durationMs: 198_000, tokens: 71_800, sessionId: "s-deck-pty", commit: "aabbccddeeff00112233445566778899aabbccdd" },
						},
						verdict: "B",
						reason: "B reproduced the wake-up race and fixed the heartbeat window; A only made the test retry.",
					}),
					fx.arenaMatch("019a1f00-7c10-7a21-9d31-0a11b2c3d404", {
						sessionId: "s-herder-worktree",
						project: "pi-extensions",
						startedAt: ago(260),
						description: "Run Herder verification gates in isolated worktrees",
						category: "refactor",
						phase: "ready",
					}),
					fx.arenaMatch("019a1f00-7c10-7a21-9d31-0a11b2c3d405", {
						sessionId: "s-main",
						project: null,
						startedAt: ago(310),
						description: "Document the Arena adoption rules in the delegation README",
						category: "docs",
						phase: "dispatch",
					}),
					fx.arenaMatch("019a1f00-7c10-7a21-9d31-0a11b2c3d406", {
						sessionId: "s-deck-pty",
						project: "pika-node",
						startedAt: ago(700),
						description: "Align Nerd Font and CJK grapheme widths between daemon and Deck",
						category: "bugfix",
						phase: "failed",
						failure: "quota",
					}),
					fx.arenaMatch("019a1f00-7c10-7a21-9d31-0a11b2c3d407", {
						sessionId: "s-rust-fts",
						project: "pika",
						startedAt: ago(1500),
						description: "Backfill model names for sessions recorded before 0.7",
						category: "migration",
						phase: "adoption",
						judge: { provider: "anthropic", modelId: "claude-opus-4-1", thinking: "high" },
						workers: {
							A: { provider: "anthropic", modelId: "claude-sonnet-4-5", thinking: "medium", durationMs: 610_000, tokens: 310_500, sessionId: "s-child-1" },
							B: { provider: "openai", modelId: "gpt-5", thinking: "medium", durationMs: 590_000, tokens: 287_100, sessionId: "s-herder-worktree" },
						},
						verdict: "inconclusive",
						reason: "Neither candidate kept the old ids readable in exports, and the fixture did not cover a session without a model.",
						adopted: "neither",
						repaired: false,
					}),
				],
				hits: [
					{
						sessionId: "s-main",
						sessionTitle: "Redesign pika SessionView & promote Base UI primitives",
						seq: 12,
						kind: "assistant",
						timestamp: ago(4),
						snippet: "Added a keyboard-accessible draggable splitter between Ledger and Inspector so the record owns 60%+ of the viewport.",
					},
					{
						sessionId: "s-rust-fts",
						sessionTitle: "Add CJK trigram + FTS5 archival memory search in SQLite",
						seq: 2,
						kind: "assistant",
						timestamp: ago(150),
						snippet: "Added SQLite FTS5 virtual table memory_notes_fts with CJK tokenizer and substring fallback.",
					},
				],
				memory: {
					scopes: [
						{ key: "user", kind: "user", label: "Personal (User-wide)", noteCount: 1, archivalCount: 0, pinnedBytes: 620, pinnedLines: 14, maxBytes: 8192, maxLines: 200, updatedAt: ago(30) },
						{ key: "repo:pi-extensions", kind: "project", label: "pi-extensions", noteCount: 1, archivalCount: 0, pinnedBytes: 840, pinnedLines: 19, maxBytes: 8192, maxLines: 200, updatedAt: ago(10) },
					],
					notes: [
						{
							id: "mem-1",
							scope: { key: "user", kind: "user", label: "Personal (User-wide)" },
							tier: "pinned",
							category: "preference",
							title: "UI Aesthetic Direction",
							hook: "Prefer crisp Linear/Zed cool-slate surfaces, system-ui typography, and Base UI primitives",
							body: "Avoid pure #000/#fff wireframe cages and decorative AI-slop cards; keep high homelab information density.",
							provenance: "owner",
							sources: ["s-main"],
							revision: 1,
							createdAt: ago(60),
							updatedAt: ago(30),
							deletedAt: null,
							sessionId: "s-main",
						},
						{
							id: "mem-2",
							scope: { key: "repo:pi-extensions", kind: "project", label: "pi-extensions" },
							tier: "pinned",
							category: "architecture",
							title: "Cross-extension isolation",
							hook: "Extensions never import each other directly; share runtime hooks via Symbol.for(...)",
							body: "Keep extensions/pika/index.ts last in package.json pi.extensions so payload capture runs last.",
							provenance: "dream",
							sources: ["s-herder-worktree"],
							revision: 2,
							createdAt: ago(300),
							updatedAt: ago(10),
							deletedAt: null,
							sessionId: "s-herder-worktree",
						},
					],
					revisions: {},
					batches: [],
				},
			});

			function buildStats(daysParam: string) {
				const n = daysParam === "all" ? 30 : Math.min(Number(daysParam) || 30, 30);
				const daily = [];
				let totalIn = 0;
				let totalOut = 0;
				let totalCr = 0;
				let totalCw = 0;
				let totalCost = 0;
				let totalReq = 0;
				let totalSess = 0;
				let activeDays = 0;
				for (let i = n - 1; i >= 0; i--) {
					const d = new Date(now - i * 86_400_000).toISOString().slice(0, 10);
					const wave = (Math.sin(i * 0.65) + 1.2) * (i % 6 === 0 ? 0.25 : 1);
					const req = Math.round(18 * wave);
					const sess = req > 4 ? Math.max(1, Math.round(req / 7)) : 0;
					const input = req * 4200;
					const output = req * 980;
					const cacheRead = req * 38_000;
					const cacheWrite = req * 2400;
					const cost = Number((req * 0.085).toFixed(3));
					if (req > 0) activeDays++;
					totalReq += req;
					totalSess += sess;
					totalIn += input;
					totalOut += output;
					totalCr += cacheRead;
					totalCw += cacheWrite;
					totalCost += cost;
					daily.push({ date: d, sessions: sess, requests: req, tokens: { input, output, cacheRead, cacheWrite }, cost });
				}
				const mkMetrics = (completed: number, failed: number, ttftMs: number, tps: number) => ({
					completed,
					failed,
					aborted: 0,
					unknown: 0,
					ttftMs,
					tokensPerSecond: tps,
					ttftCalls: completed,
					rateCalls: completed,
				});
				return {
					from: daily[0]?.date ?? "2026-11-01",
					to: daily.at(-1)?.date ?? "2026-11-28",
					excludeUnpublished: false,
					daily,
					totals: {
						sessions: totalSess,
						requests: totalReq,
						tokens: { input: totalIn, output: totalOut, cacheRead: totalCr, cacheWrite: totalCw },
						cost: Number(totalCost.toFixed(2)),
						activeDays,
					},
					projects: [
						{ kind: "project", name: "pi-extensions", sessions: 24, requests: 310, tokens: { input: 920_000, output: 210_000, cacheRead: 9_800_000, cacheWrite: 420_000 }, cost: 24.8, metrics: mkMetrics(304, 6, 360, 88.2) },
						{ kind: "project", name: "pika", sessions: 15, requests: 185, tokens: { input: 540_000, output: 128_000, cacheRead: 5_600_000, cacheWrite: 260_000 }, cost: 14.2, metrics: mkMetrics(182, 3, 410, 79.5) },
						{ kind: "project", name: "pika-node", sessions: 8, requests: 92, tokens: { input: 240_000, output: 54_000, cacheRead: 2_100_000, cacheWrite: 110_000 }, cost: 5.9, metrics: mkMetrics(91, 1, 295, 96.1) },
					],
					models: [
						{ kind: "model", name: "claude-sonnet-4-5", sessions: 28, requests: 340, tokens: { input: 980_000, output: 225_000, cacheRead: 10_400_000, cacheWrite: 490_000 }, cost: 26.4, metrics: mkMetrics(334, 6, 345, 89.4) },
						{ kind: "model", name: "gpt-5", sessions: 12, requests: 145, tokens: { input: 460_000, output: 105_000, cacheRead: 4_700_000, cacheWrite: 190_000 }, cost: 12.6, metrics: mkMetrics(142, 3, 430, 76.8) },
						{ kind: "model", name: "gemini-2.5-pro", sessions: 7, requests: 102, tokens: { input: 260_000, output: 62_000, cacheRead: 2_400_000, cacheWrite: 110_000 }, cost: 5.9, metrics: mkMetrics(101, 1, 290, 102.3) },
					],
				};
			}

			server.middlewares.use(async (req, res, next) => {
				const rawUrl = req.url ?? "/";
				if (!rawUrl.startsWith("/api/")) return next();

				const bodyText = req.method !== "GET" && req.method !== "HEAD" ? await readBody(req) : "";
				const u = new URL(rawUrl, "http://127.0.0.1");

				if (u.pathname.endsWith("/statistics")) {
					res.setHeader("Content-Type", "application/json");
					res.end(JSON.stringify(buildStats(u.searchParams.get("days") ?? "30")));
					return;
				}
				if (u.pathname.endsWith("/usage")) {
					const by = u.searchParams.get("by") === "project" ? "project" : "model";
					const stats = buildStats(u.searchParams.get("days") ?? "30");
					const names = by === "model" ? ["claude-sonnet-4-5", "gpt-5", "gemini-2.5-pro"] : ["pi-extensions", "pika", "pika-node"];
					const shares = [0.58, 0.28, 0.14];
					const periods = stats.daily.map((d) => {
						const tot = d.tokens.input + d.tokens.output + d.tokens.cacheRead + d.tokens.cacheWrite;
						return {
							start: d.date,
							end: d.date,
							requests: d.requests,
							tokens: tot,
							...d.tokens,
							cost: d.cost,
							groups:
								tot > 0
									? names.map((name, idx) => ({
											name,
											requests: Math.max(1, Math.round(d.requests * shares[idx])),
											tokens: Math.round(tot * shares[idx]),
											input: Math.round(d.tokens.input * shares[idx]),
											output: Math.round(d.tokens.output * shares[idx]),
											cacheRead: Math.round(d.tokens.cacheRead * shares[idx]),
											cacheWrite: Math.round(d.tokens.cacheWrite * shares[idx]),
											cost: Number((d.cost * shares[idx]).toFixed(3)),
										}))
									: [],
						};
					});
					res.setHeader("Content-Type", "application/json");
					res.end(
						JSON.stringify({
							from: stats.from,
							to: stats.to,
							interval: "day",
							by,
							excludeUnpublished: false,
							total: { requests: stats.totals.requests, tokens: 18_000_000, ...stats.totals.tokens, cost: stats.totals.cost },
							groups: names.map((name, idx) => ({
								name,
								requests: Math.round(stats.totals.requests * shares[idx]),
								tokens: Math.round(18_000_000 * shares[idx]),
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								cost: Number((stats.totals.cost * shares[idx]).toFixed(2)),
							})),
							periods,
						}),
					);
					return;
				}
				if (u.pathname === "/api/v1/extension-usage") {
					res.setHeader("Content-Type", "application/json");
					res.end(
						JSON.stringify({
							days: Number(u.searchParams.get("days") ?? 90),
							since: now - 90 * 86_400_000,
							tools: [
								{ name: "read", calls: 482, sessions: 38, errors: 2, lastAt: now - 120_000 },
								{ name: "bash", calls: 319, sessions: 35, errors: 14, lastAt: now - 180_000 },
								{ name: "edit", calls: 204, sessions: 29, errors: 3, lastAt: now - 240_000 },
								{ name: "Agent", calls: 64, sessions: 19, errors: 0, lastAt: now - 600_000 },
							],
							commands: [
								{ command: "herder", kind: "extension", extension: "herder", uses: 27, sessions: 18, lastAt: now - 1_800_000 },
								{ command: "swarm", kind: "extension", extension: "delegation", uses: 19, sessions: 14, lastAt: now - 3_600_000 },
								{ command: "review", kind: "template", extension: "quality", uses: 15, sessions: 12, lastAt: now - 7_200_000 },
							],
						}),
					);
					return;
				}
				if (u.pathname === "/api/v1/visitor-origins") {
					res.setHeader("Content-Type", "application/json");
					res.end(
						JSON.stringify({
							mode: "cloudflare",
							days: 30,
							views: 342,
							dailyVisitors: 118,
							daily: Array.from({ length: 14 }, (_, i) => ({
								date: new Date(now - (13 - i) * 86_400_000).toISOString().slice(0, 10),
								views: 12 + ((i * 5) % 23),
								dailyVisitors: 5 + ((i * 3) % 11),
							})),
							countries: [
								{ country: "US", views: 142, dailyVisitors: 51 },
								{ country: "CN", views: 89, dailyVisitors: 32 },
								{ country: "DE", views: 54, dailyVisitors: 19 },
								{ country: "JP", views: 38, dailyVisitors: 16 },
							],
							projects: [
								{ project: "pi-extensions", views: 228, dailyVisitors: 79 },
								{ project: "pika", views: 114, dailyVisitors: 39 },
							],
						}),
					);
					return;
				}
				if (u.pathname === "/api/v1/settings/publishing") {
					if (req.method === "PATCH") {
						const patch = JSON.parse(bodyText || "{}") as { project?: string; published?: boolean };
						publishing = {
							projects: publishing.projects.map((p) => (p.project === patch.project ? { ...p, published: Boolean(patch.published) } : p)),
						};
					}
					res.setHeader("Content-Type", "application/json");
					res.end(JSON.stringify(publishing));
					return;
				}
				if (u.pathname === "/api/v1/visitor-view") {
					res.statusCode = 204;
					res.end();
					return;
				}

				const rewritten = rawUrl.startsWith("/api/public/v1/") ? rawUrl.replace("/api/public/v1/", "/api/v1/") : rawUrl;
				const headers: Record<string, string> = {};
				for (const [k, v] of Object.entries(req.headers)) {
					if (typeof v === "string") headers[k] = v;
				}
				const response = await fake.fetch(rewritten, {
					method: req.method,
					headers,
					body: bodyText || undefined,
				});
				res.statusCode = response.status;
				response.headers.forEach((val: string, key: string) => res.setHeader(key, val));
				res.end(Buffer.from(await response.arrayBuffer()));
			});
		},
	};
}
