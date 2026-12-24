import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";
import { GoalError, hashGoal, parseGoal } from "../artifacts/goal.ts";
import { DEFAULT_ROLE, THINKING_LEVELS } from "../config.ts";
import { gateFailedRefusal } from "../integrate/integrate.ts";
import type { RunState } from "../journal/fold.ts";
import { readLock } from "../run/lock.ts";
import { AGENT_OPTION_KEYS, DELIVERY_MODES, type AgentOptions, type DeliveryMode } from "../types.ts";
import { validateScript } from "../workflow/validate.ts";
import { recordToolNames } from "./activation.ts";
import { warningLines } from "./background.ts";
import { startRun, statusReport } from "./commands.ts";
import { confirmLong, reviewGoal } from "./confirm.ts";
import { foremanStepGuidance, isForemanActive, requireReviewSummary } from "./foreman-review.ts";
import { arenaHost } from "./foreman-workers.ts";
import { describeChecks, describeDelivery, describeIntegration, describeStep, describeVerification } from "./format.ts";
import { omitBlankOptionals } from "./optional-args.ts";
import { requireApproved, requireIdle, type Herder, type Held, type Session } from "./session.ts";
import type { StatusReport } from "./runtime.ts";
import { describeRun, isFinished, planTasks } from "./status.ts";

const literals = <T extends string>(values: readonly T[], description?: string) =>
	Type.Union(values.map((value) => Type.Literal(value)), description ? { description } : {});
const text = (description: string) => Type.String({ minLength: 1, description });
const RUN_ID_PATTERN = "^\\d{8}-\\d{6}-[0-9a-f]{4}$";
const RUN_ID = Type.String({ pattern: RUN_ID_PATTERN, description: "Run id; default: the active run" });
const CHECK_IDS = (description: string) => Type.Array(Type.String({ minLength: 1 }), { description });

const RunParameters = Type.Object({
	action: literals(["start", "status", "approve_goal", "record_decision", "abort"] as const),
	runId: Type.Optional(RUN_ID),
	goal: Type.Optional(text("start: the goal text, as for /herder <goal>; its first line becomes the run title")),
	question: Type.Optional(text("record_decision: the question put to the user")),
	answer: Type.Optional(text("record_decision: the user's answer")),
});
const WorkflowParameters = Type.Object({
	mode: literals(["validate", "run", "stop", "review"] as const),
	script: Type.Optional(Type.String({ minLength: 1, description: "Script source (or use scriptPath)" })),
	scriptPath: Type.Optional(Type.String({ minLength: 1, description: "Path of a script file, relative to the cwd or absolute" })),
	args: Type.Optional(Type.Unknown({ description: "JSON value the script reads as `args`" })),
	resume: Type.Optional(Type.Integer({ minimum: 1, description: "run: replay this launch from its recorded start head; reuses its finished steps" })),
	commit: Type.Optional(text("Full candidate commit SHA from the pending Foreman review")),
	review: Type.Optional(text("Your own assessment of the pending diff and checks")),
});
const STEP_OPTIONS = {
	id: Type.Optional(Type.String({ minLength: 1, description: "Stable step id (default: hash of role and prompt)" })),
	label: Type.Optional(Type.String({ minLength: 1 })),
	phase: Type.Optional(Type.String({ minLength: 1 })),
	task: Type.Optional(Type.String({ minLength: 1, description: "Plan task id, e.g. T1" })),
	role: Type.Optional(Type.String({ minLength: 1, description: "Role name (default worker)" })),
	write: Type.Optional(Type.Boolean({ description: "Default from the role" })),
	base: Type.Optional(Type.String({ minLength: 1, description: "Commit-ish to start from (default: integration head)" })),
	schema: Type.Optional(Type.Object({}, { additionalProperties: true, description: "JSON Schema for structured output (result.data)" })),
	gate: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Array(Type.String({ minLength: 1 }))], { description: "goal.md check ids run in the step's worktree" })),
	fresh: Type.Optional(Type.Boolean({ description: "Ignore a recorded result and run again" })),
	timeoutMs: Type.Optional(Type.Integer({ minimum: 1 })),
	stallMs: Type.Optional(Type.Integer({ minimum: 1 })),
	effort: Type.Optional(literals(THINKING_LEVELS, "Thinking level override for this step")),
} satisfies Record<(typeof AGENT_OPTION_KEYS)[number], TSchema>;
const StepParameters = Type.Object({ prompt: text("The step's task"), ...STEP_OPTIONS });
const IntegrateParameters = Type.Object({
	source: text("Step key or commit to integrate (a gate_failed step or its commit is refused)"),
	message: text("Commit message of the integrated task"),
	task: Type.Optional(Type.String({ minLength: 1, description: "Plan task id" })),
	checks: Type.Optional(CHECK_IDS("Check ids to run before advancing (default: checks marked integrate)")),
	review: Type.Optional(text("Your own assessment of the diff and checks, required in Foreman mode")),
});
const CheckParameters = Type.Object({
	checks: Type.Optional(CHECK_IDS("Check ids (default: all)")),
	commit: Type.Optional(Type.String({ minLength: 1, description: "Commit-ish (default: integration head)" })),
});
const VerifyParameters = Type.Object({});
const DeliverParameters = Type.Object({
	runId: Type.Optional(Type.String({ pattern: RUN_ID_PATTERN, description: "Run to deliver, e.g. a parked one; default: the held run, else the only unfinished run" })),
	mode: Type.Optional(literals(DELIVERY_MODES, "Default series")),
	curate: Type.Optional(Type.Boolean({ description: "Let a curator regroup the series first (kept only with an identical tree)" })),
});

