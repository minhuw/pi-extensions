import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureWorkspacesClosure } from "../policy.ts";
import { discardRecovery, listRecoveries, restoreRecovery, saveRecovery, verifyRecovery } from "../recovery.ts";

let projectCwd: string;
let root: string;
let source: string;
let store: string;
const head = "abcdef0123".repeat(4);
const secret = "TEST_ONLY_KEY=fixture-value\n";

function input(paths = [".env"]) {
	return { projectCwd, workspaceName: "experiment", paths, head };
}

beforeEach(async () => {
	projectCwd = await fs.mkdtemp(path.join(os.tmpdir(), "pi-workspace-recovery-"));
	root = await ensureWorkspacesClosure(projectCwd);
	source = path.join(root, "experiment");
	store = path.join(root, ".recovery");
	await fs.mkdir(source);
	await fs.writeFile(path.join(source, ".env"), secret, { mode: 0o600 });
});

afterEach(async () => {
	vi.restoreAllMocks();
	await fs.rm(projectCwd, { recursive: true, force: true });
});

describe("local workspace recovery", () => {
	it("lists only published summaries and restores selected files twice without needing the source", async () => {
		expect(await listRecoveries(projectCwd)).toEqual([]);
		await expect(fs.lstat(store)).rejects.toMatchObject({ code: "ENOENT" });
		const files = new Map([
			[".env", Buffer.from(secret)],
			["output with spaces/result\n.bin", Buffer.from([0, 255, 127, 0, 30])],
			["other/result\n.bin", Buffer.alloc(512 * 1024 + 1, 223)],
			["empty", Buffer.alloc(0)],
		]);
		for (const [name, data] of files) {
			const file = path.join(source, name);
			await fs.mkdir(path.dirname(file), { recursive: true });
			await fs.writeFile(file, data);
			await fs.chmod(file, name === ".env" ? 0o600 : 0o751);
		}
		await fs.writeFile(path.join(source, "unselected"), "leave here");
		const saved = await saveRecovery(input([...files.keys()]));
		expect(saved).toEqual({
			id: expect.stringMatching(/^[a-f0-9]{64}$/), workspaceName: "experiment", createdAt: expect.any(String),
			sizeBytes: [...files.values()].reduce((n, data) => n + data.length, 0),
		});
		expect(await listRecoveries(projectCwd)).toEqual([saved]);
		const snapshot = path.join(store, saved.id);
		expect((await fs.stat(store)).mode & 0o777).toBe(0o700);
		expect((await fs.readdir(snapshot)).sort()).toEqual(["files", "manifest.json"]);
		const metadata = await fs.readFile(path.join(snapshot, "manifest.json"), "utf8");
		expect(metadata).not.toContain(projectCwd);
		expect(metadata).not.toContain("fixture-value");
		expect(JSON.parse(metadata).head).toBe(head);
		expect(await fs.readFile(path.join(source, "unselected"), "utf8")).toBe("leave here");
		await fs.rename(source, path.join(root, "moved"));
		for (const name of ["first", "second"]) {
			const destination = await restoreRecovery(projectCwd, saved.id, name);
			expect(destination).toBe(path.join(root, name));
			for (const [file, data] of files) {
				expect((await fs.readFile(path.join(destination, file))).equals(data)).toBe(true);
				expect((await fs.stat(path.join(destination, file))).mode & 0o777).toBe(file === ".env" ? 0o600 : 0o751);
			}
			await expect(fs.stat(path.join(destination, "unselected"))).rejects.toMatchObject({ code: "ENOENT" });
		}
		expect(await listRecoveries(projectCwd)).toEqual([saved]);
	});

	it("reuses a verified copy across retries and path order, even for concurrent saves", async () => {
		await fs.writeFile(path.join(source, "two"), "2");
		const request = input(["two", ".env"]);
		const [one, two] = await Promise.all([saveRecovery(request), saveRecovery(input([".env", "two"]))]);
		expect(one).toEqual(two);
		await verifyRecovery(one.id, request);
		const mkdir = vi.spyOn(fs, "mkdir");
		expect(await saveRecovery(request)).toEqual(one);
		expect(mkdir.mock.calls.some(([dir]) => path.dirname(String(dir)) === store)).toBe(false);
		expect(await fs.readdir(store)).toEqual([one.id]);
	});

	it("requires a fresh matching path set, HEAD, workspace, mode and bytes before removal", async () => {
		const { id } = await saveRecovery(input());
		await fs.writeFile(path.join(source, "new"), "new");
		await expect(verifyRecovery(id, input(["new", ".env"]))).rejects.toThrow();
		await expect(verifyRecovery(id, { ...input(), head: undefined })).rejects.toThrow();
		await fs.cp(source, path.join(root, "another"), { recursive: true });
		await expect(verifyRecovery(id, { ...input(), workspaceName: "another" })).rejects.toThrow();
		const file = path.join(source, ".env");
		await fs.chmod(file, 0o644);
		await expect(verifyRecovery(id, input())).rejects.toThrow();
		await fs.chmod(file, 0o600);
		await fs.writeFile(file, secret.toLowerCase());
		await expect(verifyRecovery(id, input())).rejects.toThrow();
		const changed = await saveRecovery(input());
		expect(changed.id).not.toBe(id);
		await fs.unlink(file);
		await expect(verifyRecovery(changed.id, input())).rejects.toThrow();
		expect(await fs.readFile(path.join(store, id, "files/.env"), "utf8")).toBe(secret);
	});

	it("discards only the explicitly selected valid copy and leaves restored files and source intact", async () => {
		const one = await saveRecovery({ ...input(), head: undefined });
		const two = await saveRecovery(input());
		const destination = await restoreRecovery(projectCwd, one.id, "restored");
		await discardRecovery(projectCwd, one.id);
		expect(await fs.readdir(store)).toEqual([two.id]);
		await expect(discardRecovery(projectCwd, one.id)).rejects.toThrow();
		for (const base of [source, destination]) expect(await fs.readFile(path.join(base, ".env"), "utf8")).toBe(secret);
	});

	it("refuses existing, empty, symlinked and racing destinations", async () => {
		const { id } = await saveRecovery(input());
		await fs.mkdir(path.join(root, "empty"));
		await fs.symlink(source, path.join(root, "link"));
		for (const name of ["experiment", "empty", "link"]) {
			await expect(restoreRecovery(projectCwd, id, name)).rejects.toThrow();
		}
		const results = await Promise.allSettled([restoreRecovery(projectCwd, id, "race"), restoreRecovery(projectCwd, id, "race")]);
		expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
		expect(await fs.readdir(path.join(root, "empty"))).toEqual([]);
		expect(await fs.readFile(path.join(root, "race/.env"), "utf8")).toBe(secret);
		expect((await fs.lstat(path.join(root, "link"))).isSymbolicLink()).toBe(true);
	});
});

