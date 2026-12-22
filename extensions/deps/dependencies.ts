import { existsSync } from "node:fs";
import { findExecutable } from "../cli-path.ts";

export const COMMON = ["jj", "rg", "fd"] as const;
export type Dependency = (typeof COMMON)[number];

const PACKAGES = {
	jj: { repo: "jj-vcs/jj", crate: "jj-cli" },
	rg: { repo: "BurntSushi/ripgrep", crate: "ripgrep" },
	fd: { repo: "sharkdp/fd", crate: "fd-find" },
} as const;

/** The Linux command sandbox accepts only this path. */
export const BWRAP = "/usr/bin/bwrap";
export const BWRAP_MANUAL = 'Install the bubblewrap package in your own terminal, for example with "sudo apt install bubblewrap".';

/** Undefined on systems whose sandbox does not use Bubblewrap. */
export function bwrapInstalled(): boolean | undefined {
	return process.platform === "linux" ? existsSync(BWRAP) : undefined;
}

/**
 * The only system-wide install, run by /deps itself: the sandbox blocks the agent's commands until bwrap exists.
 * It never asks for a password, and needrestart must not restart services on a machine others may use.
 */
export function bwrapInstallCommand(): string[] | undefined {
	if (!existsSync("/usr/bin/apt-get")) return undefined;
	const install = ["/usr/bin/env", "DEBIAN_FRONTEND=noninteractive", "NEEDRESTART_SUSPEND=1",
		"/usr/bin/apt-get", "install", "-y", "--no-install-recommends", "bubblewrap"];
	return process.getuid?.() === 0 ? install : ["/usr/bin/sudo", "-n", ...install];
}

export function missingDependencies(): Dependency[] {
	return COMMON.filter((name) => !findExecutable(name));
}

function installOptions(name: Dependency): string {
	const { repo, crate } = PACKAGES[name];
	const pkg = name === "rg" ? "ripgrep" : name;
	const options = [];
	if (process.platform === "darwin") options.push(`\`brew install ${pkg}\``);
	if (process.platform === "win32") options.push(`\`scoop install main/${pkg}\``);
	options.push(
		`\`cargo binstall --strategies crate-meta-data --no-confirm ${crate}\``,
		`https://api.github.com/repos/${repo}/releases/latest`,
		`\`cargo install --locked ${crate}\``,
	);
	return `- For ${name}, use ${options.join(" or ")}. Verify with \`${name} --version\`.`;
}

export function setupInstructions(missing: readonly Dependency[]): string {
	const tools = COMMON.filter((name) => missing.includes(name));
	if (!tools.length) return "";
	return [
		"Respect user permissions and workspace rules. Skip setup for read-only or no-install tasks.",
		"Recheck Pi's existing PATH in Bash, including Pi's bin directory. For each listed CLI still missing, use the first available trusted manager or linked release in order.",
		"For direct downloads, match the OS and CPU architecture. Require the archive's SHA-256 to match the official release asset digest before extraction.",
		"Install only the named executable in an existing writable, user-owned directory on Pi's PATH. Never overwrite files, escalate privileges, use sudo, install system-wide, edit PATH or config, or initialize repositories.",
		...tools.map(installOptions),
		"Report concrete failures or blockers and continue the original task.",
	].join("\n");
}
