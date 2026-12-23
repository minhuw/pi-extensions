import fs from "node:fs/promises";
import * as path from "node:path";

export const filename = "private-file-name";
export const payload = "private-test-payload";
export const binaryName = "result with spaces/output\n.bin";
export const binaryData = Buffer.alloc(512 * 1024 + 1, 223);

// Fixed legacy manifests and IDs. The shared prefix exercises ambiguous ID handling.
const ids = {
	experiment: "1916776d72ab64f42da76df753f4b166a5db301d763a8f7113ec0a7659ffb369",
	another: "19c0c5a78662120dc025124ea9516df23d68aaa8ddf17934660d14b59f850372",
};
const files = [
	{ path: filename, size: 20, mode: 0o600, sha256: "42c73b465d399f724734ba8613dcac8a05f67c4473321d93348fb3894d8eb2d6" },
	{ path: binaryName, size: 524289, mode: 0o751, sha256: "75c4b155e6cece2a74db510e9b457b7b2adcc039e0c2729fa2ba6adb4117d85e" },
	{ path: "z-empty", size: 0, mode: 0o600, sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" },
];

export async function seedRecovery(root: string, workspaceName: keyof typeof ids = "experiment") {
	const id = ids[workspaceName];
	const dir = path.join(root, ".recovery", id);
	const base = path.join(dir, "files");
	const createdAt = "2024-02-03T04:05:06.000Z";
	const head = workspaceName === "another" ? "0004".repeat(10) : undefined;
	const manifest = { workspaceName, createdAt, head, files: head ? files : files.slice(0, 1) };
	await fs.mkdir(base, { recursive: true, mode: 0o700 });
	await fs.writeFile(path.join(dir, "manifest.json"), JSON.stringify(manifest), { mode: 0o600 });
	await fs.writeFile(path.join(base, filename), payload, { mode: 0o600 });
	if (head) {
		await fs.mkdir(path.dirname(path.join(base, binaryName)), { mode: 0o700 });
		await fs.writeFile(path.join(base, binaryName), binaryData);
		await fs.chmod(path.join(base, binaryName), 0o751);
		await fs.writeFile(path.join(base, "z-empty"), "", { mode: 0o600 });
	}
	return { id, workspaceName, createdAt, sizeBytes: head ? 524309 : 20 };
}
