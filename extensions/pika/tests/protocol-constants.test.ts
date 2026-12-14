import { expect, it } from "vitest";
import { CHILD_SESSION_HOOKS, hasSessionLink, SESSION_LINK_TYPE } from "../protocol-constants.ts";

it("keeps the protocol string and symbol values", () => {
	expect(SESSION_LINK_TYPE).toBe("pi-extensions.session-link");
	expect(CHILD_SESSION_HOOKS).toBe(Symbol.for("pi-extensions.child-session-hooks"));
});

it("detects a session-link custom entry", () => {
	expect(hasSessionLink([])).toBe(false);
	expect(hasSessionLink([{ type: "message" }])).toBe(false);
	expect(hasSessionLink([{ type: "custom", customType: "other" }])).toBe(false);
	expect(hasSessionLink([{ type: "custom", customType: SESSION_LINK_TYPE }])).toBe(true);
});
