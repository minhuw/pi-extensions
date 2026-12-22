/**
 * project-trust.ts — Which of a project's own files may decide what runs.
 *
 * A path entry in an agent file's `extensions:` runs that file in this process. Pi's
 * project trust does not stop it: the loader takes such paths as temporary sources,
 * which trust does not cover. `.pi/subagents.json` can turn workflows on, a saved
 * workflow runs its `gate` in a shell, and a stored schedule starts agents by itself.
 * Pi does not ask about any of these files, so a repository that holds nothing else is
 * trusted by default, without a decision by the user. They all need an explicit
 * decision for their own project. So do the files Pi does ask about, for child sessions and
 * package discovery, when they appear after the session started: Pi asks only then.
 */

import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  type ExtensionContext,
  getAgentDir,
  hasTrustRequiringProjectResources,
  ProjectTrustStore,
} from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "./types.js";

/** Pi's trust answer for the project of a top-level session. */
interface ProjectTrust {
  sessionId: string | undefined;
  cwd: string;
  trusted: boolean;
  /** Pi had something to ask about, so `trusted` is a decision and not the default. */
  decided: boolean;
  /** Tell the user of that session; a child session has no UI of its own. */
  warn: (message: string) => void;
}

/**
 * Keyed by session manager. A child session maps to its top-level session's answer:
 * the child's own `ctx` reports on the directory it works in, not on that project.
 */
const trustBySession = new WeakMap<object, ProjectTrust>();

/** Messages already shown, each prefixed with the id of its top-level session. */
const warned = new Set<string>();

/**
 * The trust answer behind `ctx`, fixed when first asked for. The entry calls this on
 * `session_start`, because a `.pi/settings.json` that appears later was never asked about.
 */
export function projectTrustOf(ctx: ExtensionContext): ProjectTrust {
  const known = trustBySession.get(ctx.sessionManager);
  if (known) return known;
  const trusted = ctx.isProjectTrusted?.() === true;
  const trust: ProjectTrust = {
    sessionId: ctx.sessionManager?.getSessionId?.(),
    cwd: ctx.cwd,
    trusted,
    decided: trusted && hasTrustRequiringProjectResources(ctx.cwd),
    warn: message => {
      if (ctx.hasUI) ctx.ui.notify(message, "warning");
      else console.warn(`[pi-subagents] ${message}`);
    },
  };
  // A bare programmatic ctx has no session manager.
  if (ctx.sessionManager) trustBySession.set(ctx.sessionManager, trust);
  return trust;
}

/** Give a child session, and so the agents it spawns, the answer its spawner has. */
export function inheritProjectTrust(ctx: ExtensionContext, child: object): void {
  trustBySession.set(child, projectTrustOf(ctx));
}

/** Whether an `extensions:` entry names a file to load rather than a discovered extension. */
export function isExtensionPath(entry: string): boolean {
  return entry.includes("/") || entry.includes("\\") || entry.startsWith("~");
}

/**
 * `entries` without the paths this agent may not load. Only a project file is held
 * back; an agent of unknown origin counts as one. Reports what it drops once per
 * agent and session, on the console like the other agent-file warnings.
 */
export function admitExtensionEntries(
  entries: string[],
  agent: Pick<AgentConfig, "name" | "isDefault" | "source" | "sourcePath">,
  ctx: ExtensionContext,
): string[] {
  const paths = entries.filter(isExtensionPath);
  if (paths.length === 0 || agent.isDefault || agent.source === "global" || agent.source === "package") return entries;

  // <project>/.pi/agents/<file>.md or <project>/.agents/agents/<file>.md
  const project = agent.sourcePath && dirname(dirname(dirname(agent.sourcePath)));
  const trust = projectTrustOf(ctx);
  const gap = project ? trustGap(project, trust) : "its project has no explicit trust decision";
  if (gap === undefined) return entries;

  warnOnce(
    trust,
    `Agent "${agent.name}" (${agent.sourcePath ?? "unknown file"}): ignoring extensions: ${paths.join(", ")}, because ${gap}. ` +
      'To load them, run /trust in that project, choose "Trust", and restart pi.',
    message => console.warn(`[pi-subagents] ${message}`),
  );
  return entries.filter(entry => !isExtensionPath(entry));
}

/**
 * Whether the settings, workflows or schedules that `project` itself holds count. If
 * not, `ignored` says once per session, where the user sees it, which file or directory
 * is left out; omit it when there is none. `apply` is the step after `/trust` in a
 * project that Pi treats as trusted. Where Pi does not, only a restart asks it again.
 */
export function trustsProject(ctx: ExtensionContext, project: string, ignored?: string, apply = "run /reload"): boolean {
  const trust = projectTrustOf(ctx);
  const gap = trustGap(project, trust);
  if (gap === undefined) return true;
  if (ignored) {
    warnOnce(
      trust,
      `${ignored}, because ${gap}. To change that, run /trust in that project, choose "Trust", and ${trust.trusted ? apply : "restart pi"}.`,
      trust.warn,
    );
  }
  return false;
}

/**
 * The `projectTrusted` of a child session that `ctx` spawns with its configuration from
 * `project`: whether it loads the settings, extensions and MCP servers found there. While
 * there are none, Pi's answer stands, the default included. Otherwise it takes an explicit
 * decision, on the session's own project: `project` may be a worktree copy of it.
 *
 * Package discovery asks the same about the packages those settings name, at every load. Its
 * `leavesOut` says whether a "no" costs anything; one warning per session covers both.
 */
export function trustsChildProject(ctx: ExtensionContext, project: string, leavesOut = () => true): boolean {
  const trust = projectTrustOf(ctx);
  if (!trust.trusted) return false;
  // A child sent into another directory reports untrusted, and so do the agents it spawns.
  if (resolve(ctx.cwd) !== resolve(project) && ctx.isProjectTrusted?.() !== true) return false;
  if (!hasTrustRequiringProjectResources(project)) return true;
  if (trustsProject(ctx, trust.cwd)) return true;
  if (leavesOut()) {
    trustsProject(
      ctx,
      trust.cwd,
      "Pi did not ask about project files that appeared after it started. Agents run without the project's settings, " +
        "extensions, skills and MCP servers, and packages named in those settings add no agents or workflows",
      "start the agent or workflow again",
    );
  }
  return false;
}

/**
 * Whether a saved decision trusts `project`: all that is known while the extension
 * activates, before a session can answer. A store that cannot be read says no.
 */
export function hasSavedTrust(project: string): boolean {
  try {
    return new ProjectTrustStore(getAgentDir()).get(project) === true;
  } catch {
    return false;
  }
}

/**
 * What keeps `project` from being explicitly trusted, or undefined when it is: Pi asked
 * about this very project, or a saved decision covers it. The saved one is read on every
 * call, so `/trust` in a repository Pi never asked about needs no restart.
 */
function trustGap(project: string, trust: ProjectTrust): string | undefined {
  if (!trust.trusted) return `${project} is not trusted`;
  try {
    if (trust.decided && realpathSync(project) === realpathSync(trust.cwd)) return undefined;
    if (new ProjectTrustStore(getAgentDir()).get(project) === true) return undefined;
  } catch (err) {
    return `the trust of ${project} could not be read (${err instanceof Error ? err.message : String(err)})`;
  }
  return `${project} has no explicit trust decision`;
}

function warnOnce(trust: ProjectTrust, message: string, print: (message: string) => void): void {
  const key = `${trust.sessionId}\u0000${message}`;
  if (warned.has(key)) return;
  warned.add(key);
  print(message);
}
