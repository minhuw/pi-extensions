import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureWorkspacesClosure } from "../policy.ts";
import { discardRecovery, listRecoveries, restoreRecovery, type RecoveryInfo } from "../recovery.ts";
import { binaryData, binaryName, filename, payload, seedRecovery } from "./support/recovery-fixture.ts";

let projectCwd: string;
let root: string;
let store: string;

beforeEach(async () => {
	projectCwd = await fs.mkdtemp(path.join(os.tmpdir(), "pi-workspace-recovery-"));
	root = await ensureWorkspacesClosure(projectCwd);
	store = path.join(root, ".recovery");
});

afterEach(async () => {
	vi.restoreAllMocks();
	await fs.rm(projectCwd, { recursive: true, force: true });
});

// The command tests exercise the registry lock and pinning around these operations.
function restore(id: string, name = "restored") {
	return restoreRecovery(projectCwd, id, async (create) => { await create(name); });
}

function discard(copy: RecoveryInfo) {
	return discardRecovery(projectCwd, copy, (remove) => remove());
}

describe("legacy workspace recovery", () => {
	it("lists only published copies and restores files and modes twice without the source", async () => {
		expect(await listRecoveries(projectCwd)).toEqual([]);
		await expect(fs.lstat(store)).rejects.toMatchObject({ code: "ENOENT" });
		const saved = await seedRecovery(root, "another");
		await fs.mkdir(path.join(store, ".tmp-unpublished"));
		expect(await listRecoveries(projectCwd)).toEqual([saved]);
		for (const name of ["first", "second"]) {
			const destination = await restore(saved.id, name);
			expect(destination).toBe(path.join(root, name));
			expect(await fs.readFile(path.join(destination, filename), "utf8")).toBe(payload);
			expect((await fs.stat(path.join(destination, filename))).mode & 0o777).toBe(0o600);
			expect((await fs.readFile(path.join(destination, binaryName))).equals(binaryData)).toBe(true);
			expect((await fs.stat(path.join(destination, binaryName))).mode & 0o777).toBe(0o751);
			expect((await fs.stat(path.join(destination, "z-empty"))).size).toBe(0);
		}
		expect(await listRecoveries(projectCwd)).toEqual([saved]);
	});

	it("discards only the selected copy and leaves the restored files intact", async () => {
		const one = await seedRecovery(root);
		const two = await seedRecovery(root, "another");
		const destination = await restore(one.id);
		await discard(one);
		expect(await fs.readdir(store)).toEqual([two.id]);
		await expect(discard(one)).rejects.toThrow();
		expect(await fs.readFile(path.join(destination, filename), "utf8")).toBe(payload);
	});

	it("refuses existing, empty, symlinked and racing destinations", async () => {
		const { id } = await seedRecovery(root);
		await restore(id, "experiment");
		await fs.mkdir(path.join(root, "empty"));
		await fs.symlink(path.join(root, "experiment"), path.join(root, "link"));
		for (const name of ["experiment", "empty", "link"]) await expect(restore(id, name)).rejects.toThrow();
		const results = await Promise.allSettled([restore(id, "race"), restore(id, "race")]);
		expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
		expect(await fs.readdir(path.join(root, "empty"))).toEqual([]);
		expect(await fs.readFile(path.join(root, "race", filename), "utf8")).toBe(payload);
		expect((await fs.lstat(path.join(root, "link"))).isSymbolicLink()).toBe(true);
	});
});