const reply = <D>(content: string, details: D) => ({ content: [{ type: "text" as const, text: content }], details });

function checkIds(state: RunState, ids: readonly string[] | undefined): void {
	const known = new Set(state.goal?.checks.map((check) => check.id));
	const unknown = (ids ?? []).filter((id) => !known.has(id));
	if (unknown.length) throw new Error(`Unknown check id(s): ${unknown.join(", ")}. goal.md declares: ${[...known].join(", ") || "none"}.`);
}

function scriptSource(ctx: ExtensionContext, params: { script?: string; scriptPath?: string }): string {
	if ((params.script === undefined) === (params.scriptPath === undefined)) throw new Error("Pass exactly one of script or scriptPath.");
	if (params.script !== undefined) return params.script;
	const path = resolve(ctx.cwd, params.scriptPath!);
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		throw new Error(`Cannot read script ${path}: ${(error as Error).message}`);
	}
}

async function approveGoal(herder: Herder, s: Session, held: Held, ctx: ExtensionContext, signal: AbortSignal, report: StatusReport) {
	const state = held.run.state();
	if (isFinished(state)) throw new Error(`Herder run ${held.runId} is ${state.status}.`);
	if (!ctx.hasUI) throw new Error("approve_goal needs an interactive session (TUI or RPC) so the user can confirm the goal; it cannot be approved here.");
	const source = readFileSync(held.run.paths.goal, "utf8");
	let goal;
	try {
		goal = parseGoal(source);
	} catch (error) {
		if (!(error instanceof GoalError)) throw error;
		return reply(`goal.md is not valid yet; fix these problems and call approve_goal again:\n${error.problems.map((problem) => `- ${problem}`).join("\n")}`, { approved: false, problems: error.problems });
	}
	const sha256 = hashGoal(source);
	if (state.goal) {
		if (state.goal.sha256 === sha256) return reply("The goal is already approved.", { approved: true, sha256 });
		throw new Error("The goal is already approved and frozen, but goal.md changed since. Restore the approved text; a different goal needs a new run.");
	}
	report("awaiting goal approval");
	const review = await reviewGoal(ctx, `Approve Herder goal: ${goal.title}`, source, "The goal is frozen once approved.", signal);
	// An abort may have begun while the dialog was open; it must not end with an approved goal.
	if (held.closing || isFinished(held.run.state())) throw new Error(`Herder run ${held.runId} is being stopped.`);
	if (review === undefined) return reply("The approval dialog was closed without an answer; goal.md is unchanged. Do not revise it: ask the user to confirm again, then call approve_goal again.", { approved: false, dismissed: true });
	if (review.choice !== "approve") {
		if (review.note) return reply(`The user did not approve the goal: ${review.note}. Revise goal.md accordingly and call approve_goal again.`, { approved: false, note: review.note });
		return reply("The user did not approve the goal. Ask what to change, revise goal.md, and call approve_goal again.", { approved: false });
	}
	if (hashGoal(readFileSync(held.run.paths.goal, "utf8")) !== sha256) throw new Error("goal.md changed while the user was reviewing it; call approve_goal again.");
	held.run.journal.append({ t: "goal.approved", sha256, checks: goal.checks, approvedBy: "user" });
	held.run.renderProgress(planTasks(held.run));
	herder.refresh(s);
	return reply(`Goal approved (${goal.criteria.length} criteria, ${goal.checks.length} checks). Next: write plan.md (${held.run.paths.plan}) with task lines, then orchestrate.`, { approved: true, sha256, checks: goal.checks });
}

