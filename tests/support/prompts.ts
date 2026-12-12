import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DefaultResourceLoader, SettingsManager, type PromptTemplate } from "@earendil-works/pi-coding-agent";
import { expect } from "vitest";

export async function loadPrompts(repositoryRoot: string, entries: readonly string[]): Promise<PromptTemplate[]> {
	const temporary = await mkdtemp(path.join(os.tmpdir(), "pi-prompts-"));
	try {
		const cwd = path.join(temporary, "project");
		const agentDir = path.join(temporary, "agent");
		await mkdir(cwd);
		await mkdir(agentDir);
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			noExtensions: true,
			noSkills: true,
			noThemes: true,
			noContextFiles: true,
			noPromptTemplates: true,
			additionalPromptTemplatePaths: entries.map(entry => path.resolve(repositoryRoot, entry)),
		});
		await loader.reload();
		const { prompts, diagnostics } = loader.getPrompts();
		expect(diagnostics).toEqual([]);
		return prompts;
	} finally {
		await rm(temporary, { recursive: true, force: true });
	}
}

// Pi exports its native expander only from this internal module. Load it only for expansion tests.
export async function getPromptExpander(): Promise<(text: string, templates: PromptTemplate[]) => string> {
	const entry = import.meta.resolve("@earendil-works/pi-coding-agent");
	const { expandPromptTemplate } = await import(new URL("./core/prompt-templates.js", entry).href);
	return expandPromptTemplate;
}
