import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Registry on `globalThis` of extension factories appended to every child session. */
export const CHILD_SESSION_HOOKS = Symbol.for("pi-extensions.child-session-hooks");
/** Custom entry linking a child session to its parent. */
export const SESSION_LINK_TYPE = "pi-extensions.session-link";

export interface ChildSessionHook {
	name: string;
	extensionFactory: (pi: ExtensionAPI) => void;
}

/** Whether any session entry links this session to a parent. */
export function hasSessionLink(entries: readonly { type: string; customType?: string }[]): boolean {
	return entries.some((entry) => entry.type === "custom" && entry.customType === SESSION_LINK_TYPE);
}
