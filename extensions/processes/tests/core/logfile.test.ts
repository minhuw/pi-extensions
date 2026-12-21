import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LogFile } from "../../src/core/logfile.ts";
import { displayLines, findLocalUrls, LineSplitter } from "../../src/core/text.ts";

let dir: string;
beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "processes-log-"));
});
afterEach(() => {
	fs.rmSync(dir, { recursive: true, force: true });
});

const numbered = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => `line ${from + index}`);

const BLOCK = 64 * 1024;
const SCAN = 8 * 1024 * 1024;

/** The tail read over the whole scan window at once: `data` is the full output, `retained` its oldest offset on disk. */
function referenceTail(data: Buffer, retained: number, query: { tail: number; maxBytes: number; filter?: string }, ended: boolean) {
	const start = Math.max(retained, data.length - SCAN);
	const raw = data.subarray(start);
	let lines = displayLines(raw.at(-1) === 10 ? raw.subarray(0, -1) : raw);
	if (start > retained) lines = lines.slice(1);
	const filter = new RegExp(query.filter ?? "");
	lines = lines.filter((line) => filter.test(line)).slice(-query.tail);
	let size = lines.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
	while (size > query.maxBytes) size -= Buffer.byteLength(lines.shift()!) + 1;
	return { lines, nextCursor: ended ? data.length : start + raw.lastIndexOf(10) + 1, truncated: false, more: false };
}

