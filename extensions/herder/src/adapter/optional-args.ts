import { Type, type Static, type TSchema } from "typebox";

const blank = (value: unknown) => typeof value === "string" && !value.trim();

/**
 * For `prepareArguments`: a copy of `raw` without the optional fields a model filled with "", [""], [] or, for a number, 0 to leave them out.
 * Anything else passes through for validation to judge; `raw` is the call in the transcript and is never modified.
 */
export function omitBlankOptionals<T extends TSchema>(schema: T, raw: unknown): Static<T> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw as Static<T>;
	// TypeBox leaves `required` out when every field is optional.
	const { properties, required = [] } = schema as unknown as { properties: Record<string, TSchema>; required?: string[] };
	const args: Record<string, unknown> = { ...raw };
	for (const [key, value] of Object.entries(args)) {
		if (required.includes(key)) continue;
		if (blank(value)) delete args[key];
		// Free-form JSON, such as a script's args: an empty list and its items are the caller's data.
		else if (Type.IsUnknown(properties[key])) continue;
		// Elsewhere 0 has a meaning: validation coerces it to false for a boolean.
		else if (value === 0 && (Type.IsNumber(properties[key]) || Type.IsInteger(properties[key]))) delete args[key];
		else if (Array.isArray(value)) {
			const kept = value.filter((item) => !blank(item));
			if (kept.length) args[key] = kept;
			else delete args[key];
		}
	}
	return args as Static<T>;
}