describe("recovery integrity and containment", () => {
	it("rejects unsafe inputs before publishing anything, including credentials in place of a commit", async () => {
		for (const name of ["", ".", "../result", "sub/../.env", "./.env", "sub//file", "file/", "/tmp/result", "C:/temp", "x\\y", "a\0b", "\ud800", "bad\ufffd", ".git/config", "other/.GiT/config"]) {
			await expect(saveRecovery(input([name])), JSON.stringify(name)).rejects.toThrow(/path/i);
		}
		for (const paths of [[], [".env", ".env"]]) await expect(saveRecovery(input(paths))).rejects.toThrow();
		await expect(saveRecovery({ ...input(), head: "https://fake:fixture-value@localhost/" })).rejects.toThrow(/^((?!fixture-value).)*$/);
		expect(await listRecoveries(projectCwd)).toEqual([]);
	});

	it("rejects malformed IDs and reserved or escaping workspace names", async () => {
		const { id } = await saveRecovery(input());
		for (const bad of ["", "../experiment", `${id}/..`, id.toUpperCase(), `${id}\n`, ".recovery"]) {
			await expect(discardRecovery(projectCwd, bad)).rejects.toThrow(/id/i);
			await expect(restoreRecovery(projectCwd, bad, "restored")).rejects.toThrow(/id/i);
		}
		for (const name of ["../outside", ".recovery", "POLICY.JSON", "../experiment", "a/b", "a\\b", " x", "*", "x\0y"]) {
			await expect(saveRecovery({ ...input(), workspaceName: name })).rejects.toThrow(/name/i);
			await expect(restoreRecovery(projectCwd, id, name)).rejects.toThrow(/name/i);
		}
		expect(await fs.readdir(store)).toEqual([id]);
	});

	it("refuses source links, special files, directories and paths inside nested repositories", async () => {
		await fs.symlink(source, path.join(root, "alias"));
		await fs.symlink(".env", path.join(source, "link"));
		await fs.symlink(source, path.join(source, "linked-dir"));
		await fs.mkdir(path.join(source, "nested/.git"), { recursive: true });
		await fs.writeFile(path.join(source, "nested/result"), "result");
		execFileSync("mkfifo", [path.join(source, "fifo")]);
		await expect(saveRecovery({ ...input(), workspaceName: "alias" })).rejects.toThrow();
		for (const file of ["link", "linked-dir/.env", "nested", "nested/result", "fifo"]) {
			await expect(saveRecovery(input([file])), file).rejects.toThrow();
		}
		expect(await listRecoveries(projectCwd)).toEqual([]);
	});

	it("refuses a different device on an intermediate source directory", async () => {
		const nested = path.join(source, "mount");
		await fs.mkdir(nested);
		await fs.writeFile(path.join(nested, "file"), "data");
		const lstat = fs.lstat;
		vi.spyOn(fs, "lstat").mockImplementation(async (target, options) => {
			const stat = await lstat(target, options);
			if (target === nested && stat) Object.assign(stat, { dev: typeof stat.dev === "bigint" ? -1n : -1 });
			return stat;
		});
		await expect(saveRecovery(input(["mount/file"]))).rejects.toThrow(/device|filesystem|mount/i);
	});

	it("does not enter symlinked .pi, workspaces or recovery roots, or a shared recovery directory", async () => {
		await fs.mkdir(store, { mode: 0o755 });
		await fs.chmod(store, 0o755);
		await expect(saveRecovery(input())).rejects.toThrow();
		await fs.chmod(store, 0o700);
		for (const dir of [store, root, path.dirname(root)]) {
			await fs.rename(dir, `${dir}-real`);
			await fs.symlink(`${dir}-real`, dir);
			await expect(saveRecovery(input())).rejects.toThrow();
			await expect(listRecoveries(projectCwd)).rejects.toThrow();
			await fs.unlink(dir);
			await fs.rename(`${dir}-real`, dir);
		}
		expect(await fs.readdir(store)).toEqual([]);
	});

	it.each(["missing", "missing manifest", "mode", "bytes", "link", "extra", "traversal", "malformed", "manifest link", "files link"])(
		"refuses %s in a published snapshot without removing or replacing it", async (damage) => {
			const { id } = await saveRecovery(input());
			const snapshot = path.join(store, id);
			const file = path.join(snapshot, "files/.env");
			const manifest = path.join(snapshot, "manifest.json");
			switch (damage) {
				case "missing": await fs.unlink(file); break;
				case "missing manifest": await fs.unlink(manifest); break;
				case "mode": await fs.chmod(file, 0o644); break;
				case "bytes": await fs.writeFile(file, secret.toLowerCase()); break;
				case "link": await fs.unlink(file); await fs.symlink(path.join(source, ".env"), file); break;
				case "extra": await fs.writeFile(path.join(snapshot, "files/unrelated"), "other"); break;
				case "traversal": {
					const data = JSON.parse(await fs.readFile(manifest, "utf8"));
					data.files[0].path = "../../../experiment/.env";
					await fs.writeFile(manifest, JSON.stringify(data));
					break;
				}
				case "malformed": await fs.writeFile(manifest, "{\"fixture-value\":"); break;
				case "manifest link": {
					const other = path.join(projectCwd, "manifest.json");
					await fs.rename(manifest, other);
					await fs.symlink(other, manifest);
					break;
				}
				case "files link":
					await fs.rename(path.dirname(file), path.join(projectCwd, "files"));
					await fs.symlink(source, path.dirname(file));
					break;
			}
			await expect(verifyRecovery(id, input())).rejects.toThrow();
			await expect(saveRecovery(input())).rejects.toThrow();
			await expect(restoreRecovery(projectCwd, id, "restored")).rejects.toThrow(/^((?!fixture-value).)*$/);
			await expect(discardRecovery(projectCwd, id)).rejects.toThrow();
			await expect(fs.lstat(path.join(root, "restored"))).rejects.toMatchObject({ code: "ENOENT" });
			expect(await fs.readdir(store)).toEqual([id]);
			expect(await fs.readFile(path.join(source, ".env"), "utf8")).toBe(secret);
		},
	);

	it("stops if the workspaces root becomes a link during the source scan", async () => {
		const open = fs.open;
		const moved = `${root}-real`;
		vi.spyOn(fs, "open").mockImplementationOnce(async (file, flags, mode) => {
			const handle = await open(file, flags, mode);
			await fs.rename(root, moved);
			await fs.symlink(moved, root);
			return handle;
		});
		await expect(saveRecovery(input())).rejects.toThrow();
		await expect(fs.lstat(store)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await fs.readFile(path.join(moved, "experiment/.env"), "utf8")).toBe(secret);
	});

	it("aborts publication if an already copied source file changes", async () => {
		const open = fs.open;
		vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
			if (flags === "wx" && path.basename(String(file)) === "manifest.json") {
				await fs.writeFile(path.join(source, ".env"), "new contents");
			}
			return open(file, flags, mode);
		});
		await expect(saveRecovery(input())).rejects.toThrow(/changed/i);
		expect(await fs.readdir(store)).toEqual([]);
		expect(await fs.readFile(path.join(source, ".env"), "utf8")).toBe("new contents");
	});

	it.each([false, true])("handles interrupted restore with concurrent edits = %s", async (edited) => {
		await fs.writeFile(path.join(source, "second"), "2");
		const request = input([".env", "second"]);
		const { id } = await saveRecovery(request);
		const destination = path.join(root, "restored");
		const open = fs.open;
		vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
			if (file === path.join(destination, "second")) {
				if (edited) await fs.writeFile(path.join(destination, ".env"), "concurrent edit");
				throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
			}
			return open(file, flags, mode);
		});
		await expect(restoreRecovery(projectCwd, id, "restored")).rejects.toThrow();
		if (edited) expect(await fs.readFile(path.join(destination, ".env"), "utf8")).toBe("concurrent edit");
		else await expect(fs.lstat(destination)).rejects.toMatchObject({ code: "ENOENT" });
		await verifyRecovery(id, request);
	});

	it("publishes by rename and cleans only its own staging tree on failure", async () => {
		await fs.mkdir(store, { mode: 0o700 });
		await fs.mkdir(path.join(store, ".tmp-other"));
		vi.spyOn(fs, "rename").mockImplementationOnce(async (from) => {
			expect(await listRecoveries(projectCwd)).toEqual([]);
			expect(await fs.readFile(path.join(String(from), "files/.env"), "utf8")).toBe(secret);
			throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
		});
		await expect(saveRecovery(input())).rejects.toMatchObject({ code: "ENOSPC" });
		expect(await fs.readdir(store)).toEqual([".tmp-other"]);
		expect(await fs.readFile(path.join(source, ".env"), "utf8")).toBe(secret);
	});
});
