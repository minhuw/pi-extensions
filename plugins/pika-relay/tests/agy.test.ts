import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inboxPath, pendingPath, socketPath } from "../src/paths.ts";
import { alive, DIST, Env, FakeRelay, Mcp, PLUGIN, sleep, TOKEN, waitFor } from "./support.ts";

const A = "aaaa1111-0000-7000-8000-00000000000a";
const B = "bbbb2222-0000-7000-8000-00000000000b";

let env: Env;
let relay: FakeRelay;
const mcps: Mcp[] = [];
const listeners: ChildProcess[] = [];

beforeEach(async () => {
    env = await Env.create();
    relay = await new FakeRelay().start();
    await env.configure({ url: relay.url, token: TOKEN });
});

afterEach(async () => {
    for (const child of listeners.splice(0)) if (child.exitCode === null) child.kill("SIGKILL");
    for (const server of mcps.splice(0)) await server.close();
    await env.cleanup();
    await relay.stop();
});

async function mcp(options?: { cwd?: string; roots?: string[]; extra?: Record<string, string> }): Promise<Mcp> {
    const server = new Mcp(env, "agy", options);
    mcps.push(server);
    await server.initialize();
    return server;
}

function listenerCommand(text: string): string {
    const cmd = text.trimEnd().split("\n").at(-1) ?? "";
    expect(cmd.startsWith("until [ -e ")).toBe(true);
    return cmd;
}

function startListener(command: string): { child: ChildProcess; exited: Promise<{ code: number | null; stdout: string }> } {
    const child = spawn("sh", ["-c", command], { stdio: ["ignore", "pipe", "pipe"] });
    listeners.push(child);
    let stdout = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { stdout += chunk; });
    const exited = new Promise<{ code: number | null; stdout: string }>((resolve) => {
        child.once("exit", (code) => resolve({ code, stdout }));
    });
    return { child, exited };
}

