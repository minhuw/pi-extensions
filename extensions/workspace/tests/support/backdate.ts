import { utimesSync } from "node:fs";
import { expect } from "vitest";
import { directoryIdentity } from "../../registry.ts";

/** Set the times of a directory as `rsync -a src/ dest/` does. Only macOS moves the birthtime back with them. */
export function backdate(dir: string, year = 2020): void {
	const time = new Date(Date.UTC(year));
	const [device, inode] = directoryIdentity(dir).split(":");
	utimesSync(dir, time, time);
	if (process.platform === "darwin") expect(directoryIdentity(dir)).toBe(`${device}:${inode}:${time.getTime()}000000`);
}
