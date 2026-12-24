import { existsSync, readFileSync } from "node:fs";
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
export const BWRAP_MANUAL = 'Install the bubblewrap package in your own terminal, for example with "sudo apt install bubblewrap", then run /deps install bwrap again to check it.';

/** Creates the namespaces the command sandbox needs, so it fails wherever the sandbox would. */
export const BWRAP_PROBE = [BWRAP, "--unshare-user", "--unshare-pid", "--ro-bind", "/", "/", "--proc", "/proc", "--", "/bin/true"];

/** Where Ubuntu 25.04 and later ship the profile themselves. */
export const BWRAP_PROFILE = "/etc/apparmor.d/bwrap-userns-restrict";
/**
 * Ubuntu 24.04 has the profile only in apparmor-profiles. Unpack that package instead of installing it:
 * an install would also enforce its experimental profiles for dnsmasq, smbd, php-fpm, syslogd and others.
 */
export const BWRAP_PROFILE_FETCH = ["/bin/sh", "-ec", "apt-get download apparmor-profiles\ndpkg-deb -x apparmor-profiles_*.deb ."];
export const BWRAP_PROFILE_SOURCE = "usr/share/apparmor/extra-profiles/bwrap-userns-restrict";

export function bwrapProfileInstalled(): boolean {
	return existsSync(BWRAP_PROFILE);
}

/** Whether AppArmor denies user namespaces to programs without a profile, as Ubuntu does by default since 24.04. */
export function usernsRestricted(): boolean {
	const setting = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";
	return existsSync(setting) && readFileSync(setting, "utf8").trim() !== "0";
}

/** Never asks for a password. */
export function asRoot(command: string[]): string[] {
	return process.getuid?.() === 0 ? command : ["/usr/bin/sudo", "-n", ...command];
}

/** Undefined on systems whose sandbox does not use Bubblewrap. */
export function bwrapInstalled(): boolean | undefined {
	return process.platform === "linux" ? existsSync(BWRAP) : undefined;
}

/**
 * The only system-wide install, run by /deps itself: the sandbox blocks the agent's commands until bwrap works.
 * needrestart must not restart services on a machine others may use.
 */
export function bwrapInstallCommand(): string[] | undefined {
	if (!existsSync("/usr/bin/apt-get")) return undefined;
	return asRoot(["/usr/bin/env", "DEBIAN_FRONTEND=noninteractive", "NEEDRESTART_SUSPEND=1",
		"/usr/bin/apt-get", "install", "-y", "--no-install-recommends", "bubblewrap"]);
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
