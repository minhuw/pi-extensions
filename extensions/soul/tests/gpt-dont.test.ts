// The GPT-only section in a real Pi session on the faux provider, asserting on the system prompt the provider receives.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getCurrentSystemPrompt, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import {
	createAgentSessionFromServices,
	createAgentSessionServices,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import gptDontExtension, { getsDontList } from "../gpt-dont.ts";

let root: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "pi-gpt-dont-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", root);
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});

it.each([
	["gpt-6.3-astra", true],
	["codex/gpt-6-luna", true],
	["openai/GPT-5.5", true],
	["claude-opus-5-6", true],
	["magpie/claude-opus-5-6", true],
	["chatgpt/claude-sonnet-5-6", false],
	["gemini-3-pro", false],
	["deepseek/deepseek-v4", false],
])("getsDontList(%s) is %s", (id, expected) => {
	expect(getsDontList(id)).toBe(expected);
});

it("follows the model on the next prompt", async () => {
	const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
	const faux = fauxProvider({ api: "gpt-dont-api", provider: "magpie", models: [{ id: "gpt-6.3-astra" }, { id: "claude-sonnet-5-6" }] });
	let system = "";
	const respond: FauxResponseFactory = ({ messages }) => {
		system = getCurrentSystemPrompt(messages);
		return fauxAssistantMessage("ok");
	};
	faux.setResponses(Array.from({ length: 3 }, () => respond));
	const services = await createAgentSessionServices({
		cwd: root,
		agentDir: root,
		settingsManager: SettingsManager.inMemory({ retry: { enabled: false } }),
		modelRuntime,
		resourceLoaderOptions: {
			noSkills: true,
			noContextFiles: true,
			extensionFactories: [(pi) => { pi.registerProvider(faux.provider); }, gptDontExtension],
		},
	});
	const { session } = await createAgentSessionFromServices({
		services,
		sessionManager: SessionManager.inMemory(root),
		model: faux.getModel("gpt-6.3-astra"),
	});
	const run = async () => {
		await session.prompt("go");
		return system;
	};

	try {
		await session.bindExtensions({});
		expect(await run()).toContain("<gpt-dont>\n## DON'T (v7)\n");

		await session.setModel(faux.getModel("claude-sonnet-5-6")!);
		expect(await run()).not.toContain("<gpt-dont>");

		await session.setModel(faux.getModel("gpt-6.3-astra")!);
		expect(await run()).toContain("<gpt-dont>\n## DON'T (v7)\n");
	} finally {
		session.dispose();
	}
});
