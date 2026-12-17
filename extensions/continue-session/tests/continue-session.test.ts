import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseTestScript } from "../../../tests/support/manifest.ts";
import { getPromptExpander, loadPrompts } from "../../../tests/support/prompts.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const entry = "./extensions/continue-session/prompts/continue-session.md";

describe("continue-session prompt template", () => {
	it("package loads the continuation command and expands the session ID and optional instructions", async () => {
		const manifest: { pi: { prompts: string[] }; scripts: Record<string, string> } = JSON.parse(
			await readFile(path.join(root, "package.json"), "utf8"),
		);
		expect(manifest.pi.prompts.filter((item) => item === entry)).toHaveLength(1);
		expect(manifest.scripts["test:continue-session"]).toBe("vitest run extensions/continue-session");
		const { vitestTargets } = parseTestScript(manifest.scripts.test);
		expect(vitestTargets).toContain("extensions/continue-session");

		const prompts = await loadPrompts(root, manifest.pi.prompts);
		const expandPromptTemplate = await getPromptExpander();
		const matches = prompts.filter((prompt) => prompt.name === "continue-session");
		expect(matches).toHaveLength(1);
		const [prompt] = matches;
		expect(prompt.filePath).toBe(path.resolve(root, entry));
		expect(prompt.description).toBe("Read a recorded session's trajectory and continue its work here");
		expect(prompt.argumentHint).toBe("<session ID> [instructions]");

		const id = "550e8400-e29b-41d4-a716-446655440000";
		for (const [command, argumentsText] of [
			["/continue-session", ""],
			[`/continue-session ${id}`, id],
			[`/continue-session ${id} finish the failing tests first`, `${id} finish the failing tests first`],
			[`/continue-session ${id} "keep literal $1"`, `${id} keep literal $1`],
		]) {
			expect(expandPromptTemplate(command, prompts)).toBe(prompt.content.replace("$ARGUMENTS", () => argumentsText));
		}
	});
});
