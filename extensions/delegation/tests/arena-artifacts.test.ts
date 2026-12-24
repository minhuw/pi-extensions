import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { arenaBase, blindCandidate } from "../arena-artifacts.ts";

const cwd = "/private/project with spaces";
const signal = new AbortController().signal;
const base = "a".repeat(40);
const commit = "b".repeat(40);
const original = "c".repeat(40);
const tree = "d".repeat(40);
const branch = "pi-agent-d7bd5c02-68ef-4d1";
const worker = { branch, commit, output: "Fixed the range check." };
const status = `# branch.oid ${base}\n# branch.head main\n`;
const patch = "diff --git a/src.ts b/src.ts\n--- a/src.ts\n+++ b/src.ts\n@@ -1 +1 @@\n-if (n > max)\n+if (n >= max)\n";
const error = { code: 1, stderr: `fatal: ${cwd} ${branch}` };
type Result = Awaited<ReturnType<ExtensionAPI["exec"]>>;

function fake(...results: (string | Partial<Result> | Error)[]) {
	const exec = vi.fn<ExtensionAPI["exec"]>(async () => {
		const result = results.shift();
		if (result === undefined) throw new Error("Unexpected Git call");
		if (result instanceof Error) throw result;
		return { code: 0, killed: false, truncated: false, stdout: "", stderr: "",
			...(typeof result === "string" ? { stdout: result } : result) };
	});
	return { exec, pi: { exec } as unknown as ExtensionAPI };
}

it.for([40, 64])("pins a clean %i-digit commit including a detached HEAD without refreshing the index", async length => {
	const head = "F".repeat(length);
	const { exec, pi } = fake(`# branch.oid ${head}\n# branch.head (detached)\n`);
	await expect(arenaBase(pi, cwd, signal)).resolves.toBe(head.toLowerCase());
	expect(exec).toHaveBeenCalledExactlyOnceWith("git", ["--no-replace-objects", "--no-optional-locks", "-c", "core.fsmonitor=false",
		"status", "--porcelain=v2", "--branch", "--no-ahead-behind", "--untracked-files=normal", "--ignore-submodules=none"],
		expect.objectContaining({ cwd, signal, timeout: expect.any(Number), maxBuffer: expect.any(Number) }));
});

it("rejects every dirty record, an unborn or malformed HEAD and incomplete or failed Git reads without diagnostics", async () => {
	for (const response of [
		...["1 M. staged", "1 .M modified", "2 R. rename", "u UU conflict", "? untracked"].map(line => status + line),
		"# branch.oid (initial)\n", "# branch.oid abc123\n", "", error, new Error(`spawn failed in ${cwd}`),
		{ stdout: status, killed: true }, { stdout: status, truncated: true },
	]) {
		await expect(arenaBase(fake(response).pi, cwd, signal)).rejects.toThrow(/^Arena requires Git and a clean working tree with a committed HEAD\.$/);
	}
});

it("cancels before spawning or when Git returns, without exposing the abort reason", async () => {
	const controller = new AbortController();
	const { pi, exec } = fake();
	exec.mockImplementationOnce(async () => {
		controller.abort(new Error(branch));
		return { stdout: status, code: 0, killed: false, truncated: false, stderr: "" };
	});
	await expect(arenaBase(pi, cwd, controller.signal)).rejects.toThrow(/^Arena cancelled\.$/);
	await expect(blindCandidate(pi, cwd, base, worker, [], controller.signal)).rejects.toThrow(/^Arena cancelled\.$/);
	expect(exec).toHaveBeenCalledTimes(1);
});

