// Any indentation opens a fence, so fences nested in list items are caught too.
const FENCE = /^\s*(`{3,}|~{3,})(.*)$/;

/**
 * Marks lines inside fenced code blocks, delimiters included. A fence closes on the same character repeated at least
 * as often as the opener; an unclosed fence runs to the end, and `unclosed` names its opener.
 */
export function fences(lines: readonly string[]): { fenced: boolean[]; unclosed?: { n: number; marker: string } } {
	const fenced: boolean[] = [];
	let open: { n: number; marker: string } | undefined;
	for (const [i, line] of lines.entries()) {
		const fence = FENCE.exec(line);
		if (open) {
			fenced.push(true);
			if (fence && fence[1][0] === open.marker[0] && fence[1].length >= open.marker.length && !fence[2].trim()) open = undefined;
		} else if (fence && !(fence[1][0] === "`" && fence[2].includes("`"))) {
			fenced.push(true);
			open = { n: i + 1, marker: fence[1] };
		} else fenced.push(false);
	}
	return { fenced, unclosed: open };
}

export function stripBom(text: string): string {
	return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

/** `AC-<n>` without leading zeros, or undefined when `text` is not a criterion id. */
export function criterionId(text: string): string | undefined {
	const match = /^AC-(\d+)$/i.exec(text.trim());
	return match ? `AC-${match[1].replace(/^0+(?=\d)/, "")}` : undefined;
}

/** Splits a Markdown table row on unescaped pipes outside code spans; `\|` becomes a literal pipe inside a cell. */
export function splitTableRow(line: string): string[] {
	const row = line.trim();
	// A backtick run can open a span only if another run of exactly that length can close it.
	const lastRun = new Map<string, number>();
	for (const run of row.matchAll(/`+/g)) lastRun.set(run[0], run.index);

	const cells: string[] = [];
	let delimiter = "";
	let start = 0;
	for (const match of row.matchAll(/`+|\|/g)) {
		const token = match[0];
		if (token === "|") {
			if (delimiter || row[match.index - 1] === "\\") continue;
			cells.push(row.slice(start, match.index));
			start = match.index + 1;
		} else if (token === delimiter) delimiter = "";
		else if (!delimiter && lastRun.get(token) !== match.index) delimiter = token;
	}
	cells.push(row.slice(start));
	if (row.startsWith("|")) cells.shift();
	if (row.endsWith("|") && !row.endsWith("\\|")) cells.pop();
	return cells.map((value) => value.trim().replaceAll("\\|", "|"));
}
