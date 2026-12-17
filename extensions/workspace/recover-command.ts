import { lstatSync } from "node:fs";
import { basename } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { discardRecovery, listRecoveries, restoreRecovery, type RecoveryInfo } from "./recovery.ts";
import { readRegistry, withRegistryLock, writeRegistryUnlocked, type WorkspaceEntry } from "./registry.ts";

async function restorePinned(cwd: string, id: string): Promise<string> {
	let reservation: WorkspaceEntry | undefined;
	const reserve = (create: (name: string) => Promise<string>) => withRegistryLock(cwd, async () => {
		const entries = await readRegistry(cwd);
		const taken = new Set(entries.map((entry) => entry.name.toLowerCase()));
		const base = `recovered-${id.slice(0, 12)}`;
		for (let n = 1; ; n++) {
			const name = n === 1 ? base : `${base}-${n}`;
			if (taken.has(name)) continue;
			let path: string;
			try {
				path = await create(name);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
				throw error;
			}
			const now = new Date().toISOString();
			reservation = { name, path, createdAt: now, lastAccessedAt: now, pinned: true, ttlMs: 0 };
			await writeRegistryUnlocked(cwd, [...entries, reservation]);
			return;
		}
	});
	try {
		return await restoreRecovery(cwd, id, reserve);
	} catch (error) {
		// Keep the pin if a concurrent writer touched the entry or prevented directory rollback.
		if (reservation) await withRegistryLock(cwd, async () => {
			const entries = await readRegistry(cwd);
			const stale = entries.find((entry) => isDeepStrictEqual(entry, reservation));
			if (stale && !lstatSync(stale.path, { throwIfNoEntry: false })) {
				await writeRegistryUnlocked(cwd, entries.filter((entry) => entry !== stale));
			}
		});
		throw error;
	}
}

function describeCopy(copy: RecoveryInfo): string {
	return `${copy.workspaceName}  ${copy.createdAt}  ${copy.sizeBytes} B  ${copy.id}`;
}

export async function handleRecoverCommand(args: string[], ctx: ExtensionCommandContext): Promise<void> {
	const { cwd, ui } = ctx;
	const prefix = args[0];
	if (args.length > 1 || (prefix !== undefined && !/^[a-f0-9]{1,64}$/.test(prefix))) {
		ui.notify("Use /workspace recover [id] with a full recovery ID or a unique prefix.", "warning");
		return;
	}
	let action = "list recovery copies";
	try {
		const copies = await listRecoveries(cwd);
		if (prefix) {
			const matches = copies.filter((copy) => copy.id.startsWith(prefix));
			if (matches.length !== 1) {
				ui.notify(matches.length ? "Ambiguous recovery ID. Enter a longer prefix." : "Recovery ID not found.", "warning");
				return;
			}
			action = "restore the recovery copy";
			const destination = await restorePinned(cwd, matches[0]!.id);
			ui.notify(`Restored files to pinned workspace "${basename(destination)}". The recovery copy is still available.`, "info");
			return;
		}
		if (!copies.length) {
			ui.notify("No recovery copies in this project.", "info");
			return;
		}
		const labels = copies.map(describeCopy);
		ui.notify(`${labels.join("\n")}\nUse /workspace recover <id> to restore a copy. A unique prefix also works.`, "info");
		if (!ctx.hasUI) return;
		const choice = await ui.select("Select a recovery copy to discard", ["Keep all copies", ...labels]);
		if (!choice) return;
		const selected = copies[labels.indexOf(choice)];
		if (!selected) return;
		if (!await ui.confirm("Permanently discard this recovery copy?", `${describeCopy(selected)}\nThis cannot be undone.`)) return;
		action = "discard the recovery copy";
		await discardRecovery(cwd, selected, (remove) => withRegistryLock(cwd, remove));
		ui.notify(`Discarded recovery copy ${selected.id}.`, "info");
	} catch {
		// Filesystem and registry errors can include private paths or snippets of file contents.
		ui.notify(`Could not ${action}. Check the workspace registry, recovery data and permissions.`, "error");
	}
}