describe("LogFile", () => {
	it("rotates into .1, keeps absolute cursors, and flags truncation", () => {
		const log = new LogFile(path.join(dir, "p.log"), 100);
		let expected = 0;
		for (const line of numbered(1, 10)) {
			log.append(Buffer.from(`${line}\n`));
			expected += line.length + 1;
		}
		const first = log.read({ cursor: 0 }, false);
		expect(first).toEqual({ lines: numbered(1, 10), nextCursor: expected, truncated: false, more: false });

		for (const line of numbered(11, 40)) {
			log.append(Buffer.from(`${line}\n`));
			expected += line.length + 1;
		}
		expect(log.bytes).toBe(expected);
		expect(fs.existsSync(path.join(dir, "p.log.1"))).toBe(true);
		expect(fs.statSync(path.join(dir, "p.log")).size).toBeLessThanOrEqual(100);

		const stale = log.read({ cursor: 0 }, false);
		expect(stale.truncated).toBe(true);
		expect(stale.lines.at(-1)).toBe("line 40");
		expect(stale.lines[0]).toMatch(/^line \d+$/);
		expect(stale.nextCursor).toBe(expected);

		// A cursor inside retained data reads across both generations without truncation.
		const recent = log.read({ cursor: expected - "line 38\nline 39\nline 40\n".length }, false);
		expect(recent).toEqual({ lines: ["line 38", "line 39", "line 40"], nextCursor: expected, truncated: false, more: false });
		log.close();
	});

	it("pages by maxBytes at line boundaries and holds back a partial line while live", () => {
		const log = new LogFile(path.join(dir, "p.log"), 1 << 20);
		log.append(Buffer.from("alpha\nbeta\ngamma\npart"));
		const page = log.read({ cursor: 0, maxBytes: 12 }, false);
		expect(page).toEqual({ lines: ["alpha", "beta"], nextCursor: 11, truncated: false, more: true });
		const rest = log.read({ cursor: page.nextCursor }, false);
		expect(rest).toEqual({ lines: ["gamma"], nextCursor: 17, truncated: false, more: false });
		expect(log.read({ cursor: rest.nextCursor }, true).lines).toEqual(["part"]);
		expect(() => log.read({ cursor: 999 }, false)).toThrow(/outside the log/);
		log.close();
	});

	it("reads the tail with a filter and rejects bad patterns", () => {
		const log = new LogFile(path.join(dir, "p.log"), 1 << 20);
		log.append(Buffer.from(`${numbered(1, 100).join("\n")}\n`));
		expect(log.read({ tail: 3 }, true).lines).toEqual(["line 98", "line 99", "line 100"]);
		expect(log.read({ tail: 2, filter: "7$" }, true).lines).toEqual(["line 87", "line 97"]);
		expect(() => log.read({ filter: "(" }, true)).toThrow(/not a valid regular expression/);
		expect(() => log.read({ filter: "a".repeat(501) }, true)).toThrow(/longer than 500/);
		log.close();
	});

	const filler = (bytes: number) => `${"x".repeat(99)}\n`.repeat(Math.ceil(bytes / 100)).slice(-bytes);
	it.each<[name: string, text: string, maxLogBytes?: number]>([
		["an empty log", ""],
		["a single newline", "\n"],
		["short lines", `${numbered(1, 15_000).join("\n")}\n`],
		["no newline at the end", numbered(1, 15_000).join("\n")],
		["lines longer than a block", ["line 7", "a".repeat(3 * BLOCK), "line 17", `${"b".repeat(BLOCK)}\rline 27`, "c".repeat(BLOCK - 1), ""].join("\n")],
		["one unterminated line longer than a block", `line 7${"a".repeat(2 * BLOCK)}`],
		["multi-byte text across boundaries", numbered(1, 9_000).map((line) => `é€😀 ${line} 😀€é`).join("\n")],
		["a multi-byte line longer than a block", `line 7\n${"€".repeat(BLOCK)}\rline 17 €\n${filler(BLOCK)}`],
		["an empty line at a block boundary", `line 7\n\n${filler(BLOCK - 1)}`],
		["a block boundary at a line start", `line 7\nline 17\n${filler(BLOCK)}`],
		["redraws and escapes", numbered(1, 9_000).map((line) => `10%\r\x1b[32m${line}\x1b[0m\r\r`).join("\n")],
		["a rotated log", numbered(1, 30_000).map((line) => `€ ${line}`).join("\n"), 100_001],
	])("reads the same tail block by block as in one pass: %s", (_name, text, maxLogBytes = 1 << 24) => {
		const data = Buffer.from(text);
		const log = new LogFile(path.join(dir, "p.log"), maxLogBytes);
		log.append(data);
		expect(log.retainedStart > 0).toBe(maxLogBytes < data.length);
		for (const filter of [undefined, "no such line", "7$", "^line 7$", "line 1.*7", "^$", "€", "\ufffd"]) {
			for (const [tail, maxBytes] of [[1, 1 << 20], [50, 32 * 1024], [500, 1 << 20], [500, 100]]) {
				for (const ended of [false, true]) {
					const query = { tail, maxBytes, filter };
					expect(log.read(query, ended), JSON.stringify({ ...query, ended })).toEqual(referenceTail(data, log.retainedStart, query, ended));
				}
			}
		}
		log.close();
	});

	it.each([
		["cut by the scan limit", SCAN - 4, []],
		["starting at the scan limit", SCAN - 8, []],
		["after the scan limit", SCAN - 9, ["line 17"]],
	])("drops the first line of the scan window: %s", (_name, bytes, lines) => {
		const data = Buffer.from(`line 7\nline 17\n${filler(bytes)}`);
		const log = new LogFile(path.join(dir, "p.log"), 1 << 24);
		log.append(data);
		const query = { tail: 50, maxBytes: 1024, filter: "7$" };
		const read = log.read(query, true);
		expect(read.lines).toEqual(lines);
		expect(read).toEqual(referenceTail(data, 0, query, true));
		log.close();
	});

	it.each([
		["short lines", `${"x".repeat(1023)}\n`.repeat(2048)],
		["one long line", `${"x".repeat(2 * 1024 * 1024 - 1)}\n`],
	])("decodes and filters each byte once in a filtered tail read: %s", (_name, text) => {
		const log = new LogFile(path.join(dir, "p.log"), 1 << 24);
		log.append(Buffer.from(text));
		let decoded = 0;
		let filtered = 0;
		const { toString } = Buffer.prototype;
		const { test } = RegExp.prototype;
		const decode = vi.spyOn(Buffer.prototype, "toString").mockImplementation(function (this: Buffer, ...args) {
			decoded += this.length;
			return toString.apply(this, args);
		});
		const match = vi.spyOn(RegExp.prototype, "test").mockImplementation(function (this: RegExp, line) {
			filtered += Buffer.byteLength(line);
			return test.call(this, line);
		});
		try {
			expect(log.read({ filter: "no such line" }, true).lines).toEqual([]);
		} finally {
			decode.mockRestore();
			match.mockRestore();
		}
		// Both were counted, and one newline per block may be decoded twice.
		expect(filtered).toBeGreaterThan(0);
		expect(filtered).toBeLessThanOrEqual(text.length);
		expect(decoded).toBeGreaterThanOrEqual(text.length - 1);
		expect(decoded).toBeLessThanOrEqual(text.length + text.length / BLOCK);
		log.close();
	});

	it("enforces 0600 on created, rotated, and pre-existing log files", () => {
		const logPath = path.join(dir, "secret.log");
		const log = new LogFile(logPath, 50);
		for (const line of numbered(1, 20)) log.append(Buffer.from(`${line}\n`));
		expect(fs.statSync(logPath).mode & 0o777).toBe(0o600);
		expect(fs.statSync(`${logPath}.1`).mode & 0o777).toBe(0o600);
		log.close();

		const loosePath = path.join(dir, "loose.log");
		fs.writeFileSync(loosePath, "", { mode: 0o644 });
		fs.chmodSync(loosePath, 0o644);
		const tightened = new LogFile(loosePath, 1024);
		tightened.append(Buffer.from("hello\n"));
		expect(fs.statSync(loosePath).mode & 0o777).toBe(0o600);
		tightened.close();
	});
});

describe("text", () => {
	it("splits partial lines across chunks and treats \\r as a break", () => {
		const splitter = new LineSplitter();
		expect(splitter.push(Buffer.from("hel"))).toEqual([]);
		expect(splitter.push(Buffer.from("lo\r\n\x1b[32mgreen\x1b[0m\n10%\r20%\r"))).toEqual(["hello", "green", "10%", "20%"]);
		expect(splitter.push(Buffer.from("tail"))).toEqual([]);
		expect(splitter.end()).toEqual(["tail"]);
	});

	it("caps one line at 16 KiB", () => {
		const splitter = new LineSplitter();
		const lines = splitter.push(Buffer.from(`${"x".repeat(20_000)}\nnext\n`));
		expect(lines.map((line) => line.length)).toEqual([16 * 1024, 4]);
	});

	it("shows the last \\r redraw in display lines and finds local URLs", () => {
		expect(displayLines(Buffer.from("10%\r20%\r\n\x1b[1mdone\x1b[0m"))).toEqual(["20%", "done"]);
		expect(findLocalUrls("Local: http://localhost:5173/, net: http://192.168.1.2:5173 and https://[::1]:8443.")).toEqual([
			"http://localhost:5173/",
			"https://[::1]:8443",
		]);
	});
});
