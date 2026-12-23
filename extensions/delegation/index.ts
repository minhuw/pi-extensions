import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerBoard } from "./board.ts";
import { registerCoach } from "./coach.ts";
import { registerSwarm } from "./swarm.ts";

/** Swarm and Foreman share a board and a coach for context, stalled agents and blocked cards. */
export default function delegationExtension(pi: ExtensionAPI): void {
	const isDelegating = registerSwarm(pi);
	// Restore the board before the coach seeds known blockers on session_start and session_tree.
	registerBoard(pi, isDelegating);
	registerCoach(pi, isDelegating);
}
