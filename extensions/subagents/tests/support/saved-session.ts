import { writeFileSync } from "node:fs";

/**
 * A child session file a finished run left behind: spawned by `parentSession`,
 * on `faux/faux-saved` at thinking level `high`, with one exchange so pi treats
 * it as an existing conversation.
 */
export function writeSavedSession(file: string, cwd: string, parentSession: string): string {
  const timestamp = "2026-01-01T00:00:00.000Z";
  const entries = [
    { type: "session", version: 3, id: "child-saved", cwd, timestamp, parentSession },
    { type: "model_change", id: "e1", parentId: null, timestamp, provider: "faux", modelId: "faux-saved" },
    { type: "thinking_level_change", id: "e2", parentId: "e1", timestamp, thinkingLevel: "high" },
    { type: "message", id: "e3", parentId: "e2", timestamp, message: { role: "user", content: "first task", timestamp: 0 } },
  ];
  writeFileSync(file, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
  return file;
}
