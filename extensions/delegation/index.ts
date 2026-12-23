import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerArena } from "./arena.ts";
import { registerBoard } from "./board.ts";
import { registerCoach } from "./coach.ts";
import { registerSwarm } from "./swarm.ts";

/** Swarm and Foreman share a board and a coach for context, stalled agents and blocked cards. */
export default function delegationExtension(pi: ExtensionAPI): void {
	// Swarm must claim the session first. Commands read the live counts only when invoked.
	const isDelegating = registerSwarm(pi, ctx => arenaActivity(ctx));
	const arenaActivity = registerArena(pi);
	// Restore the board before the coach seeds known blockers on session_start and session_tree.
	registerBoard(pi, isDelegating);
	registerCoach(pi, isDelegating);
}
