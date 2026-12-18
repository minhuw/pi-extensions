import type { SandboxPolicy, ShellLaunch } from "../../../sandbox-contract.ts";
import * as linux from "./linux.ts";
import * as macos from "./macos.ts";

function backend() {
	switch (process.platform) {
		case "darwin": return macos;
		case "linux": return linux;
		default: throw new Error(`The write sandbox is unsupported on ${process.platform}.`);
	}
}

export async function probe(): Promise<void> {
	return backend().probe();
}

export function prepare(policy: SandboxPolicy, launch: ShellLaunch): ShellLaunch & { revalidate?(): void } {
	return backend().prepare(policy, launch);
}
