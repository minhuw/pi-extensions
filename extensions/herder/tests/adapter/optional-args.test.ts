import { type JsonObject, validateToolArguments } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { omitBlankOptionals } from "../../src/adapter/optional-args.ts";

const parameters = Type.Object({
	count: Type.Integer(),
	write: Type.Optional(Type.Boolean()),
	timeoutMs: Type.Optional(Type.Integer({ minimum: 1 })),
	ratio: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
	runId: Type.Optional(Type.String({ pattern: "^run-" })),
	args: Type.Optional(Type.Unknown()),
});
const prepare = (raw: Record<string, unknown>) => omitBlankOptionals(parameters, { count: 0, ...raw });
/** The arguments a tool receives: prepared, then validated and coerced by Pi. */
const validate = (raw: Record<string, unknown>) =>
	validateToolArguments({ name: "tool", description: "", parameters }, { type: "toolCall", id: "call", name: "tool", arguments: prepare(raw) as JsonObject });

describe("omitBlankOptionals", () => {
	it("drops 0 for an optional integer or number, and keeps a required one", () => {
		expect(prepare({ timeoutMs: 0, ratio: 0 })).toStrictEqual({ count: 0 });
		expect(validate({ timeoutMs: 0, ratio: 0 })).toStrictEqual({ count: 0 });
	});

	it("keeps 0 for a boolean, which validation coerces to false", () => {
		expect(prepare({ write: 0 })).toStrictEqual({ count: 0, write: 0 });
		expect(validate({ write: 0 })).toStrictEqual({ count: 0, write: false });
	});

	it("keeps 0 for a string, which validation judges", () => {
		expect(prepare({ runId: 0 })).toStrictEqual({ count: 0, runId: 0 });
		expect(() => validate({ runId: 0 })).toThrow(/Validation failed for tool "tool":\n {2}- runId: /);
	});

	it("keeps 0 for a free-form field and for one the schema does not declare", () => {
		expect(prepare({ args: 0, other: 0 })).toStrictEqual({ count: 0, args: 0, other: 0 });
		expect(validate({ args: 0 })).toStrictEqual({ count: 0, args: 0 });
	});

	it("drops a blank string whatever the field's type", () => {
		expect(prepare({ write: "", timeoutMs: " ", runId: "", args: "" })).toStrictEqual({ count: 0 });
	});
});