it.for([40, 64])("verifies the %i-digit branch tip and ancestry, then compares only pinned trees", async length => {
	const [sha, tip, before, after] = ["a", "b", "c", "d"].map(char => char.repeat(length));
	const { pi, exec } = fake(`${tip}\n`, "", before, after, patch);
	const result = await blindCandidate(pi, cwd, sha, { ...worker, commit: tip }, [], signal);
	expect(exec.mock.calls.map(([command, args, options]) => {
		expect(command).toBe("git");
		expect(options).toMatchObject({ cwd, signal, maxBuffer: 32 * 1024, timeout: 10_000 });
		expect(args[0]).toBe("--no-replace-objects");
		return args.slice(1);
	})).toEqual([
		["show-ref", "--verify", "--hash", "--", `refs/heads/${branch}`],
		["merge-base", "--is-ancestor", sha, tip],
		["rev-parse", "--verify", `${sha}^{tree}`],
		["rev-parse", "--verify", `${tip}^{tree}`],
		["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative", "--ignore-submodules=none", "--submodule=short", before, after, "--"],
	]);
	expect(result.tree).toBe(after);
	for (const expected of [worker.output, "+if (n >= max)", "git diff --no-ext-diff --no-textconv", `${before} ${after} --`, "mktemp -d", `git archive ${after}`, "untrusted"]) {
		expect(result.text).toContain(expected);
	}
	for (const hidden of [cwd, branch, sha, tip, "refs/", "HEAD", "truncated"]) expect(result.text).not.toContain(hidden);
});

it("accepts a Herder commit without a branch only as a single commit on the pinned base", async () => {
	const { pi, exec } = fake(`${commit} ${base}\n`, original, tree, patch);
	const output = "Edited /src/.git/herder/worktrees/20260101-000000-abcd/rw-1/src.ts and .git/herder/worktrees/20260101-000000-abcd/rw-1 too.";
	const result = await blindCandidate(pi, cwd, base, { commit, output }, [], signal, true);
	expect(exec.mock.calls[0][1]).toEqual(["--no-replace-objects", "rev-list", "--parents", "--max-count=1", commit]);
	expect(result.tree).toBe(tree);
	expect(result.text).toContain("| Edited [redacted]/src.ts and [redacted] too.");
	for (const parents of [commit, `${commit} ${original}`, `${commit} ${base} ${original}`, `${original} ${base}`]) {
		await expect(blindCandidate(fake(parents).pi, cwd, base, { commit, output }, [], signal, true)).rejects.toThrow(/verify the candidate/);
	}
	const untouched = fake();
	await expect(blindCandidate(untouched.pi, cwd, base, worker, [], signal, true)).rejects.toThrow(/verify the candidate/);
	expect(untouched.exec).not.toHaveBeenCalled();
});

it("preserves the original tree for no edits and an empty commit", async () => {
	const empty = fake(original);
	const result = await blindCandidate(empty.pi, cwd, base, { output: worker.output }, [], signal);
	expect(empty.exec).toHaveBeenCalledTimes(1);
	expect(result.tree).toBe(original);
	expect(result.text).toContain("No changes from the base tree.");
	const same = fake(commit, "", original, original);
	await expect(blindCandidate(same.pi, cwd, base, worker, [], signal)).resolves.toEqual(result);
});

it("does not pass abbreviated SHAs, revision expressions or incomplete pairs to Git", async () => {
	const { pi, exec } = fake();
	for (const [sha, candidate] of [
		["HEAD", worker], [base.slice(1), worker], [base, { ...worker, commit: "HEAD~1" }],
		[base, { ...worker, commit: "a".repeat(64) }], [base, { ...worker, commit: undefined }],
		[base, { ...worker, branch: undefined }], [base, { ...worker, branch: "" }],
	] as const) {
		await expect(blindCandidate(pi, cwd, sha, candidate, [], signal)).rejects.toThrow(/verify the candidate/);
	}
	expect(exec).not.toHaveBeenCalled();
});

it("refuses missing or moved refs, unrelated histories, invalid trees and failed diffs without disclosing Git output", async () => {
	for (const fixture of [
		fake(error), fake(base), fake(commit, error), fake(commit, "", "short"), fake(commit, "", original, "f".repeat(64)),
		fake(commit, "", original, tree, error), fake(commit, "", original, tree, ""), fake(commit, "", original, tree, { killed: true, stdout: patch }),
		fake(commit, "", original, tree, { ...error, killed: true, truncated: true }),
	]) {
		await expect(blindCandidate(fixture.pi, cwd, base, worker, [], signal)).rejects.toThrow(/^Could not (?:verify the candidate against the Arena base|read the candidate diff)\.$/);
	}
});