describe("recovery integrity and containment", () => {
	it("rejects unsafe, duplicate and unsorted manifest paths even when the ID matches", async () => {
		const saved = await seedRecovery(root);
		const dir = path.join(store, saved.id);
		const { workspaceName, createdAt, files: [file] } = JSON.parse(await fs.readFile(path.join(dir, "manifest.json"), "utf8"));
		const invalid = ["", ".", "../result", "sub/../file", "./file", "sub//file", "file/", "/tmp/result", "C:/temp", "x\\y", "a\0b", "\ud800", "bad\ufffd", ".git/config", "other/.GiT/config"];
		for (const paths of [...invalid.map((name) => [name]), [], [filename, filename], ["z", "a"]]) {
			const files = paths.map((path) => ({ ...file, path }));
			const id = createHash("sha256").update(JSON.stringify({ workspaceName, files })).digest("hex");
			await fs.writeFile(path.join(dir, "manifest.json"), JSON.stringify({ workspaceName, createdAt, files }));
			await fs.rename(dir, path.join(store, id));
			await expect(listRecoveries(projectCwd), JSON.stringify(paths)).rejects.toThrow(/invalid recovery manifest/i);
			await fs.rename(path.join(store, id), dir);
		}
	});

	it("rejects malformed IDs and reserved or escaping workspace names", async () => {
		const saved = await seedRecovery(root);
		for (const id of ["", "../experiment", `${saved.id}/..`, saved.id.toUpperCase(), `${saved.id}\n`, ".recovery"]) {
			await expect(discard({ ...saved, id })).rejects.toThrow(/id/i);
			await expect(restore(id)).rejects.toThrow(/id/i);
		}
		for (const name of ["../outside", ".recovery", "POLICY.JSON", "../experiment", "a/b", "a\\b", " x", "*", "x\0y"]) {
			await expect(restore(saved.id, name)).rejects.toThrow(/name/i);
		}
		expect(await fs.readdir(store)).toEqual([saved.id]);
	});

	it("refuses a different device on an intermediate recovery directory", async () => {
		const saved = await seedRecovery(root, "another");
		const nested = path.dirname(path.join(store, saved.id, "files", binaryName));
		const lstat = fs.lstat;
		vi.spyOn(fs, "lstat").mockImplementation(async (target, options) => {
			const stat = await lstat(target, options);
			if (target === nested && stat) Object.assign(stat, { dev: typeof stat.dev === "bigint" ? -1n : -1 });
			return stat;
		});
		await expect(restore(saved.id)).rejects.toThrow(/filesystem/i);
		await expect(discard(saved)).rejects.toThrow(/filesystem/i);
	});

	it("does not enter symlinked .pi, workspaces or recovery roots, or a shared recovery directory", async () => {
		const saved = await seedRecovery(root);
		await fs.chmod(store, 0o755);
		await expect(listRecoveries(projectCwd)).rejects.toThrow(/private/i);
		await fs.chmod(store, 0o700);
		for (const dir of [store, root, path.dirname(root)]) {
			await fs.rename(dir, `${dir}-real`);
			await fs.symlink(`${dir}-real`, dir);
			await expect(listRecoveries(projectCwd)).rejects.toThrow();
			await expect(restore(saved.id)).rejects.toThrow();
			await expect(discard(saved)).rejects.toThrow();
			await fs.unlink(dir);
			await fs.rename(`${dir}-real`, dir);
		}
		expect(await fs.readdir(store)).toEqual([saved.id]);
	});

	it.each(["missing", "missing manifest", "mode", "bytes", "link", "hard link", "fifo", "extra", "wrong id", "malformed", "manifest link", "files link"])(
		"refuses %s in a published copy without removing or replacing it", async (damage) => {
			const saved = await seedRecovery(root);
			const snapshot = path.join(store, saved.id);
			const file = path.join(snapshot, "files", filename);
			const manifest = path.join(snapshot, "manifest.json");
			const outside = path.join(projectCwd, filename);
			await fs.writeFile(outside, payload, { mode: 0o600 });
			switch (damage) {
				case "missing": await fs.unlink(file); break;
				case "missing manifest": await fs.unlink(manifest); break;
				case "mode": await fs.chmod(file, 0o644); break;
				case "bytes": await fs.writeFile(file, payload.toUpperCase()); break;
				case "link": await fs.unlink(file); await fs.symlink(outside, file); break;
				case "hard link": await fs.unlink(file); await fs.link(outside, file); break;
				case "fifo": await fs.unlink(file); execFileSync("mkfifo", [file]); break;
				case "extra": await fs.writeFile(path.join(snapshot, "files/unrelated"), "other"); break;
				case "wrong id": await fs.writeFile(manifest, (await fs.readFile(manifest, "utf8")).replace("experiment", "other")); break;
				case "malformed": await fs.writeFile(manifest, `{"${payload}":`); break;
				case "manifest link": {
					const other = path.join(projectCwd, "manifest.json");
					await fs.rename(manifest, other);
					await fs.symlink(other, manifest);
					break;
				}
				case "files link":
					await fs.rename(path.dirname(file), path.join(projectCwd, "files"));
					await fs.symlink(path.join(projectCwd, "files"), path.dirname(file));
					break;
			}
			await expect(restore(saved.id)).rejects.toThrow(/^((?!private-test-payload).)*$/);
			await expect(discard(saved)).rejects.toThrow();
			await expect(fs.lstat(path.join(root, "restored"))).rejects.toMatchObject({ code: "ENOENT" });
			expect(await fs.readdir(store)).toEqual([saved.id]);
			expect(await fs.readFile(outside, "utf8")).toBe(payload);
		},
	);

	it("stops if the workspaces root becomes a link while reading the manifest", async () => {
		const saved = await seedRecovery(root);
		const open = fs.open;
		const moved = `${root}-real`;
		vi.spyOn(fs, "open").mockImplementationOnce(async (file, flags, mode) => {
			const handle = await open(file, flags, mode);
			await fs.rename(root, moved);
			await fs.symlink(moved, root);
			return handle;
		});
		await expect(discard(saved)).rejects.toThrow(/changed/i);
		expect(await fs.readFile(path.join(moved, ".recovery", saved.id, "files", filename), "utf8")).toBe(payload);
	});

	it("rolls back if a verified file changes while reserving the restore destination", async () => {
		const saved = await seedRecovery(root);
		const file = path.join(store, saved.id, "files", filename);
		await expect(restoreRecovery(projectCwd, saved.id, async (create) => {
			await create("restored");
			await fs.writeFile(file, payload.toUpperCase());
		})).rejects.toThrow(/integrity/i);
		await expect(fs.lstat(path.join(root, "restored"))).rejects.toMatchObject({ code: "ENOENT" });
		expect(await fs.readFile(file, "utf8")).toBe(payload.toUpperCase());
	});

	it("rechecks a verified file before discarding it under the lock", async () => {
		const saved = await seedRecovery(root);
		const file = path.join(store, saved.id, "files", filename);
		await expect(discardRecovery(projectCwd, saved, async (remove) => {
			await fs.writeFile(file, "concurrent edit");
			await remove();
		})).rejects.toThrow(/changed/i);
		expect(await fs.readFile(file, "utf8")).toBe("concurrent edit");
		expect(await listRecoveries(projectCwd)).toEqual([saved]);
	});

	it.each([false, true])("handles interrupted restore with concurrent edits = %s", async (edited) => {
		const saved = await seedRecovery(root, "another");
		const destination = path.join(root, "restored");
		const open = fs.open;
		vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
			if (file === path.join(destination, binaryName)) {
				if (edited) await fs.writeFile(path.join(destination, filename), "concurrent edit");
				throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
			}
			return open(file, flags, mode);
		});
		await expect(restore(saved.id)).rejects.toThrow();
		if (edited) expect(await fs.readFile(path.join(destination, filename), "utf8")).toBe("concurrent edit");
		else await expect(fs.lstat(destination)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await restore(saved.id, "retry")).toBe(path.join(root, "retry"));
	});
});