async function abortRun(herder: Herder, s: Session, held: Held, ctx: ExtensionContext, signal: AbortSignal | undefined) {
	const state = held.run.state();
	if (isFinished(state)) throw new Error(`Herder run ${held.runId} is ${state.status}.`);
	if (!ctx.hasUI) throw new Error("abort needs an interactive session (TUI or RPC) so the user can confirm abandoning the run; it cannot be aborted here.");
	const summary = describeRun(held.run, state, planTasks(held.run), {
		lock: readLock(held.run.paths.lock),
		sessionId: herder.lockId(s),
		launch: s.held?.runId === held.runId ? s.held.launch?.launch : undefined,
		now: herder.now(),
	});
	const title = `Abort Herder run ${held.runId}${state.title ? `: ${state.title}` : ""}?`;
	const body = `${summary}\n\nAborting stops the run, marks it abandoned, and removes its refs/herder/${held.runId}/ refs and worktrees.`;
	const answer = await herder.op(s, held, signal, async (combined) => {
		const confirmed = await confirmLong(ctx, title, body, combined);
		if (held.closing || isFinished(held.run.state())) throw new Error(`Herder run ${held.runId} is being stopped.`);
		return confirmed;
	}, true, "awaiting abort confirmation");
	if (answer === undefined) return reply(`The abort dialog was closed without an answer; Herder run ${held.runId} is still active.`, { runId: held.runId, aborted: false, dismissed: true });
	if (!answer) return reply(`The user did not abort Herder run ${held.runId}; the run is still active.`, { runId: held.runId, aborted: false });
	const { runId, warning } = await herder.abort(s, held.runId);
	return reply(`Abandoned Herder run ${runId}.${warning ? ` Warning: ${warning}` : ""}`, { runId, aborted: true, ...(warning ? { warning } : {}) });
}

