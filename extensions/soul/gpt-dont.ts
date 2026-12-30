import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DEFAULT_PROMPT = `## DON'T (v1)

We are a small internal team on trusted machines — not defending against a hostile attacker or passing a formal audit.

1. DON'T invent ceremony or self-proof. No packaging, sealing, hashing, or auditing your own scripts, worktrees, or handoffs. Use plain git and delete scratch when done.
2. DON'T guard against impossible, hypothetical, or internal threats. Handle real, reachable faults; trust the OS, toolchain, and teammates.
3. DON'T write code or tests "just in case." Every line is debt — do the simplest thing that fixes the real problem, and prefer deleting over layering.
4. DON'T work around a repo's rules in scratch dirs (e.g. shadow tests for a no-test repo).
5. DON'T stack patches past two review rounds or obey hypothetical edge-case demands. Stop, escalate, and simplify.`;

/** Matches the model name after any route prefix: `gpt-5.5`, `codex/gpt-6-luna`, `openai/gpt-5`. */
export const isGptModel = (id: string): boolean => /(?:^|\/)(?:chat)?gpt[^/]*$/i.test(id);

/** `<agentDir>/gpt-dont.md` replaces the built-in prompt; an empty file turns it off. */
async function readPrompt(): Promise<string> {
	try {
		return (await readFile(join(getAgentDir(), "gpt-dont.md"), "utf8")).trim();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return DEFAULT_PROMPT;
		throw error;
	}
}

/** Adds a `<gpt-dont>` system prompt section for GPT models only. Pi drops it on the next prompt after a switch away. */
export default function gptDontExtension(pi: ExtensionAPI): void {
	pi.on("before_agent_start", async (event, ctx) => {
		if (!ctx.model || !isGptModel(ctx.model.id)) return;
		const prompt = await readPrompt();
		if (prompt) event.systemPromptOptions.sections["gpt-dont"] = prompt;
	});
}