it("scrubs transport metadata, literal identities, worktree paths, controls and obvious credentials from both previews", async () => {
	const details = [
		"Agent: arbitrary-identifier", "Type: worker | hidden-invocation", "Status: completed | Tool uses: 72 | Duration: 8m",
		"<invocation><model>incognito</model>\n<thinking>extreme</thinking></invocation><task-id>internal</task-id>",
		"worker_slot: 17", "sessionId=secret-name", "Author: Some Person <person@example.com>", "Date: June 1",
		"\x1b[31mRouTE/Model.2+\x1b[0m and mOdel.2+ and OtherVendor/new(foo) and Claude-opus-4 and gpt-6.3",
		"\x00\x07\u202e\u200bapi_key=exposed", "Authorization: Bearer credentials",
		["-----BEGIN", "PRIVATE KEY-----\ncontents\n-----END", "PRIVATE KEY-----"].join(" "),
		`refs/heads/${branch} ${commit} ${commit.slice(0, 9)} d7bd5c02-68ef-4d1 70e06de8-1151-4412-82f8-7439b9542923`,
		`Edited /private/tmp/${branch}-fedcba98/src.ts`, "Fixed ModelX2+ safely.",
	];
	const output = details.join("\n") + `\n\n---\nChanges saved to branch \`${branch}\` in \`${cwd}\`. Merge with: \`git merge ${branch}\``;
	const { pi } = fake(commit, "", original, tree, `${patch}+${details.join("\n+")}\n+const model = readModel();\n+return 42;`);
	const { text } = await blindCandidate(pi, cwd, base, { ...worker, output }, ["route/Model.2+", "OtherVendor/new(foo)"], signal);
	for (const hidden of ["arbitrary-identifier", "hidden-invocation", "Duration", "incognito", "extreme", "internal", "<invocation>",
		"worker_slot", "secret-name", "Some Person", "June", "route", "model.2+", "othervendor", "new(foo)", "claude", "gpt-6",
		"exposed", "credentials", "contents", "refs/", "pi-agent", "d7bd5c02", "70e06de8", "fedcba98", "/private/", commit.slice(0, 9), "git merge", "Changes saved"]) {
		expect(text.toLowerCase()).not.toContain(hidden.toLowerCase());
	}
	expect(text).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f\p{Cf}]/u);
	expect(text.match(/Fixed ModelX2\+ safely\./g)).toHaveLength(2);
	expect(text).toContain("+const model = readModel();");
	expect(text).toContain("+return 42;");
});

it("redacts family names and attached versions in previews while preserving longer source identifiers", async () => {
	const output = "Reviewed by Kimi, GLM, MiniMax, DeepSeek and Qwen.";
	const versions = "KimiK2 GLM4.5 MiniMaxM2.5 DeepSeekV3.2 Qwen3.5-Coder";
	const source = "+const minimaxScore = glmVector.dot(Qwen3Parser);";
	const { pi } = fake(commit, "", original, tree, `${patch}+// ${versions}\n${source}\n`);
	const { text } = await blindCandidate(pi, cwd, base, { ...worker, output }, ["vendor/kimi-k2", "vendor/glm-4.5"], signal);
	expect(text).toContain("| Reviewed by [redacted], [redacted], [redacted], [redacted] and [redacted].");
	expect(text).toContain(`| +// [redacted] [redacted] [redacted] [redacted] [redacted]\n| ${source}`);
});

it("bounds the report and patch independently and labels both preview clipping and Pi buffer overflow", async () => {
	const output = "Summary\n" + "oversized\n".repeat(20_000) + "summary-tail";
	const { pi } = fake(commit, "", original, tree, patch + "patch line\n".repeat(2_000) + "patch-tail");
	const { text } = await blindCandidate(pi, cwd, base, { ...worker, output }, [], signal);
	expect(text.length).toBeLessThan(16_000);
	expect(text).toContain("| Summary");
	expect(text).toContain("| +if (n >= max)");
	expect(text).not.toMatch(/summary-tail|patch-tail/);
	expect(text.match(/\[truncated\]/g)).toHaveLength(2);
	const clipped = fake(commit, "", original, tree, { code: 143, killed: true, truncated: true, stdout: patch });
	const result = await blindCandidate(clipped.pi, cwd, base, worker, [], signal);
	expect(result.text).toContain("+if (n >= max)\n[truncated]");
});
