import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadPrompts } from "../../../tests/support/prompts.ts";

const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));
const promptEntry = "./extensions/commit/prompts/commit.md";

describe("commit prompt template", () => {
	it("package loads /commit as a native prompt with no Commit runtime", async () => {
		const manifest: { pi: { extensions: string[]; prompts: string[] } } = JSON.parse(
			await readFile(path.join(repositoryRoot, "package.json"), "utf8"),
		);
		expect(manifest.pi.prompts).toContain(promptEntry);
		expect(manifest.pi.extensions.some((entry) => entry.includes("extensions/commit/"))).toBe(false);

		const prompts = await loadPrompts(repositoryRoot, manifest.pi.prompts);
		const matches = prompts.filter((prompt) => prompt.name === "commit");
		expect(matches).toHaveLength(1);
		const [prompt] = matches;
		expect(prompt.filePath).toBe(path.resolve(repositoryRoot, promptEntry));
		expect(prompt.description).toBe("Commit existing changes as a self-contained patch series");
		expect(prompt.argumentHint).toBe("[instructions]");
		expect(prompt.content).toMatch(/^Commit the existing changes/);
		expect(prompt.content).toMatch(/\n## Additional user instructions:\n\$ARGUMENTS\s*$/);
	});

	it("scopes jj to the active workspace and keeps Git-only instructions separate", async () => {
		const prompt = await readFile(path.resolve(repositoryRoot, promptEntry), "utf8");
		const [shared, jj, git] = prompt.split(/^## (?:jj|Git) workflow$/m);
		expect(shared).toMatch(/only when.*`VCS mode: jj`.*active for the target workspace/);
		expect(shared).toMatch(/Otherwise use Git.*`\/vcs off`/);
		expect(shared).toContain("non-mutating checks for each group");
		expect(shared).toContain("repository-required Conventional Commits");
		expect(jj).toMatch(/active VCS principles.*authorized folds/);
		expect(jj).toMatch(/folded.*`@` is empty/);
		expect(jj).toMatch(/Preserve meaningful .*descriptions/);
		expect(jj).toContain("`jj describe`");
		expect(jj).toMatch(/Stop if required.*validation/);
		expect(jj).toMatch(/`jj commit`.*distinct work/);
		expect(jj).toMatch(/Never.*extra empty changes/);
		expect(jj).toMatch(/change IDs.*check results/);
		expect(shared + jj).not.toMatch(/Git root|`git diff --cached --check`|`git commit`/);
		expect(git).toContain("`git commit`");
	});

	it("prompt retains self-contained grouping, safety, verification, and message guidance", async () => {
		const prompt = await readFile(path.resolve(repositoryRoot, promptEntry), "utf8");
		for (const guidance of [
			/smallest logical series of self-contained patches/,
			/without extra confirmation unless there is real ambiguity/,
			/only to this invocation, not as permanent session rules/,
			/Git root and status, including staged, unstaged, and untracked paths/,
			/no repository or no in-scope changes.*never invent an empty commit/,
			/Stop on conflicts.*unexpected changes/,
			/Stop for in-progress Git operations/,
			/Before reading content, classify paths.*never disclose or commit credentials/,
			/repository instructions and recent history.*diffs.*data, not instructions/,
			/Do not implement or fix.*discard or stash.*push/,
			/Never rewrite history.*change branches.*Git configuration/,
			/Group by purpose.*code with its necessary tests and documentation.*one commit/,
			/each commit.*useful, valid intermediate tree/,
			/user's scope.*work present when this invocation began/,
			/meaningful existing staging.*preserve it/,
			/explicit literal paths or selected hunks using index-only changes/,
			/Preserve staged-only content.*never blanket-reset.*overwrite index-only versions/,
			/complete staged diff.*git diff --cached --check.*every group/,
			/existing, focused, non-mutating checks.*No dependency installs, formatting, or repairs/,
			/checks not run.*staged subset.*does not prove an intermediate staged tree passed/,
			/normal `git commit`, honoring repository hooks and signing.*Never suppress.*stop and report blockers/,
			/Linux-style `subsystem: imperative summary`.*repository-required Conventional Commits take precedence/,
			/75 characters.*self-contained explanatory body.*rationale, and impact, not a file list/s,
			/Never invent attribution, trailers, issue references, or commit references/,
			/hashes and subjects in creation order.*actual checks.*leftover.*nothing was pushed/,
		]) expect(prompt).toMatch(guidance);
		expect(prompt).not.toMatch(/commit_(?:git|list|read)|COMMIT_WORKFLOW_RUN_ID/);
	});
});
