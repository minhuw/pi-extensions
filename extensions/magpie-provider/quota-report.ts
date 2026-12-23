import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { MagpieModel } from "./model-aliases.ts";
import {
	fetchMagpieQuotaAccounts, fetchMagpieQuotaCards, magpieConnection, magpieProviderConnection, providerFor, QuotaLookupError,
	quotaModelRoute, quotaWindowReading, validQuotaId,
} from "./quota.ts";

export interface QuotaReport { fetchedAt: number; groups: QuotaGroup[] }
export interface QuotaGroup {
	provider: string;
	models: string[];
	selected?: boolean;
	note?: string;
	cards: { label: string; windows: QuotaWindow[] }[];
}
export interface QuotaWindow { label: string; remaining?: number; resetsAt?: number; credits?: boolean }

// Window names can be user-supplied. Only render local names for known periods and model families.
const periods = new Map([
	["5h", "5 hours"], ["5hour", "5 hours"], ["5hours", "5 hours"], ["fivehour", "5 hours"],
	["daily", "Daily"], ["1day", "Daily"], ["24hours", "Daily"], ["24h", "Daily"],
	["week", "Weekly"], ["weekly", "Weekly"], ["7d", "Weekly"], ["7days", "Weekly"], ["sevenday", "Weekly"],
	["month", "Monthly"], ["monthly", "Monthly"], ["allowance", "Allowance"], ["spendinglimit", "Spending limit"],
]);
const families = ["Opus", "Sonnet", "Haiku", "Claude", "GPT", "Gemini", "Claude & GPT", "All models"];
function nameKey(value: unknown): string {
	return typeof value === "string" && value.length <= 64 ? value.toLowerCase().replace(/[ _·()-]/g, "") : "";
}
function windowLabel(value: unknown, index: number): string {
	const fallback = `Window ${index + 1}`;
	if (!value || typeof value !== "object") return fallback;
	const { name, pool, group } = value as Record<string, unknown>;
	if (group) return fallback;
	const key = nameKey(name);
	const period = periods.get(key);
	for (const family of families) {
		const part = nameKey(family);
		if (key === part) return family;
		if (period && nameKey(pool) === part) return `${family} · ${period}`;
		const other = key.startsWith(part) ? key.slice(part.length) : key.endsWith(part) ? key.slice(0, -part.length) : "";
		const duration = periods.get(other);
		if (duration) return `${family} · ${duration}`;
	}
	return period ?? fallback;
}

function reportWindow(raw: unknown, index: number, now: number): QuotaWindow | undefined {
	const reading = quotaWindowReading(raw, now);
	if (!reading) return undefined;
	const label = windowLabel(raw, index);
	const window: QuotaWindow = { label };
	if (reading.unlimited) window.label = `${label} · Unlimited`;
	else window.remaining = reading.remaining ?? 100 - reading.used!;
	if (reading.resetsAt !== undefined) window.resetsAt = reading.resetsAt;
	if (reading.credits) window.credits = true;
	return window;
}

function displayProvider(id: string): boolean {
	return validQuotaId(id) && !/[:@]|^(?:auto|group)(?:\/|$)/.test(id);
}

type Snapshot = Awaited<ReturnType<typeof fetchMagpieQuotaCards>>;
type AccountIndex = Awaited<ReturnType<typeof fetchMagpieQuotaAccounts>>;
type DisplayCard = QuotaGroup["cards"][number];
interface ProviderData {
	models: Map<string, boolean>; // true only for a direct route with matching owned_by
	selected?: string;
	pinned: boolean;
	unverified: Set<DisplayCard>;
	assigned: Set<string>;
}

function displayCard(card: Snapshot["cards"][number], index: number, now: number): DisplayCard {
	const kind = card.kind === "plan" ? "Plan" : "Subscription";
	let label = `${kind} ${index + 1}${card.info}`;
	const windows: QuotaWindow[] = [];
	for (const [position, raw] of card.windows.entries()) {
		const window = reportWindow(raw, position, now);
		if (window) windows.push(window);
	}
	if (windows.length < card.windows.length) label += windows.length ? " · other windows unavailable" : " · no current reading";
	return { label, windows };
}

