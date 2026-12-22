import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GroupHold } from "../../sandbox-contract.ts";
import { releaseAndCollectWorkspace, runWorkspaceGc } from "../gc.ts";
import * as policy from "../policy.ts";
import {
	directoryIdentity, markSessionWorkspacesClosed, outsideRegistryLock, readRegistry, registryFilePath, registryLockFilePath,
	releaseWorkspace, withRegistryLock, writeRegistry,
} from "../registry.ts";
import { createSandboxPolicy, type SandboxGrant } from "../sandbox-policy.ts";
import { touchAuthorizedWorkspace } from "../sandbox-registry.ts";
import { backdate } from "./support/backdate.ts";

const session = (root: string, id: string) => ({ root, id, owner: `owner-${id}`, grants: new Map<string, SandboxGrant>() });
type Session = ReturnType<typeof session>;
let temp: string, parent: Session, child: Session;
let activeSessionIds: Set<string>;

async function create(owner: Session, name: string) {
	const { entry } = await touchAuthorizedWorkspace(owner.root, { name, source: "tool" }, { sessions: [owner], activeSessionIds });
	return entry.path;
}

function guard(caller: Session, ...ancestors: Session[]) {
	return createSandboxPolicy({
		ctx: { cwd: caller.root } as ExtensionContext, owner: caller.owner, sessions: () => [caller, ...ancestors],
		activeSessionIds, interactive: () => false, assertCurrent() {},
	});
}
const bash = ({ root }: Session, command = "exec sleep 2") => ({ kind: "bash" as const, cwd: root, command });
const release = () => releaseAndCollectWorkspace({
	cwd: parent.root, name: "owned", sessionId: parent.id, owner: parent.owner, activeSessionIds,
});
const holds = async ({ root }: Session) => (await readRegistry(root))[0]?.holds;

beforeEach(async () => {
	temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-sandbox-ancestor-")));
	vi.stubEnv("PI_CODING_AGENT_DIR", path.join(temp, "agent"));
	parent = session(path.join(temp, "project"), "parent");
	fs.mkdirSync(parent.root);
	activeSessionIds = new Set(["parent", "child", "grandchild", "other"]);
	child = session(await create(parent, "owned"), "child");
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fs.rmSync(temp, { recursive: true, force: true });
});

