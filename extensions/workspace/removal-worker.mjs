import { lstatSync, readdirSync, realpathSync, rmSync } from "node:fs";
import * as path from "node:path";
import { isMainThread, parentPort, workerData } from "node:worker_threads";

export function scanTreeSync(base, root, fsOps = { lstatSync, readdirSync }) {
	const repositories = [], gitMarkers = [];
	let sizeBytes = 0;
	const device = fsOps.lstatSync(path.dirname(base)).dev;
	const stack = [base];
	while (stack.length) {
		const file = stack.pop();
		const stat = fsOps.lstatSync(file);
		if (stat.dev !== device) throw new Error(`mount point at ${file}`);
		if (stat.isDirectory()) {
			const names = fsOps.readdirSync(file).sort();
			if (path.basename(file) === ".git" || (names.includes("HEAD") && (names.includes("objects") || names.includes("worktrees")))) {
				repositories.push(file);
			}
			for (let i = names.length - 1; i >= 0; i--) {
				if (names[i].includes("\ufffd")) throw new Error(`ambiguous file name at ${file}`);
				stack.push(path.join(file, names[i]));
			}
			continue;
		}
		if (base === root && stat.isFile()) sizeBytes += stat.size;
		if (path.basename(file).toLowerCase() !== ".git" || (stat.isFile() && stat.size === 0)) continue;
		if (!stat.isFile() || base !== root) throw new Error(`unsupported Git marker at ${file}`);
		gitMarkers.push(file);
	}
	return { sizeBytes, repositories, gitMarkers };
}

if (!isMainThread && parentPort) {
	if (workerData.op === "scan") parentPort.postMessage(scanTreeSync(workerData.base, workerData.root));
	else if (workerData.op === "rm") {
		// Nothing may come between this check and rmSync: a swapped directory would send the delete outside the workspace.
		const { root, ids } = workerData, parent = path.dirname(root);
		const canonical = realpathSync.native(parent) === parent;
		const same = [root, parent].every((dir, i) => { const { dev, ino } = lstatSync(dir, { bigint: true }); return `${dev}:${ino}` === ids[i]; });
		if (!canonical || !same) throw new Error(`workspace directory or its parent was replaced before removal at ${root}`);
		rmSync(root, { recursive: true });
		parentPort.postMessage(true);
	}
}
