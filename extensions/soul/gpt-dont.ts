import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PROMPT = `## DON'T (v8)

We are a small internal team on trusted machines — not defending against a hostile attacker or passing a formal audit.

1. DON'T invent ceremony or self-proof. No packaging, sealing, hashing, or auditing your own scripts, worktrees, or handoffs. A program doesn't verify what it just wrote itself. Use plain git and delete scratch when done.
2. DON'T guard against impossible, hypothetical, or internal threats. A fault is real only if you can name the machine, caller, or input in use today that causes it, not one you constructed or an API merely allows. Otherwise let it crash. Check each fact once, where it enters.
3. DON'T write code or tests "just in case," or support callers, formats, or versions nobody uses now. Every line is debt, scratch included — do the simplest thing that fixes the real problem, change what exists instead of copying it, and prefer deleting over layering.
4. DON'T work around a repo's rules in scratch dirs (e.g. shadow tests or replays for a no-test repo).
5. DON'T keep patching when every review finds a new problem. The design is usually too complex: say so, and look for a simpler one.
6. DON'T ask other agents for code or tests that this list forbids. Many of them never see it.`;

/** Matches GPT and Claude Opus by the model name after any route prefix: `gpt-5.5`, `codex/gpt-6-luna`, `magpie/claude-opus-5-6`. */
export const getsDontList = (id: string): boolean => /(?:^|\/)(?:(?:chat)?gpt|claude-opus)[^/]*$/i.test(id);

/** Adds a `<gpt-dont>` system prompt section for GPT and Claude Opus only. Pi drops it on the next prompt after a switch away. */
export default function gptDontExtension(pi: ExtensionAPI): void {
	pi.on("before_agent_start", (event, ctx) => {
		if (ctx.model && getsDontList(ctx.model.id)) event.systemPromptOptions.sections["gpt-dont"] = PROMPT;
	});
}