describe("workspace holds for a protected child launch", () => {
	it.each(["", "src/sub"])('holds only the containing workspace from cwd "%s" with no child-local roots', async (suffix) => {
		const peer = await create(parent, "peer");
		const caller = session(path.join(child.root, suffix), child.id);
		fs.mkdirSync(caller.root, { recursive: true });
		const resolver = guard(caller, parent);
		const permit = await resolver.authorize(bash(caller));
		expect(permit.policy.writableDirectories).toContain(caller.root);
		expect(permit.policy.writableDirectories).not.toContain(peer);
		if (suffix) expect(permit.policy.writableDirectories).not.toContain(child.root);
		expect(await holds(parent)).toBeUndefined();
		const hold = await permit.commit((group) => {
			expect(fs.existsSync(registryLockFilePath(parent.root))).toBe(true);
			expect(fs.existsSync(registryLockFilePath(caller.root))).toBe(false);
			return group!;
		});
		expect(await holds(parent)).toMatchObject([{ hostPid: process.pid }]);
		expect((await readRegistry(parent.root))[1].holds).toBeUndefined();
		expect(await release()).toMatchObject({ removed: false });
		await expect(resolver.authorize(bash(caller))).rejects.toThrow(/workspace/i);
		const service = spawn("/bin/sleep", ["20"], { stdio: "ignore", detached: true });
		const exit = once(service, "exit");
		try {
			await once(service, "spawn");
			await hold.started(service.pid!);
			await hold.finish("unknown");
			expect(await holds(parent)).toMatchObject([{ groupPid: service.pid, uncertain: true }]);
			expect((await runWorkspaceGc({ cwd: parent.root, activeSessionIds })).removed).toEqual([]);
		} finally {
			service.kill("SIGKILL");
			await exit;
		}
		expect((await runWorkspaceGc({ cwd: parent.root, activeSessionIds })).removed.map(({ entry }) => entry.name)).toEqual(["owned"]);
		await hold.finish("gone");
		await expect(resolver.authorize(bash(caller))).rejects.toThrow();
		expect(fs.existsSync(child.root)).toBe(false);
	});

	it("keeps an enclosing workspace whose birthtime moved back, unless another name recorded later holds it", async () => {
		backdate(child.root);
		const resolver = guard(child, parent);
		await (await resolver.authorize(bash(child))).commit((group) => group!.finish("not-started"));
		const [owned] = await readRegistry(parent.root);
		await writeRegistry(parent.root, [owned!, {
			...owned!, name: "later", path: path.join(path.dirname(child.root), "later"),
			directoryId: directoryIdentity(child.root), holds: [{ id: "launch", hostPid: process.pid }],
		}]);
		await expect(resolver.authorize(bash(child))).rejects.toThrow(/another name/);
	});

	it("holds nested ancestors once apiece and the full local set, without granting enclosing roots", async () => {
		const inner = await create(child, "inner");
		const grandchild = session(path.join(inner, "sub"), "grandchild");
		fs.mkdirSync(grandchild.root);
		const local = await create(grandchild, "local");
		const sameProject = session(parent.root, "other");
		await create(grandchild, "second");
		const resolver = guard(grandchild, child, sameProject, parent);
		const permit = await resolver.authorize(bash(grandchild));
		expect(permit.policy.writableDirectories).toContain(local);
		for (const dir of [parent.root, child.root, inner]) expect(permit.policy.writableDirectories).not.toContain(dir);
		const stores = [parent, child, grandchild];
		const hold = await permit.commit((group) => {
			for (const { root } of stores) {
				expect(fs.existsSync(registryLockFilePath(root))).toBe(true);
				const entries = JSON.parse(fs.readFileSync(registryFilePath(root), "utf8")).workspaces;
				for (const entry of entries) expect(entry.holds).toHaveLength(1);
			}
			return group!;
		});
		await hold.started(process.pid);
		for (const store of stores) expect(await holds(store)).toMatchObject([{ groupPid: process.pid }]);
		const writes = vi.spyOn(policy, "writeJsonAtomicSync");
		await hold.finish("gone");
		expect(writes.mock.calls.map(([file]) => file)).toEqual(stores.reverse().map(({ root }) => registryFilePath(root)));
		for (const store of stores) expect(await holds(store)).toBeUndefined();
	});

	it.each(["wrong owner", "copied session", "closed", "released", "missing", "replaced"])(
		"refuses a %s enclosing lease without registering or creating child state", async (condition) => {
			const [entry] = await readRegistry(parent.root);
			if (condition === "wrong owner") await writeRegistry(parent.root, [{ ...entry, sessionId: "other", owner: "owner-other" }]);
			if (condition === "copied session") parent.owner = "copy";
			if (condition === "closed") await markSessionWorkspacesClosed(parent.root, parent.id, undefined, undefined, parent.owner);
			if (condition === "released") await releaseWorkspace(parent.root, entry.name, undefined, undefined, { sessionId: parent.id, owner: parent.owner });
			if (condition === "missing") await writeRegistry(parent.root, []);
			if (condition === "replaced") {
				fs.renameSync(child.root, `${child.root}-old`);
				fs.mkdirSync(child.root);
			}
			const before = await readRegistry(parent.root);
			const resolver = guard(child, parent);
			await expect(resolver.authorize(bash(child))).rejects.toThrow(/enclosing workspace/i);
			expect(await readRegistry(parent.root)).toEqual(before);
			expect(fs.existsSync(policy.workspacesDir(child.root))).toBe(false);
		});

	it("rechecks the lease after a parent lock wait, even when the directory still exists", async () => {
		const permit = await guard(child, parent).authorize(bash(child));
		const spawn = vi.fn();
		let launch!: Promise<unknown>;
		await withRegistryLock(parent.root, async () => {
			launch = outsideRegistryLock(() => permit.commit(spawn));
			await releaseWorkspace(parent.root, "owned", undefined, undefined, { sessionId: parent.id, owner: parent.owner });
		});
		await expect(launch).rejects.toThrow(/enclosing workspace/i);
		expect(spawn).not.toHaveBeenCalled();
		expect(await holds(parent)).toBeUndefined();
		expect(fs.existsSync(child.root)).toBe(true);
	});

	it("locks outermost before reading local roots, then never recreates a removed parent", async () => {
		await create(child, "local");
		const resolver = guard(child, parent);
		const op = bash(child);
		let pending!: ReturnType<typeof resolver.authorize>, removal!: ReturnType<typeof release>;
		await withRegistryLock(child.root, async () => {
			pending = outsideRegistryLock(() => resolver.authorize(op));
			await vi.waitFor(() => expect(fs.existsSync(registryLockFilePath(parent.root))).toBe(true));
			removal = outsideRegistryLock(release);
		});
		const permit = await pending;
		expect(await removal).toMatchObject({ removed: true });
		const spawn = vi.fn();
		await expect(permit.commit(spawn)).rejects.toThrow();
		await expect(resolver.authorize(op)).rejects.toThrow();
		expect(spawn).not.toHaveBeenCalled();
		expect(fs.existsSync(child.root)).toBe(false);
	});

	it("detects an enclosing directory replacement that preserves the actual cwd during a local lock wait", async () => {
		const sub = session(path.join(child.root, "sub"), child.id);
		fs.mkdirSync(sub.root);
		await create(sub, "local");
		const permit = await guard(sub, parent).authorize(bash(sub));
		const spawn = vi.fn();
		let launch!: Promise<unknown>;
		await withRegistryLock(sub.root, async () => {
			launch = outsideRegistryLock(() => permit.commit(spawn));
			await vi.waitFor(() => expect(fs.existsSync(registryLockFilePath(parent.root))).toBe(true));
			fs.renameSync(child.root, `${child.root}-old`);
			fs.mkdirSync(child.root);
			fs.renameSync(`${child.root}-old/sub`, sub.root);
		});
		await expect(launch).rejects.toThrow(/changed/);
		expect(spawn).not.toHaveBeenCalled();
		for (const store of [sub, parent]) expect(await holds(store)).toBeUndefined();
	});

	it("skips unrelated and unregistered projects, but invalidates a permit if a registry appears", async () => {
		const outer = session(path.join(temp, "fixture"), "other");
		const unregistered = session(path.join(policy.workspacesDir(outer.root), "linked"), child.id);
		fs.mkdirSync(unregistered.root, { recursive: true });
		const resolver = guard(unregistered, outer, parent);
		await withRegistryLock(parent.root, async () => {
			await outsideRegistryLock(async () => {
				const permit = await resolver.authorize(bash(unregistered));
				await permit.commit((hold) => expect(hold).toBeUndefined());
			});
		});
		expect(fs.readdirSync(policy.workspacesDir(outer.root))).toEqual(["linked"]);
		const stale = await resolver.authorize(bash(unregistered));
		await writeRegistry(outer.root, []);
		const spawn = vi.fn();
		await expect(stale.commit(spawn)).rejects.toThrow(/changed/);
		expect(spawn).not.toHaveBeenCalled();
	});

	it("rolls back staged holds on a later write failure, final validation failure or synchronous throw", async () => {
		await create(child, "local");
		const resolver = guard(child, parent);
		const spawn = vi.fn();
		const write = policy.writeJsonAtomicSync;
		const broken = vi.spyOn(policy, "writeJsonAtomicSync").mockImplementation((file, state) => {
			if (file === registryFilePath(child.root)) throw new Error("child registry unavailable");
			write(file, state);
		});
		const permit = await resolver.authorize(bash(child));
		await expect(permit.commit(spawn)).rejects.toThrow(/unavailable/);
		broken.mockRestore();
		expect(await holds(parent)).toBeUndefined();
		const stale = await resolver.authorize(bash(child));
		stale.policy.writableDirectories.push(temp);
		await expect(stale.commit(spawn)).rejects.toThrow(/changed/);
		expect(spawn).not.toHaveBeenCalled();
		const refused = await resolver.authorize(bash(child));
		let rollback!: GroupHold;
		await expect(refused.commit((group) => {
			rollback = group!;
			throw new Error("spawn refused");
		})).rejects.toThrow(/spawn refused/);
		await rollback.finish("not-started");
		for (const store of [child, parent]) expect(await holds(store)).toBeUndefined();
	});

	it("rolls back the parent even if rolling back the local write fails, then tolerates repeated cleanup", async () => {
		await create(child, "local");
		const permit = await guard(child, parent).authorize(bash(child));
		const write = policy.writeJsonAtomicSync;
		let writes = 0;
		vi.spyOn(policy, "writeJsonAtomicSync").mockImplementation((file, state) => {
			if (file === registryFilePath(child.root) && ++writes === 2) throw new Error("rollback failed");
			write(file, state);
		});
		let rollback!: GroupHold;
		await expect(permit.commit((group) => {
			rollback = group!;
			throw new Error("spawn refused");
		})).rejects.toThrow(/spawn refused.*rollback failed/);
		expect(await holds(parent)).toBeUndefined();
		expect(await holds(child)).toHaveLength(1);
		await rollback.finish("not-started");
		await rollback.finish("not-started");
		expect(await holds(child)).toBeUndefined();
		expect(writes).toBe(3);
	});

	it("propagates started and finish after one registry fails and retries only pending cleanup", async () => {
		await create(child, "local");
		const permit = await guard(child, parent).authorize(bash(child));
		const hold = await permit.commit((group) => group!);
		const write = policy.writeJsonAtomicSync;
		const broken = vi.spyOn(policy, "writeJsonAtomicSync").mockImplementation((file, state) => {
			if (file === registryFilePath(child.root)) throw new Error("child registry unavailable");
			write(file, state);
		});
		await expect(hold.started(process.pid)).rejects.toThrow(/unavailable/);
		expect(await holds(parent)).toMatchObject([{ groupPid: process.pid }]);
		await expect(hold.finish("gone")).rejects.toThrow(/unavailable/);
		expect(await holds(parent)).toBeUndefined();
		expect(await holds(child)).toHaveLength(1);
		broken.mockRestore();
		await hold.finish("gone");
		expect(await holds(child)).toBeUndefined();
	});

	it("orders overlapping group notifications outside all launch locks and retains independent holds", async () => {
		await create(child, "local");
		const resolver = guard(child, parent);
		const [one, two] = await Promise.all([resolver.authorize(bash(child)), resolver.authorize(bash(child))]);
		const [running] = await Promise.all([
			one.commit((group) => group!),
			two.commit((group) => Promise.all([group!.finish("gone"), group!.started(process.pid), group!.finish("gone")])),
		]);
		for (const store of [child, parent]) expect(await holds(store)).toHaveLength(1);
		await Promise.all([running.started(process.pid), running.finish("gone")]);
		for (const store of [child, parent]) expect(await holds(store)).toBeUndefined();
	});
});