function buildReport(catalog: MagpieModel[], selected: string | undefined, { cards, providers, fetchedAt }: Snapshot,
	accounts: AccountIndex | undefined): QuotaReport {
	const data = new Map<string | undefined, ProviderData>();
	function dataFor(provider?: string): ProviderData {
		let entry = data.get(provider);
		if (!entry) {
			entry = { models: new Map(), pinned: false, unverified: new Set(), assigned: new Set() };
			data.set(provider, entry);
		}
		return entry;
	}
	for (const model of catalog) {
		const route = quotaModelRoute(model);
		// Keep @ parameters such as @500k but withhold addresses and unsupported identifiers.
		if (!validQuotaId(route.id) || /@[^/]*\./.test(route.id)) continue;
		const provider = route.concrete ? providerFor(route.id, providers) : undefined;
		if (provider && !displayProvider(provider)) continue;
		const entry = dataFor(provider);
		const id = provider ? route.id.slice(provider.length + 1) : route.id;
		const owned = provider !== undefined && model.magpieRoute?.owner === provider && model.magpieRoute.canonicalId === route.id;
		entry.models.set(id, owned && entry.models.get(id) !== false);
		if (model.id === selected) entry.selected = id;
	}

	const now = Date.now(); // A reset may have passed during the optional accounts request.
	const byPin = new Map<string, DisplayCard | undefined>();
	for (const card of cards) {
		if (!displayProvider(card.provider)) continue;
		const entry = dataFor(card.provider);
		if (card.pin) entry.pinned = true;
		if (card.pin && accounts?.get(card.pin)?.on === false) continue;
		const display = displayCard(card, entry.unverified.size, now);
		entry.unverified.add(display);
		if (card.pin) byPin.set(card.pin, byPin.has(card.pin) ? undefined : display);
	}

	const groups: QuotaGroup[] = [];
	function add(provider: string | undefined, entry: ProviderData, models: string[], cards: DisplayCard[], note: string) {
		const group: QuotaGroup = { provider: provider ?? "Unassigned", models: models.sort(), cards, note };
		if (entry.selected && models.includes(entry.selected)) group.selected = true;
		groups.push(group);
	}
	// One group per active account. A model served by two accounts appears twice, with independent readings.
	for (const [pin, account] of accounts ?? []) {
		if (!account?.on) continue;
		const entry = data.get(account.provider);
		if (!entry?.pinned) continue;
		const models = [...new Set(account.models.filter(id => entry.models.get(id)))];
		if (!models.length) continue;
		const card = byPin.get(pin);
		if (card) entry.unverified.delete(card);
		for (const id of models) entry.assigned.add(id);
		add(account.provider, entry, models, card ? [card] : [], card
			? "Account quota shared across models. Individual windows may apply to different models."
			: "Quota unknown. No unique reading for this active account.");
	}
	for (const [provider, entry] of data) {
		const models = [...entry.models.keys()].filter(id => !entry.assigned.has(id));
		const fallback = [...entry.unverified];
		if (fallback.length) {
			// If membership was checked, keep unmatched cards separate even from the provider's unmatched models.
			const checked = accounts && entry.pinned;
			const reason = !catalog.length ? " Run /magpie-refresh for the model catalog." : entry.pinned && !accounts ? " Account lookup unavailable." : "";
			add(provider, entry, checked ? [] : models, fallback, `Provider-level only. Model applicability unknown.${reason}`);
			if (!checked) continue;
		}
		if (models.length) add(provider, entry, models, [], provider ? "Quota unknown. No verified account reading."
			: "Quota unknown for automatic, group and unmatched routes.");
	}
	return { fetchedAt, groups: groups.sort((a, b) => Number(!!b.selected) - Number(!!a.selected) || a.provider.localeCompare(b.provider)) };
}

/** One explicitly requested snapshot. The registered catalog is local, even for non-Magpie sessions. */
export async function loadQuotaReport(ctx: ExtensionContext, signal: AbortSignal): Promise<QuotaReport> {
	const cancel = ctx.signal ? AbortSignal.any([ctx.signal, signal]) : signal;
	try {
		cancel.throwIfAborted();
		const catalog = ctx.modelRegistry.getAll().filter(model => model.provider === "magpie") as MagpieModel[];
		const selected = ctx.model?.provider === "magpie" ? ctx.model.id : undefined;
		const connection = catalog.length ? await magpieConnection(ctx, catalog[0], cancel) : await magpieProviderConnection(ctx, cancel);
		const snapshot = await fetchMagpieQuotaCards(connection, cancel);
		let accounts: AccountIndex | undefined;
		if (snapshot.cards.some(card => card.pin)) {
			try { accounts = await fetchMagpieQuotaAccounts(connection, cancel); }
			catch (error) {
				// Earlier gateways may lack account listings. Preserve the explicitly provider-level snapshot.
				if (cancel.aborted || !(error instanceof QuotaLookupError)) throw error;
			}
		}
		cancel.throwIfAborted();
		return buildReport(catalog, selected, snapshot, accounts);
	} catch (error) {
		if (cancel.aborted) throw new QuotaLookupError("Magpie quota lookup cancelled.");
		if (error instanceof QuotaLookupError) throw error;
		throw new QuotaLookupError("Magpie quota lookup failed. Check /login magpie and run /magpie-refresh.");
	}
}
