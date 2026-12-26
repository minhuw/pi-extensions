export interface Activity {
	id: string;
	label: string;
	kind?: "agent" | "workflow" | "step";
	state?: "running" | "waiting";
	startedAt?: number;
	model?: string;
	progress?: { completed: number; total: number };
}

const text = (value: unknown, max: number): value is string =>
	typeof value === "string" && value.trim().length > 0 && value.length <= max && !/[\x00-\x1f\x7f-\x9f]/.test(value);
const timestamp = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

// Read data properties only: malformed extension messages must not execute getters.
function data(value: unknown, key: string): unknown {
	if (!value || typeof value !== "object") return undefined;
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

function parseActivity(value: unknown): Activity | undefined {
	const id = data(value, "id"), label = data(value, "label");
	if (!text(id, 160) || !text(label, 240)) return;
	const row: Activity = { id, label };
	const kind = data(value, "kind"), state = data(value, "state"), startedAt = data(value, "startedAt"), model = data(value, "model"), progress = data(value, "progress");
	if (kind !== undefined) {
		if (kind !== "agent" && kind !== "workflow" && kind !== "step") return;
		row.kind = kind;
	}
	if (state !== undefined) {
		if (state !== "running" && state !== "waiting") return;
		row.state = state;
	}
	if (startedAt !== undefined) {
		if (!timestamp(startedAt)) return;
		row.startedAt = startedAt;
	}
	if (model !== undefined) {
		if (!text(model, 240)) return;
		row.model = model;
	}
	if (progress !== undefined) {
		const completed = data(progress, "completed"), total = data(progress, "total");
		if (!timestamp(completed) || !timestamp(total) || total < 1 || completed > total) return;
		row.progress = { completed, total };
	}
	return row;
}

/** Bounded source snapshots; rejected updates leave the previous snapshot intact. */
export interface Snapshot { source: string; activities: Activity[] }
const MAX_SOURCES = 64;
const MAX_ACTIVITIES = 128;
const MAX_TOTAL = 1024;
export function parseSnapshot(value: unknown): Snapshot | undefined {
	try {
		const source = data(value, "source");
		const rows = data(value, "activities");
		// A colon-free source makes the managed protocol's source:id namespace unambiguous.
		if (!text(source, 64) || !/^[a-zA-Z0-9_.-]+$/.test(source) || !Array.isArray(rows) || rows.length > MAX_ACTIVITIES) return;
		const activities: Activity[] = [];
		const seen = new Set<string>();
		for (let i = 0; i < rows.length; i++) {
			const row = parseActivity(data(rows, String(i)));
			if (!row || seen.has(row.id)) return;
			seen.add(row.id);
			activities.push(row);
		}
		return { source, activities };
	} catch { return undefined; }
}

export class Activities {
	private sources = new Map<string, Map<string, Activity>>();
	get size(): number {
		let size = 0;
		for (const source of this.sources.values()) size += source.size;
		return size;
	}
	update(value: unknown): boolean {
		const snapshot = parseSnapshot(value);
		if (!snapshot) return false;
		const previous = this.sources.get(snapshot.source);
		if (!previous && snapshot.activities.length && this.sources.size >= MAX_SOURCES) return false;
		if (this.size - (previous?.size ?? 0) + snapshot.activities.length > MAX_TOTAL) return false;
		if ((previous?.size ?? 0) === snapshot.activities.length && snapshot.activities.every(row => JSON.stringify(previous?.get(row.id)) === JSON.stringify(row))) return false;
		if (snapshot.activities.length) this.sources.set(snapshot.source, new Map(snapshot.activities.map(row => [row.id, row])));
		else this.sources.delete(snapshot.source);
		return true;
	}
	entries(): Array<Activity & { source: string; key: string }> {
		return [...this.sources].flatMap(([source, rows]) => [...rows.values()].map(row => ({ ...row, source, key: `pi-extensions:${source}:${row.id}` })));
	}
	clear(): void { this.sources.clear(); }
}
