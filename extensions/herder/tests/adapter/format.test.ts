import { describe, expect, it } from "vitest";
import { describeDelivery, describeStep } from "../../src/adapter/format.ts";
import type { DeliveryOutcome } from "../../src/adapter/runtime.ts";
import type { StepResult } from "../../src/types.ts";

describe("describeStep", () => {
	const result: StepResult = { status: "ok", key: "review-0", reused: false, text: "looks fine" };

	it("prints a warning on its own line before the text", () => {
		expect(describeStep({ ...result, warning: "the changes were discarded." })).toBe("Step review-0: ok\nWarning: the changes were discarded.\nText:\nlooks fine");
	});

	it("prints no warning line without one", () => {
		expect(describeStep(result)).toBe("Step review-0: ok\nText:\nlooks fine");
	});
});

describe("describeDelivery", () => {
	const outcome: DeliveryOutcome = { status: "delivered", mode: "series", target: "main", tip: "d".repeat(40), commits: ["d".repeat(40)] };
	const delivered = `Delivered (series) to main at ${"d".repeat(12)}, 1 commit(s).`;

	it("prints a cleanup warning of a delivered run and names the command that finishes the cleanup", () => {
		expect(describeDelivery({ ...outcome, warning: "cleanup failed: refs are busy" })).toBe(`${delivered}\nWarning: cleanup failed: refs are busy; /herder clean removes what remains.`);
	});

	it("prints no warning line without one", () => {
		expect(describeDelivery(outcome)).toBe(delivered);
	});
});
