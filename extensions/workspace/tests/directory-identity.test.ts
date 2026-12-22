import { expect, it } from "vitest";
import { assertNoMovedHold } from "../holds.ts";
import type { WorkspaceEntry } from "../registry.ts";
import { sameDirectory } from "../sandbox-grants.ts";

it.each([
	["an unchanged directory", "1:2:300", "1:2:300", true],
	["a birthtime moved back", "1:2:300", "1:2:200", true],
	["a birthtime moved back to fewer digits", "1:2:1000", "1:2:999", true],
	["a birthtime moved before the epoch", "1:2:300", "1:2:-1", true],
	["a reused inode created later", "1:2:300", "1:2:301", false],
	["a reused inode created one nanosecond later", "1:2:1766400000000000000", "1:2:1766400000000000001", false],
	["a reused inode with more birthtime digits", "1:2:999", "1:2:1000", false],
	["another inode", "1:2:300", "1:3:200", false],
	["another device", "1:2:300", "2:2:200", false],
	["no record", undefined, "1:2:300", false],
	["a missing directory", "1:2:300", undefined, false],
	["a malformed record", "invalid", "invalid", false],
])("compares a recorded identity with %s", (_name, recorded, current, same) => {
	expect(sameDirectory(recorded, current)).toBe(same);
});

it("finds a held directory under another name after its birthtime moved back, but not on a reused inode", () => {
	const held = { name: "held", directoryId: "1:2:300", holds: [{ id: "launch", hostPid: process.pid }] } as WorkspaceEntry;
	for (const current of ["1:2:300", "1:2:200"]) {
		expect(() => assertNoMovedHold([held], "moved", current)).toThrow(/another name/);
		expect(() => assertNoMovedHold([held], "held", current)).not.toThrow();
	}
	expect(() => assertNoMovedHold([held], "moved", "1:2:301")).not.toThrow();
});
