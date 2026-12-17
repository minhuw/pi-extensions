import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type CreateAgentSessionRuntimeFactory,
	type ExtensionAPI,
	type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { expect } from "vitest";

function createRecordingUi() {
	const notes: { message: string; type?: string }[] = [];
	const statusHistory: { key: string; value: string | undefined }[] = [];
	const currentStatuses = new Map<string, string | undefined>();
	const noop = () => {};
	const context = {
		select: async () => undefined,
		confirm: async () => false,
		input: async () => undefined,
		editor: async () => undefined,
		custom: async () => undefined,
		onTerminalInput: () => noop,
		setWorkingMessage: noop,
		setWorkingVisible: noop,
		setWorkingIndicator: noop,
		setHiddenThinkingLabel: noop,
		setWidget: noop,
		setFooter: noop,
		setHeader: noop,
		setTitle: noop,
		pasteToEditor: noop,
		setEditorText: noop,
		getEditorText: () => "",
		addAutocompleteProvider: noop,
		setEditorComponent: noop,
		getEditorComponent: () => undefined,
		getAllThemes: () => [],
		getTheme: () => undefined,
		setTheme: () => ({ success: false, error: "UI not available" }),
		getToolsExpanded: () => false,
		setToolsExpanded: noop,
		notify: (message: string, type?: string) => {
			notes.push({ message, type });
		},
		setStatus: (key: string, value: string | undefined) => {
			statusHistory.push({ key, value });
			if (value === undefined) currentStatuses.delete(key);
			else currentStatuses.set(key, value);
		},
	} as unknown as ExtensionUIContext;
	return { notes, statusHistory, currentStatuses, context };
}

export async function startAutomationSession(options: {
	cwd: string;
	agentDir: string;
	sessionDir: string;
	extensionPath: string;
	api: string;
	provider: string;
}) {
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({
		api: options.api,
		provider: options.provider,
		models: [{ id: "test" }],
	});
	const settingsManager = SettingsManager.inMemory({
		retry: { enabled: false },
		compaction: { enabled: false, keepRecentTokens: 1 },
	});
	const ui = createRecordingUi();
	let capturedApi: ExtensionAPI;

	const createRuntime: CreateAgentSessionRuntimeFactory = async ({
		cwd,
		agentDir,
		sessionManager,
		sessionStartEvent,
	}) => {
		const services = await createAgentSessionServices({
			cwd,
			agentDir,
			settingsManager,
			modelRuntime,
			resourceLoaderOptions: {
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
				additionalExtensionPaths: [options.extensionPath],
				extensionFactories: [
					(pi) => {
						capturedApi = pi;
						pi.registerProvider(faux.provider);
					},
				],
			},
		});
		expect(services.resourceLoader.getExtensions().errors).toEqual([]);
		const created = await createAgentSessionFromServices({
			services,
			sessionManager,
			sessionStartEvent,
			model: faux.getModel("test"),
		});
		return { ...created, services, diagnostics: services.diagnostics };
	};

	const runtime = await createAgentSessionRuntime(createRuntime, {
		cwd: options.cwd,
		agentDir: options.agentDir,
		sessionManager: SessionManager.create(options.cwd, options.sessionDir),
	});

	const bind = () =>
		runtime.session.bindExtensions({
			mode: "rpc",
			uiContext: ui.context,
			commandContextActions: {
				waitForIdle: () => runtime.session.waitForIdle(),
				newSession: (o) => runtime.newSession(o),
				fork: (id, o) => runtime.fork(id, o),
				navigateTree: (id, o) => runtime.session.navigateTree(id, o),
				switchSession: (p, o) => runtime.switchSession(p, o),
				reload: () => runtime.session.reload(),
			},
		});
	runtime.setRebindSession(bind);
	await bind();

	return {
		runtime,
		get session() {
			return runtime.session;
		},
		faux,
		ui,
		getPiApi: () => capturedApi,
		toolResultMessages: () =>
			runtime.session.sessionManager
				.getBranch()
				.flatMap((entry) =>
					entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : [],
				),
		dispose: () => runtime.dispose(),
	};
}
