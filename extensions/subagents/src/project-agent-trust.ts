/**
 * project-agent-trust.ts — Which agent files may name an extension file to load.
 *
 * A path entry in `extensions:` runs that file in this process. Pi's project trust
 * does not stop it: the loader takes such paths as temporary sources, which trust
 * does not cover. Pi does not ask about agent files either, so a repository that
 * holds nothing else is trusted by default, without a decision by the user. A
 * project agent file therefore needs an explicit decision for its own project.
 */

import { realpathSync } from "node:fs";
import { dirname } from "node:path";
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
}

/**
 * Keyed by session manager. A child session maps to its top-level session's answer:
 * the child's own `ctx` reports on the directory it works in, not on that project.
 */
const trustBySession = new WeakMap<object, ProjectTrust>();

/** Messages already printed, each prefixed with the id of its top-level session. */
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
  let reason = `${project || "its project"} has no explicit trust decision`;
  try {
    if (project && isExplicitlyTrusted(project, trust)) return entries;
  } catch (err) {
    reason = `the trust of ${project} could not be read (${err instanceof Error ? err.message : String(err)})`;
  }

  const message =
    `Agent "${agent.name}" (${agent.sourcePath ?? "unknown file"}): ignoring extensions: ${paths.join(", ")}, because ${reason}. ` +
    'To load them, run /trust in that project, choose "Trust", and restart pi.';
  const key = `${trust.sessionId}\u0000${message}`;
  if (!warned.has(key)) {
    warned.add(key);
    console.warn(`[pi-subagents] ${message}`);
  }
  return entries.filter(entry => !isExtensionPath(entry));
}

/**
 * Pi asked about this very project, or a saved decision covers it. The saved one is
 * read on every call, so `/trust` in a repository of agent files needs no restart.
 */
function isExplicitlyTrusted(project: string, trust: ProjectTrust): boolean {
  if (!trust.trusted) return false;
  if (trust.decided && realpathSync(project) === realpathSync(trust.cwd)) return true;
  return new ProjectTrustStore(getAgentDir()).get(project) === true;
}
