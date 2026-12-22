import { execFile, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const LSTART = /^\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})\s+(\d{4})$/;
const BOOT_ID = "/proc/sys/kernel/random/boot_id";

let bootId: Promise<string> | undefined;
let ownStart: string | undefined;

/** Field 22 of `/proc/<pid>/stat`, counted after the command name, which may contain spaces and parentheses. */
const parseTicks = (stat: string): string | undefined => stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];

/** `lstart` is in the caller's time zone and locale; fixing both makes it the same for every caller. */
const psCommand = (pid: number) => ({
	args: ["-o", "lstart=", "-p", String(pid)],
	options: { env: { ...process.env, TZ: "UTC0", LC_ALL: "C" }, timeout: 5_000 },
});

function parseLstart(stdout: string): string | undefined {
	const match = LSTART.exec(stdout.trim());
	const month = match ? MONTHS.indexOf(match[1]!) : -1;
	if (!match || month < 0) return undefined;
	return String(Date.UTC(Number(match[6]), month, Number(match[2]), Number(match[3]), Number(match[4]), Number(match[5])) / 1000);
}

/**
 * When `pid` started, so a reused pid does not pass for an exited process; undefined if unknown.
 * Linux: boot id and clock ticks; other platforms with `ps`: epoch seconds; Windows: unknown.
 */
export async function processStart(pid: number): Promise<string | undefined> {
	if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
	try {
		if (process.platform === "linux") {
			const ticks = parseTicks(await readFile(`/proc/${pid}/stat`, "utf8"));
			bootId ??= readFile(BOOT_ID, "utf8").then((text) => text.trim(), () => "");
			return ticks ? `${await bootId}:${ticks}` : undefined;
		}
		if (process.platform === "win32") return undefined;
		const { args, options } = psCommand(pid);
		return parseLstart((await execFileAsync("ps", args, options)).stdout);
	} catch {
		return undefined;
	}
}

/**
 * `processStart` without waiting, for decisions made under a lock. This process's own start is looked up once.
 * An unreadable boot id leaves the start unknown here: callers take a differing start as proof that a process is gone.
 */
export function processStartSync(pid: number): string | undefined {
	if (pid === process.pid && ownStart) return ownStart;
	const start = readStartSync(pid);
	if (pid === process.pid) ownStart = start;
	return start;
}

function readStartSync(pid: number): string | undefined {
	if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
	try {
		if (process.platform === "linux") {
			const ticks = parseTicks(readFileSync(`/proc/${pid}/stat`, "utf8"));
			const boot = readFileSync(BOOT_ID, "utf8").trim();
			return ticks && boot ? `${boot}:${ticks}` : undefined;
		}
		if (process.platform === "win32") return undefined;
		const { args, options } = psCommand(pid);
		return parseLstart(execFileSync("ps", args, { ...options, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
	} catch {
		return undefined;
	}
}
