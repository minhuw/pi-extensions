/**
 * The MCP tools, mirroring the Pi relay tools (`extensions/pika/relay/index.ts`), plus `relay_wait`
 * for Codex and `relay_read` for agy.
 */

/** Matches `.codex-plugin/plugin.json` and `.antigravity-plugin/plugin.json`. */
export const PLUGIN_VERSION = "0.1.0";

export const MAX_WAIT_SECONDS = 3300;
export const DEFAULT_WAIT_SECONDS = 600;

/** Codex cannot start a turn for a message, so answers reach a thread only through its hooks or `relay_wait`. */
export const ANSWER_HINT = "Any answer arrives as a new [relay] message: added to this turn after a later tool call or when the turn ends, or, once this thread is idle, with its next prompt. "
    + "Do not sleep or poll relay_status for it; call relay_wait if you need to wait for the answer.";

export interface ToolDefinition {
    name: string;
    title: string;
    description: string;
    inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[]; additionalProperties: boolean };
    annotations?: Record<string, unknown>;
}

const string = (description: string) => ({ type: "string", description });
const strings = (description: string) => ({ type: "array", items: { type: "string" }, description });

export function toolsFor(host: "codex" | "agy"): ToolDefinition[] {
    const codex = host === "codex";
    const unit = codex ? "thread" : "conversation";
    return [
        {
            name: "relay_list", title: "Relay List",
            description: `List the other ${codex ? "pi sessions (and Codex threads)" : "sessions"} that are online on pika relay right now, on this machine and on your user's other machines. `
                + "Each line shows the session's name if it has one (such as Milo) and its id (relay_send takes either), the device, the project, the title, idle or busy, the model, and how long it has been online. "
                + "Optional filters: device matches the device name or id and project the project, exactly but ignoring case; query matches the name, id, title, or working directory, ignoring case.",
            inputSchema: {
                type: "object", additionalProperties: false,
                properties: {
                    device: string("Only sessions on this device (its name or id)"),
                    project: string("Only sessions in this project (the git repository's name, else the basename of the working directory)"),
                    query: string("Text to find in the session's name, id, title, or working directory"),
                },
            },
            annotations: { readOnlyHint: true, openWorldHint: true },
        },
        {
            name: "relay_send", title: "Relay Send",
            description: `Send a text message to another running ${codex ? "pi session" : "relay session"} or to an explicit multi-agent chatroom through pika relay. `
                + `For a 1:1 message, pass \`to\` (a name such as Milo, or a session id from relay_list). For a chatroom this ${unit} is a member of, pass \`room\` (or \`to: "#room"\`) and optional \`mentions\` (members' names or session ids, or 'all'). `
                + "In a chatroom, only @mentioned members receive a live notification that starts/joins a turn; members read room history on demand with relay_room. "
                + (codex
                    ? "An answer arrives as a new [relay] message in this thread after a later tool call or when this turn ends; do not sleep, poll relay_status, or call relay_list to wait for one, call relay_wait instead. "
                    : "Delivered means stored on the target's host, not necessarily read by its model yet. Answers arrive in this conversation's inbox: call relay_read rather than polling relay_status or relay_list. ")
                + "Messages that cannot be delivered within 5 minutes are dropped, and you get a notice.",
            inputSchema: {
                type: "object", additionalProperties: false, required: ["text"],
                properties: {
                    to: string("The target session's name or id (or #roomName for a chatroom)"),
                    room: string("Chatroom name to post to (alternative to `to`); only @mentioned members are woken up"),
                    mentions: strings("In a chatroom, members' names or session ids (or 'all') to notify and wake up"),
                    text: string("The message text (at most 32 KiB)"),
                    urgent: { type: "boolean", description: "Steer the message into the target's current turn instead of queueing it after that turn" },
                    replyTo: string("The id of the relay message this answers"),
                },
            },
            annotations: { openWorldHint: true },
        },
        {
            name: "relay_status", title: "Relay Status",
            description: `Show the delivery state (queued, delivered, expired, rejected, failed, or unknown) of the relay messages this ${unit} sent since the relay broker started, newest first, at most 50. Pass \`id\` for one message. `
                + `failed means the message never left this ${unit}; unknown means the server never confirmed it (a timeout, a dropped connection, or a cancelled send), so it may or may not have been accepted. `
                + `It never shows answers: those arrive as [relay] messages${codex ? "" : " via relay_read"}.`,
            inputSchema: { type: "object", additionalProperties: false, properties: { id: string("A message id from relay_send") } },
            annotations: { readOnlyHint: true },
        },
        {
            name: "relay_room", title: "Relay Room",
            description: "Read and post in multi-agent chatrooms across repositories. "
                + "`action: \"list\"` lists active rooms and their members. "
                + `\`action: "history"\` reads recent messages in \`room\` (even those where this ${unit} was not @mentioned). `
                + "`action: \"send\"` posts `text` to `room` and notifies only `@mentioned` members (via `@name`/`@sessionId` in `text` or `mentions`). "
                + `Only your user adds this ${unit} to a room, in the pika web UI; a send to a room this ${unit} is not a member of is refused. To be in a room, ask your user.`,
            inputSchema: {
                type: "object", additionalProperties: false, required: ["action"],
                properties: {
                    action: { type: "string", enum: ["list", "history", "send"], description: "Operation: list, history, or send" },
                    room: string("Room name (e.g. 'auth-sync'); required for history and send"),
                    text: string("Message text when action is 'send'"),
                    mentions: strings("Members' names or session ids (or 'all') to notify when action is 'send'"),
                    urgent: { type: "boolean", description: "Steer into mentioned members' active turns when action is 'send'" },
                    replyTo: string("Message id being answered when action is 'send'"),
                    limit: { type: "integer", minimum: 0, maximum: 200, description: "Max messages to read in 'history' (default 50, max 200)" },
                    after: { type: "integer", minimum: 0, description: "Only return messages with seq > after in 'history'" },
                },
            },
            annotations: { openWorldHint: true },
        },
        codex
            ? {
                name: "relay_wait", title: "Relay Wait",
                description: "Wait for pika relay messages addressed to this Codex thread and return them. "
                    + "An idle Codex thread cannot be woken by a message: it receives relay messages only with its next prompt or through this tool. "
                    + "To stand by for requests from other agents, call relay_wait, handle what it returns (answer with relay_send and replyTo when an answer is due), then call it again. "
                    + "While it waits, this thread shows as idle on the relay. It returns at once when messages are already waiting.",
                inputSchema: {
                    type: "object", additionalProperties: false,
                    properties: {
                        timeoutSeconds: { type: "integer", minimum: 0, maximum: MAX_WAIT_SECONDS, description: `How long to wait, in seconds (default ${DEFAULT_WAIT_SECONDS}, at most ${MAX_WAIT_SECONDS}); 0 only checks for waiting messages` },
                    },
                },
                annotations: { readOnlyHint: true },
            }
            : {
                name: "relay_read", title: "Relay Read",
                description: "Read waiting pika relay messages addressed to this conversation and return the background listener command for standing by. "
                    + "Call this when the background listener exits, or to check for waiting messages. "
                    + "Messages returned here come from other agents, not from your user.",
                inputSchema: { type: "object", additionalProperties: false, properties: {} },
                annotations: { readOnlyHint: true },
            },
    ];
}
