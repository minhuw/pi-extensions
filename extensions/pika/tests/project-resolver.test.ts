import { describe, expect, it } from "vitest";
import { projectName, timedRepository } from "../project-resolver.ts";

const cwd = "/tmp/example-project";

describe("projectName", () => {
	it("keeps a nonblank resolver project as given", () => {
		expect(projectName(cwd, " repo ")).toBe(" repo ");
	});

	it("falls back to the basename, else the cwd", () => {
		expect(projectName(cwd, " ")).toBe("example-project");
		expect(projectName(cwd, undefined)).toBe("example-project");
		expect(projectName("/", undefined)).toBe("/");
	});
});

describe("timedRepository", () => {
	it("resolves the project name with the basename fallback", async () => {
		expect(await timedRepository(cwd, 100, { resolver: async () => ({ project: "repo", repository: "https://example.com/repo" }) })).toBe("repo");
		expect(await timedRepository(cwd, 100, { resolver: async () => ({}) })).toBe("example-project");
		expect(await timedRepository(cwd, 100, { resolver: async () => { throw new Error("git failed"); } })).toBe("example-project");
		expect(await timedRepository(cwd, 100)).toBe("example-project");
	});

	it("falls back when the resolver does not answer before the timeout", async () => {
		expect(await timedRepository(cwd, 10, { resolver: () => new Promise(() => {}) })).toBe("example-project");
	});

	it("reuses a pending resolution", async () => {
		expect(await timedRepository(cwd, 100, { pending: Promise.resolve({ project: "cached" }) })).toBe("cached");
	});

	it("returns the full repository fields for full callers", async () => {
		const info = { project: "repo", repository: "https://example.com/repo" };
		expect(await timedRepository(cwd, 100, { resolver: async () => info, full: true })).toEqual(info);
		expect(await timedRepository(cwd, 100, { resolver: async () => ({}), full: true })).toEqual({});
		expect(await timedRepository(cwd, 100, { resolver: async () => ({ project: "repo" }), full: true })).toEqual({ project: "repo" });
	});

	it("rejects full callers when the deadline has passed", async () => {
		await expect(timedRepository(cwd, 200, {
			deadline: Date.now() - 1,
			resolver: async () => ({ project: "repo" }),
			full: true,
		})).rejects.toThrow("no repository within 0.2 s");
	});

	it("caps the wait by the deadline", async () => {
		const started = Date.now();
		expect(await timedRepository(cwd, 5_000, {
			deadline: Date.now() + 20,
			resolver: () => new Promise(() => {}),
		})).toBe("example-project");
		expect(Date.now() - started).toBeLessThan(1_000);
	});
});