export function registerTools(pi: ExtensionAPI, herder: Herder): string[] {
	const toolNames: string[] = [];
	const register: ExtensionAPI["registerTool"] = (tool) => {
		pi.registerTool({ ...tool, prepareArguments: (raw) => omitBlankOptionals(tool.parameters, raw) });
		toolNames.push(tool.name);
	};
	register({
		name: "herder_run", label: "Herder Run", defaultActive: false, executionMode: "sequential",
		description: "Herder run control. start: create a run for goal at HEAD, as /herder <goal> does, and return its instructions. status: show the run and unfinished runs. approve_goal: validate goal.md and ask the user to approve it. record_decision: journal a user decision (question, answer) made between launches. abort: stop and abandon the run after user confirmation.",
		parameters: RunParameters,
		async execute(_id, params, signal, _update, ctx) {
			const s = herder.session(ctx);
			if (params.action === "start") {
				const goal = params.goal?.trim();
				if (!goal) throw new Error("start needs the goal text.");
				const { runId, prompt } = startRun(herder, s, goal, true);
				return reply(prompt, { runId, action: "start" });
			}
			if (params.action === "status") {
				const report = statusReport(herder, s, params.runId);
				return reply(report.text, report.details);
			}
			const held = params.runId ? herder.hold(s, params.runId) : herder.current(s);
			if (params.action === "approve_goal") return herder.op(s, held, signal, (combined, report) => approveGoal(herder, s, held, ctx, combined, report), true, "reviewing goal");
			if (params.action === "abort") return abortRun(herder, s, held, ctx, signal);
			const question = params.question?.trim();
			const answer = params.answer?.trim();
			if (!question || !answer) throw new Error("record_decision needs a question and an answer.");
			if (isFinished(held.run.state())) throw new Error(`Herder run ${held.runId} is finished.`);
			held.run.journal.append({ t: "decision.recorded", question, answer });
			held.run.renderProgress(planTasks(held.run));
			return reply("Decision recorded.", { runId: held.runId, question, answer });
		},
	});

	register({
		name: "herder_workflow", label: "Herder Workflow", defaultActive: false, executionMode: "sequential",
		description: "Use validate to dry-run a script without agents, run to launch it in the background, and stop to cancel it. A launch returns its number immediately and sends a follow-up when done. Do not poll. Use review to resume a pending Foreman integration after personally inspecting the exact commit and checks. All modes except stop require an approved goal.",
		parameters: WorkflowParameters,
		async execute(_id, params, signal, _update, ctx) {
			const s = herder.session(ctx);
			const held = herder.current(s);
			// Stopping needs no approved goal: it must work even after goal.md changed.
			if (params.mode === "stop") {
				const launch = held.launch;
				if (!launch) throw new Error("No launch is running.");
				const outcome = await launch.stop("stopped by the main model", herder.stopWaitMs, "if-settled");
				if (!outcome) return reply(`Launch ${launch.launch} is stopping; a follow-up message will report its outcome.`, { launch: launch.launch, status: "stopping" });
				herder.settle(s, held);
				const summary = `Launch ${outcome.launch} ${outcome.status}: ${outcome.reused} reused, ${outcome.changed} changed, ${outcome.new} new.${outcome.error ? ` ${outcome.error}` : ""}`;
				return reply([summary, ...warningLines(outcome)].join("\n"), outcome);
			}
			const state = requireApproved(held);
			if (params.mode === "review") {
				signal?.throwIfAborted();
				const info = herder.resolveForemanReview(s, held, params.commit, params.review);
				return reply(`Review accepted for ${info.commit}. Launch ${info.launch} will send a follow-up. Do not poll.`, {
					...info, action: "review", review: params.review?.trim(),
				});
			}
			const source = scriptSource(ctx, params);
			if (params.mode === "validate") {
				const runtime = herder.runtime(s, held);
				const report = await validateScript(source, { ...runtime.validationRoles(), checks: state.goal!.checks.map((check) => check.id), args: params.args });
				const problems = report.problems.map((problem) => `- ${problem.severity}${problem.line ? ` at line ${problem.line}${problem.column ? `:${problem.column}` : ""}` : ""}: ${problem.message}`);
				return reply([report.ok ? "Script is valid." : "Script has errors.", ...problems, `Dry run: ${report.agentCalls} agent() and ${report.integrateCalls} integrate() calls. ${report.note}`].join("\n"), report);
			}
			if (params.resume !== undefined && !state.launches.has(params.resume)) throw new Error(`Launch ${params.resume} does not exist in run ${held.runId}.`);
			const launch = await herder.launch(s, held, { source, args: params.args, resume: params.resume });
			return reply(`Launch ${launch} started in the background${params.resume ? ` (resuming launch ${params.resume})` : ""}. A follow-up message will report its result; do not poll.`, { runId: held.runId, launch });
		},
	});

	register({
		name: "herder_step", label: "Herder Step", defaultActive: false, executionMode: "sequential",
		description: "Run one Herder agent() step directly, in its own worktree (for runs that need no script). Writing steps return a commit to pass to herder_integrate. While Foreman Arena is on, a writing step runs in the background as a launch, and a follow-up reports its result. Requires an approved goal.",
		parameters: StepParameters,
		async execute(_id, params, signal, _update, ctx) {
			const s = herder.session(ctx);
			const held = herder.current(s);
			const state = requireApproved(held);
			requireIdle(held, "A direct step");
			const { prompt, ...rest } = params;
			checkIds(state, typeof rest.gate === "string" ? [rest.gate] : rest.gate);
			const opts = Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined)) as AgentOptions;
			if (arenaHost(s.id) && (opts.write ?? !herder.runtime(s, held).validationRoles().readOnlyRoles.includes(opts.role ?? DEFAULT_ROLE))) {
				// This session has to vote on the candidates, so the call cannot wait for the step.
				const launch = await herder.launch(s, held, { source: "return await agent(args.prompt, args.opts);", args: { prompt, opts } });
				return reply(`Step started in the background as launch ${launch}. End your turn; do not poll. A blind comparison arrives first: vote, then choose what the step publishes. A follow-up then reports its result.\n\n${foremanStepGuidance(state.integrationHead ?? state.base!, "<commit>")}`, { runId: held.runId, launch });
			}
			const result = await herder.op(s, held, signal, (combined) => herder.runtime(s, held).step(prompt, opts, combined));
			herder.refresh(s);
			const guidance = result.status === "ok" && result.commit && isForemanActive(s.id)
				? `\n\n${foremanStepGuidance(state.integrationHead ?? state.base!, result.commit)}`
				: "";
			return reply(describeStep(result) + guidance, result);
		},
	});

	register({
		name: "herder_integrate", label: "Herder Integrate", defaultActive: false, executionMode: "sequential",
		description: "Integrate a step's commit onto the run's integration line (one commit per task). A gate_failed step is refused. Runs integration checks first; conflicts and failing checks are returned, the head does not move. Requires an approved goal.",
		parameters: IntegrateParameters,
		async execute(_id, params, signal, _update, ctx) {
			const s = herder.session(ctx);
			const held = herder.current(s);
			const state = requireApproved(held);
			requireIdle(held, "A direct integration");
			checkIds(state, params.checks);
			const step = state.steps.get(params.source);
			if (step?.status === "gate_failed") {
				const failedChecks = (step.completed?.checks ?? []).filter((check) => !check.passed).map((check) => check.id);
				throw gateFailedRefusal(state, {
					key: params.source,
					...(step.completed?.commit !== undefined ? { commit: step.completed.commit } : {}),
					failedChecks,
				});
			}
			if (step && !step.completed?.commit) throw new Error(`Step ${params.source} has no commit to integrate (status ${step.status}).`);
			const source = step?.completed?.commit ?? params.source;
			const refused = gateFailedRefusal(state, source, (value) => held.vcs.resolve(value));
			if (refused) throw refused;
			if (isForemanActive(s.id)) requireReviewSummary(params.review, "herder_integrate");
			const opts = { message: params.message, ...(params.task ? { task: params.task } : {}), ...(params.checks ? { checks: params.checks } : {}) };
			const result = await herder.op(s, held, signal, (combined, report) => herder.runtime(s, held).integrate(source, opts, combined, report), false, `${params.task ? `${params.task} ` : ""}integrating`);
			herder.refresh(s);
			return reply(describeIntegration(result), result);
		},
	});

	register({
		name: "herder_check", label: "Herder Check", defaultActive: false, executionMode: "sequential",
		description: "Run goal.md checks at the integration head or a given commit. Requires an approved goal.",
		parameters: CheckParameters,
		async execute(_id, params, signal, _update, ctx) {
			const s = herder.session(ctx);
			const held = herder.current(s);
			checkIds(requireApproved(held), params.checks);
			// Beside a launch or a step is fine; not beside work that may finish or clean up the run.
			if (held.exclusive.size) throw new Error("A check waits until the running Herder tool call finishes.");
			const request = { ...(params.checks ? { checks: params.checks } : {}), ...(params.commit ? { commit: params.commit } : {}) };
			const results = await herder.op(s, held, signal, (combined, report) => herder.runtime(s, held).check(request, combined, report), false, "checking");
			return reply(describeChecks(results), { checks: results });
		},
	});

	register({
		name: "herder_verify", label: "Herder Verify", defaultActive: false, executionMode: "sequential",
		description: "Verify the run at its integration head: every check, plus a fresh verifier for non-trivial runs. The runtime computes the verdict (met, not_met, blocked); gaps are appended to plan.md. Requires an approved goal.",
		parameters: VerifyParameters,
		async execute(_id, _params, signal, _update, ctx) {
			const s = herder.session(ctx);
			const held = herder.current(s);
			requireApproved(held);
			requireIdle(held, "Verification");
			const outcome = await herder.op(s, held, signal, (combined, report) => herder.runtime(s, held).verify(combined, report), true, "verifying");
			herder.refresh(s);
			return reply(describeVerification(outcome), outcome);
		},
	});

	register({
		name: "herder_deliver", label: "Herder Deliver", defaultActive: false, executionMode: "sequential",
		description: "Deliver a verified run (verdict met at the current head) to the user after their confirmation. runId picks the run, e.g. a parked one. Modes: series (default), branch, squash, uncommitted; curate regroups commits first. Interactive only.",
		parameters: DeliverParameters,
		async execute(_id, params, signal, _update, ctx) {
			const s = herder.session(ctx);
			if (!ctx.hasUI) throw new Error("herder_deliver needs an interactive session (TUI or RPC) so the user can confirm delivery.");
			const held = params.runId ? herder.hold(s, params.runId) : herder.current(s);
			const outcome = await herder.deliver(s, held, { mode: (params.mode ?? "series") as DeliveryMode, ...(params.curate ? { curate: true } : {}) }, signal);
			return reply(describeDelivery(outcome), outcome);
		},
	});
	recordToolNames(pi, toolNames);
	return toolNames;
}
