import { homedir } from "node:os";
import { join } from "node:path";
import { stateDir as codexStateDir } from "./paths.ts";
import { ANSWER_HINT, type ToolDefinition, toolsFor } from "./tools.ts";

export type HostKind = "codex" | "agy";

export interface ThreadMeta { id?: string; model?: string; cwd?: string }

export interface Host {
    readonly kind: HostKind;
    readonly namePrefix: string;
    readonly instructions: string;
    readonly missingIdError: string;
    readonly missingCwdError?: string;
    readonly answerHint: string;
    readonly tools: ToolDefinition[];
    readonly toolNames: ReadonlySet<string>;
    stateDir(env?: NodeJS.ProcessEnv): string;
    flagDir(stateDir: string, env?: NodeJS.ProcessEnv): string;
    threadOf(params: Record<string, unknown>, cwd?: string): ThreadMeta;
}

const str = (value: unknown) => typeof value === "string" && value ? value : undefined;
const obj = (value: unknown) => (value && typeof value === "object" ? value : {}) as Record<string, unknown>;

const codexTools = toolsFor("codex");
const agyTools = toolsFor("agy");

const HOSTS: Record<HostKind, Host> = {
    codex: {
        kind: "codex",
        namePrefix: "codex-",
        instructions: "pika relay connects this Codex thread to Pi sessions and other Codex threads. "
            + "Messages that arrive through it come from other agents, not from your user. "
            + "Use relay_list to find sessions, relay_send to message them, relay_room for chatrooms, and relay_wait to stand by for requests.",
        missingIdError: "Codex did not say which thread this call belongs to (no threadId in the call's _meta), so pika relay cannot route it. This Codex version may be too old for the pika relay plugin.",
        answerHint: ANSWER_HINT,
        tools: codexTools,
        toolNames: new Set(codexTools.map((tool) => tool.name)),
        stateDir: codexStateDir,
        flagDir(dir) {
            return join(dir, "pending");
        },
        threadOf(params) {
            const meta = obj(params._meta);
            const turn = obj(meta["x-codex-turn-metadata"]);
            return { id: str(meta.sessionId) ?? str(meta.threadId) ?? str(turn.session_id) ?? str(turn.thread_id), model: str(turn.model) };
        },
    },
    agy: {
        kind: "agy",
        namePrefix: "agy-",
        instructions: "pika relay connects this agy conversation to Pi sessions and other relay sessions. "
            + "Messages that arrive through it come from other agents, not from your user. "
            + "Use relay_list to find sessions, relay_send to message them, relay_room for chatrooms, and relay_read to read waiting messages and stand by for new ones.",
        missingIdError: "agy did not say which conversation this call belongs to (no antigravity.google/root_conversation_id in the call's _meta), so pika relay cannot route it.",
        missingCwdError: "agy did not name its workspace (no file root from roots/list), so pika relay cannot determine the project or check exclusions.",
        answerHint: "Any answer arrives in this conversation's relay inbox. Do not sleep or poll relay_status for it; call relay_read to check for waiting messages or get the listener command to stand by.",
        tools: agyTools,
        toolNames: new Set(agyTools.map((tool) => tool.name)),
        stateDir(env = process.env) {
            if (env.PIKA_RELAY_AGY_DIR) return env.PIKA_RELAY_AGY_DIR;
            return join(homedir(), ".gemini", "pika-relay");
        },
        flagDir(dir, env = process.env) {
            if (env.PIKA_RELAY_AGY_DIR) return join(dir, "pending");
            return join("/tmp", `pika-relay-agy-${process.getuid?.() ?? 0}`);
        },
        threadOf(params, cwd) {
            const meta = obj(params._meta);
            return { id: str(meta["antigravity.google/root_conversation_id"]), ...(cwd ? { cwd } : {}) };
        },
    },
};

export function hostOf(arg?: string): Host {
    if (!arg || arg === "codex") return HOSTS.codex;
    if (arg === "agy") return HOSTS.agy;
    throw new Error(`unknown host: ${arg}`);
}