describe("agy", () => {
    it("wakes only the addressed conversation's listener, clears its flag after relay_read, and tracks hops", async () => {
        const mcpA = await mcp();
        const mcpB = await mcp();
        const initA = await mcpA.call(A, "relay_read");
        const initB = await mcpB.call(B, "relay_read");
        expect(initA.isError).toBe(false);
        expect(initB.isError).toBe(false);
        await waitFor(() => relay.online(A), "A online");
        await waitFor(() => relay.online(B), "B online");
        expect(relay.hellos(A)[0]).toMatchObject({ id: A, name: "agy-aaaa1111", cwd: env.cwd, project: "project", state: "idle" });

        const watchA = startListener(listenerCommand(initA.text));
        const watchB = startListener(listenerCommand(initB.text));
        await sleep(250);
        expect(watchA.child.exitCode).toBeNull();
        expect(watchB.child.exitCode).toBeNull();

        relay.push(A, { text: "hello A", hops: 3 });
        const doneA = await watchA.exited;
        expect(doneA.code).toBe(0);
        expect(doneA.stdout).toContain("relay_read");
        expect(watchB.child.exitCode).toBeNull();

        const readA = await mcpA.call(A, "relay_read");
        expect(readA.isError).toBe(false);
        expect(readA.text).toContain("hello A");
        // The flag goes first, then the inbox.
        await waitFor(() => !existsSync(pendingPath(env.stateDir, A)) && !existsSync(inboxPath(env.stateDir, A)), "A flag and inbox removed");
        expect(watchB.child.exitCode).toBeNull();
        expect(relay.online(A)?.session?.state).toBe("idle");

        // Hops continue from the read message, then reset to 0 on an empty relay_read.
        expect((await mcpA.call(A, "relay_send", { to: B, text: "from A" })).isError).toBe(false);
        expect(relay.routed.at(-1)?.hops).toBe(4);
        expect((await watchB.exited).code).toBe(0);
        expect((await mcpA.call(A, "relay_read")).isError).toBe(false);
        expect((await mcpA.call(A, "relay_send", { to: B, text: "fresh" })).isError).toBe(false);
        expect(relay.routed.at(-1)?.hops).toBe(1);
    });

    it("keeps two conversations through one MCP server apart and maps subagents to their root conversation", async () => {
        const server = await mcp();
        await server.call(A, "relay_read");
        await server.call(B, "relay_read");
        await waitFor(() => relay.online(A) && relay.online(B), "A and B online");

        const id = relay.push(A, { text: "private to A" });
        await relay.waitForAck(A, id);

        const readB = await server.call(B, "relay_read");
        expect(readB.isError).toBe(false);
        expect(readB.text).not.toContain("private to A");
        expect(existsSync(pendingPath(env.stateDir, A))).toBe(true);

        const readSub = await server.call(A, "relay_read", {}, "subagent-conv-1");
        expect(readSub.isError).toBe(false);
        expect(readSub.text).toContain("private to A");
        await waitFor(() => !existsSync(pendingPath(env.stateDir, A)), "A flag removed");
        expect(relay.online("subagent-conv-1")).toBeUndefined();
    });

    it("acks unread messages, survives a broker kill, recreates a missing flag, and comes back online without a tool call", async () => {
        const server = await mcp();
        const first = await server.call(A, "relay_read");
        const cmd = listenerCommand(first.text);
        await waitFor(() => relay.online(A), "A online");

        const id = relay.push(A, { text: "survive kill" });
        await relay.waitForAck(A, id);
        const oldPid = env.brokerPid()!;
        process.kill(oldPid, "SIGKILL");
        await waitFor(() => !alive(oldPid), "old broker dead");
        rmSync(pendingPath(env.stateDir, A), { force: true });

        await waitFor(() => {
            const pid = env.brokerPid();
            return pid !== undefined && pid !== oldPid && alive(pid) && Boolean(relay.online(A));
        }, "new broker and A back online");
        expect(relay.hellos(A).at(-1)).toMatchObject({ cwd: env.cwd, project: "project" });
        await waitFor(() => existsSync(pendingPath(env.stateDir, A)), "flag recreated");

        const watch = startListener(cmd);
        expect((await watch.exited).code).toBe(0);

        const after = await server.call(A, "relay_read");
        expect(after.isError).toBe(false);
        expect(after.text).toContain("survive kill");
        await waitFor(() => !existsSync(pendingPath(env.stateDir, A)), "flag removed");
    });

    it("keeps messages on cancelled or failed hand-over, and preserves messages arriving between read and remove", async () => {
        const seed = await mcp();
        await seed.call(A, "relay_read");
        await waitFor(() => relay.online(A), "A online");
        const cancelledMsg = relay.push(A, { text: "keep on cancel", hops: 5 });
        await relay.waitForAck(A, cancelledMsg);
        await seed.close();
        await waitFor(async () => !relay.online(A) && (await env.inspect()).length === 0, "A offline");

        // Cancelled while the broker already has the call (waiting to connect): no response, message and flag stay.
        const stalled: ServerResponse[] = [];
        const stall = createServer((_req, res) => { stalled.push(res); });
        await new Promise<void>((resolve) => stall.listen(0, "127.0.0.1", resolve));
        const stallUrl = `http://127.0.0.1:${(stall.address() as AddressInfo).port}`;
        const server = await mcp();
        try {
            await env.configure({ url: stallUrl, token: TOKEN });
            const pending = server.callAsync(A, "relay_read");
            await waitFor(
                async () => stalled.length > 0 && (await env.inspect()).find((thread) => thread.id === A)?.connection === "connecting",
                "broker waiting to connect for relay_read",
            );
            server.send({ method: "notifications/cancelled", params: { requestId: pending.id, reason: "esc" } });
            await server.request("ping").response;
            await sleep(200);
            expect(server.responses.has(pending.id)).toBe(false);
            expect(existsSync(pendingPath(env.stateDir, A))).toBe(true);
            expect((await env.inspect()).find((thread) => thread.id === A)?.hops).toBe(0);
        } finally {
            await env.configure({ url: relay.url, token: TOKEN });
            for (const res of stalled) res.destroy();
            stall.closeAllConnections();
            await new Promise<void>((resolve) => stall.close(() => resolve()));
        }
        expect((await server.call(A, "relay_read")).text).toContain("keep on cancel");
        await waitFor(() => !existsSync(pendingPath(env.stateDir, A)), "flag removed after read");
        await waitFor(() => relay.online(A), "A online");

        // Message arriving between reading and removing stays.
        const m1 = relay.push(A, { text: "first msg" });
        await relay.waitForAck(A, m1);
        const client = await env.broker();
        try {
            const read = await client.request<{ text: string; isError: boolean; readIds?: string[] }>("tool", {
                name: "relay_read", args: {}, thread: { id: A, cwd: env.cwd },
            });
            expect(read.readIds).toEqual([m1]);
            expect(existsSync(pendingPath(env.stateDir, A))).toBe(true);

            const m2 = relay.push(A, { text: "second msg" });
            await relay.waitForAck(A, m2);
            await client.request("consume", { thread: A, ids: read.readIds });
        } finally {
            client.close();
        }
        expect(existsSync(pendingPath(env.stateDir, A))).toBe(true);
        const remaining = await server.call(A, "relay_read");
        expect(remaining.text).toContain("second msg");
        expect(remaining.text).not.toContain("first msg");
        await waitFor(() => !existsSync(pendingPath(env.stateDir, A)), "flag removed after second read");

        // Failed stdout hand-over (broken pipe): broker ran relay_read, but message stays.
        const m3 = relay.push(A, { text: "keep on broken stdout", hops: 7 });
        await relay.waitForAck(A, m3);
        server.child.stdout.destroy();
        await sleep(25);
        const meta = { "antigravity.google/root_conversation_id": A, "antigravity.google/conversation_id": A };
        server.send({ id: 9002, method: "tools/call", params: { name: "relay_read", arguments: {}, _meta: meta } });
        await waitFor(async () => (await env.inspect()).find((thread) => thread.id === A)?.hops === 7, "broker ran relay_read");
        await sleep(150);
        expect(existsSync(pendingPath(env.stateDir, A))).toBe(true);
        await server.close();

        const server2 = await mcp();
        expect((await server2.call(A, "relay_read")).text).toContain("keep on broken stdout");
        await waitFor(() => !existsSync(pendingPath(env.stateDir, A)), "flag removed after recovery");
    });

    it("reads a message appended after a torn inbox line and clears its flag", async () => {
        const server = await mcp();
        await server.call(A, "relay_read");
        await waitFor(() => relay.online(A), "A online");

        writeFileSync(inboxPath(env.stateDir, A), '{"kind":"message","id":"torn');
        const id = relay.push(A, { text: "after torn line" });
        await relay.waitForAck(A, id);

        const read = await server.call(A, "relay_read");
        expect(read.isError).toBe(false);
        expect(read.text).toContain("after torn line");
        // The flag goes first, then the inbox.
        await waitFor(() => !existsSync(pendingPath(env.stateDir, A)) && !existsSync(inboxPath(env.stateDir, A)), "flag and inbox removed after torn line");
    });

    it("reconnects an idle conversation without a tool call after 4401 and a new token in pika.json", async () => {
        const server = await mcp({ extra: { PIKA_RELAY_BROKER_IDLE_MS: "1000" } });
        await server.call(A, "relay_read");
        await waitFor(() => relay.online(A), "A online");

        relay.tokens.delete(TOKEN);
        relay.close(A, 4401);
        await waitFor(
            async () => !relay.online(A) && (await env.inspect()).find((thread) => thread.id === A)?.connection === "stopped",
            "A stopped after 4401",
        );

        const nextToken = "relay-new-token";
        relay.tokens.add(nextToken);
        await env.configure({ url: relay.url, token: nextToken });
        await waitFor(() => relay.online(A), "A online again with new token");
    });

    it("stays invisible before the first tool call, goes offline when MCP ends, and enforces exclude and flag dir checks", async () => {
        const server = await mcp();
        const list = await server.request("tools/list").response;
        expect(list.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["relay_list", "relay_send", "relay_status", "relay_room", "relay_read"]);
        const noMeta = await server.request("tools/call", { name: "relay_read", arguments: {} }).response;
        expect(noMeta.result.isError).toBe(true);
        expect(env.brokerPid()).toBeUndefined();
        expect(relay.upgrades).toEqual([]);

        await server.call(A, "relay_read");
        await waitFor(() => relay.online(A), "A online");
        await server.close();
        await waitFor(() => !relay.online(A), "A offline after MCP closes");

        // When the relay refuses the connection, relay_read reports that it is not connected.
        relay.onHello = () => 4401;
        const refused = await mcp();
        const down = await refused.call(A, "relay_read");
        expect(down.isError).toBe(false);
        expect(down.text).toContain("NOT connected");
        await refused.close();
        relay.onHello = undefined;

        // Non-directory flag path fails without starting a broker.
        const badState = join(env.root, "bad");
        mkdirSync(badState, { recursive: true });
        writeFileSync(join(badState, "pending"), "not a dir");
        const bad = await mcp({ extra: { PIKA_RELAY_AGY_DIR: badState } });
        expect((await bad.call(B, "relay_read")).isError).toBe(true);
        expect(existsSync(socketPath(badState))).toBe(false);

        // A client that names no workspace root fails without going online.
        const noRoot = await mcp({ roots: [] });
        const missingRoot = await noRoot.call(B, "relay_read");
        expect(missingRoot.isError).toBe(true);
        expect(missingRoot.text).toContain("workspace");
        expect(relay.hellos(B)).toEqual([]);

        // Excluded workspace stays offline (even though the server runs in PLUGIN).
        await env.configure({ url: relay.url, token: TOKEN, exclude: [env.cwd] });
        const excluded = await mcp();
        const excludedRes = await excluded.call(B, "relay_read");
        expect(excludedRes.isError).toBe(true);
        expect(excludedRes.text).toContain("excluded");
        expect(relay.hellos(B)).toEqual([]);
    });

    it("ships matching Codex and agy manifests that point at existing files", () => {
        const codex = JSON.parse(readFileSync(join(PLUGIN, ".codex-plugin/plugin.json"), "utf8"));
        const agy = JSON.parse(readFileSync(join(PLUGIN, ".antigravity-plugin/plugin.json"), "utf8"));
        expect(agy.$schema).toBe("https://antigravity.google/schemas/v1/plugin.json");
        expect(agy.name).toBe(codex.name);
        expect(agy.version).toBe(codex.version);
        expect(readFileSync(join(DIST, "tools.js"), "utf8")).toContain(`PLUGIN_VERSION = "${agy.version}"`);

        const mcpConfig = JSON.parse(readFileSync(join(PLUGIN, "mcp_config.json"), "utf8"));
        const server = mcpConfig.mcpServers.pika_relay;
        expect(server.command).toBe("node");
        expect(server.args).toEqual(["${PLUGIN_ROOT}/dist/mcp.js", "agy"]);
        expect(statSync(server.args[0].replace("${PLUGIN_ROOT}", PLUGIN)).isFile()).toBe(true);
        expect(statSync(join(PLUGIN, "skills/pika-relay/SKILL.md")).isFile()).toBe(true);
        expect(existsSync(join(PLUGIN, "hooks.json"))).toBe(false);
    });
});
