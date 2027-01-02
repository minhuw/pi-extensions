/**
 * The plugin's MCP server: a minimal stdio JSON-RPC server that forwards relay tool calls to the
 * host's broker, naming the thread or conversation from each call's `_meta`.
 */
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { hostOf } from "./host.ts";
import { BrokerClient, connectBroker } from "./ipc.ts";
import { ensureFlagDir } from "./paths.ts";
import { PLUGIN_VERSION } from "./tools.ts";

const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const ROOTS_TIMEOUT_MS = 5_000;

type Id = string | number;
interface Message { jsonrpc?: string; id?: Id | null; method?: unknown; params?: Record<string, unknown>; result?: unknown; error?: unknown }
interface Call { cancelled: boolean; brokerId?: number; client?: BrokerClient }
interface ToolReply { text: string; isError: boolean; readIds?: string[] }

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const str = (value: unknown) => typeof value === "string" && value ? value : undefined;
const toolResult = (text: string, isError: boolean) => ({ content: [{ type: "text", text }], isError });

const host = hostOf(process.argv[2]);
const dir = host.stateDir();
const flags = host.flagDir(dir);
const calls = new Map<string, Call>();
const served = new Set<string>();
let broker: BrokerClient | undefined;
let connecting: Promise<BrokerClient> | undefined;
let reconnecting = false;
let nextServerId = 0;
let resolveWorkspace!: (cwd: string | undefined) => void;
let workspace: Promise<string | undefined> = new Promise((resolve) => { resolveWorkspace = resolve; });
let lastCwd: string | undefined;

process.stdout.on("error", () => {});

function write(message: Record<string, unknown>): Promise<boolean> {
    return new Promise((resolve) => {
        process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`, (error) => resolve(!error));
    });
}

function firstRootPath(result: unknown): string | undefined {
    const roots = result && typeof result === "object" ? (result as { roots?: unknown }).roots : undefined;
    const first = Array.isArray(roots) ? roots[0] : undefined;
    const uri = first && typeof first === "object" ? str((first as { uri?: unknown }).uri) : undefined;
    try { return uri ? fileURLToPath(uri) : undefined; } catch { return undefined; }
}

function requestRoots(): void {
    void write({ id: ++nextServerId, method: "roots/list" });
}

/** The broker connection, started (and the broker with it) when there is none. */
function brokerClient(): Promise<BrokerClient> {
    if (broker && !broker.closed) return Promise.resolve(broker);
    connecting ??= Promise.resolve()
        .then(() => {
            ensureFlagDir(flags);
            return connectBroker(dir, { spawn: true, timeoutMs: 5_000, host: host.kind });
        })
        .then((socket) => (broker = new BrokerClient(socket, () => reconnect())))
        .finally(() => { connecting = undefined; });
    return connecting;
}

/** Reconnects to the broker after an unexpected close (agy) and puts served conversations online again. */
function reconnect(): void {
    if (reconnecting || host.kind !== "agy" || !served.size) return;
    reconnecting = true;
    void (async () => {
        let delay = 200;
        try {
            for (;;) {
                try {
                    const client = await brokerClient();
                    await client.request("online", { threads: [...served], cwd: lastCwd });
                    return;
                } catch {
                    await new Promise<void>((resolve) => setTimeout(resolve, delay));
                    delay = Math.min(5_000, delay * 2);
                }
            }
        } finally {
            reconnecting = false;
        }
    })();
}

async function callTool(call: Call, params: Record<string, unknown>): Promise<{ result: unknown; commit?: () => Promise<void> } | undefined> {
    const name = str(params.name) ?? "";
    const args = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
    let cwd: string | undefined;
    if (host.missingCwdError) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        cwd = await Promise.race([
            workspace,
            new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ROOTS_TIMEOUT_MS); timer.unref(); }),
        ]).finally(() => clearTimeout(timer));
        if (call.cancelled) return undefined;
        if (!cwd) return { result: toolResult(host.missingCwdError, true) };
        lastCwd = cwd;
    }
    const thread = host.threadOf(params, cwd);
    if (!thread.id) return { result: toolResult(host.missingIdError, true) };
    const id = thread.id;
    try {
        const client = await brokerClient();
        if (call.cancelled) return undefined;
        if (host.kind === "agy") served.add(id);
        const reply = await client.request<ToolReply>("tool", { name, args, thread }, (brokerId) => { call.brokerId = brokerId; call.client = client; });
        const commit = reply.readIds?.length
            ? async () => { await client.request("consume", { thread: id, ids: reply.readIds }).catch(() => {}); }
            : undefined;
        return { result: toolResult(reply.text, reply.isError), commit };
    } catch (error) {
        return { result: toolResult(`The pika relay broker is unavailable: ${errorText(error)}.`, true) };
    }
}

async function handle(message: Message): Promise<void> {
    const method = typeof message.method === "string" ? message.method : undefined;
    const hasId = message.id !== undefined && message.id !== null;
    if (method === undefined) {
        if (hasId && nextServerId && message.id === nextServerId) {
            const cwd = message.error !== undefined ? undefined : firstRootPath(message.result);
            resolveWorkspace(cwd);
            workspace = Promise.resolve(cwd);
        }
        return;
    }
    const params = message.params && typeof message.params === "object" ? message.params : {};
    if (!hasId) {
        if (method === "notifications/cancelled") {
            const call = calls.get(String(params.requestId));
            if (!call) return;
            call.cancelled = true;
            if (call.client && call.brokerId !== undefined) void call.client.request("cancel", { target: call.brokerId }).catch(() => {});
        } else if (host.kind === "agy" && (method === "notifications/initialized" || method === "notifications/roots/list_changed")) {
            requestRoots();
        }
        return;
    }
    const id = message.id as Id;
    const key = String(id);
    switch (method) {
        case "initialize": {
            const requested = str(params.protocolVersion);
            void write({
                id, result: {
                    protocolVersion: requested && PROTOCOLS.includes(requested) ? requested : PROTOCOLS[0],
                    capabilities: { tools: { listChanged: false } },
                    serverInfo: { name: "pika-relay", title: "Pika Relay", version: PLUGIN_VERSION },
                    instructions: host.instructions,
                },
            });
            return;
        }
        case "ping": void write({ id, result: {} }); return;
        case "tools/list": void write({ id, result: { tools: host.tools } }); return;
        // Codex asks for resources even from servers that declare none; an empty list keeps its log quiet.
        case "resources/list": void write({ id, result: { resources: [] } }); return;
        case "resources/templates/list": void write({ id, result: { resourceTemplates: [] } }); return;
        case "tools/call": {
            if (!host.toolNames.has(str(params.name) ?? "")) {
                void write({ id, error: { code: -32602, message: `Unknown tool: ${String(params.name)}` } });
                return;
            }
            const call: Call = { cancelled: false };
            calls.set(key, call);
            let outcome: { result: unknown; commit?: () => Promise<void> } | undefined;
            try { outcome = await callTool(call, params); } finally { calls.delete(key); }
            // A cancelled request gets no response, as MCP asks, and consumes no read messages.
            if (!call.cancelled && outcome !== undefined) {
                if (await write({ id, result: outcome.result })) await outcome.commit?.();
            }
            return;
        }
        default:
            void write({ id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", (line) => {
    if (!line.trim()) return;
    let message: Message;
    try { message = JSON.parse(line) as Message; } catch {
        void write({ id: null, error: { code: -32700, message: "Parse error" } });
        return;
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) return;
    void handle(message).catch((error) => process.stderr.write(`pika-relay: ${errorText(error)}\n`));
});
input.on("close", () => {
    broker?.close();
    process.exit(0);
});
