import { findExecutable } from "../cli-path.ts";

export const COMMON = ["jj", "rg", "fd"] as const;
export type Dependency = (typeof COMMON)[number];

const PACKAGES = {
	jj: { repo: "jj-vcs/jj", crate: "jj-cli" },
	rg: { repo: "BurntSushi/ripgrep", crate: "ripgrep" },
	fd: { repo: "sharkdp/fd", crate: "fd-find" },
} as const;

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
