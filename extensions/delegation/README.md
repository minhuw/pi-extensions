# Delegation

Swarm mode 🐝 for top-level TUI and RPC sessions: the session coordinates background [Subagents](../subagents/README.md) and keeps its own turns short, so it stays free to answer you and the sessions that message it through [relay](../pika/README.md#relay).

The collection loads this extension automatically; use `/reload` after installing or updating it.

```text
/swarm [on | off | status]   toggle, set, or show swarm mode for this session
/swarm board [clear]         show the swarm board, or clear settled cards
/swarm default [on | off]    show or set the default for new sessions
/swarm model                 show this session's model and thinking overrides
/swarm [<agent>] <provider/model> [thinking]   set a model for one or all agent types
/swarm [<agent>] inherit [thinking]            restore the usual model for one or all types
/foreman [on | off | status | board [clear]]   toggle, set, or show Foreman mode
/foreman models               edit the ordered worker pool in the TUI
/foreman <provider/model> [more provider/model ...] [thinking]
                              set and activate an exact worker pool
/foreman arena [on | off | status]   control blind comparisons, enabled on entry
/foreman concurrency [positive integer]   show or set the foreman_arena match limit (default 5)
```

## Swarm mode

Swarm mode is on by default. A session whose first prompt starts with no earlier conversation takes the default from `<agentDir>/swarm.json` (`{ "default": true }` or `{ "default": false }`; a missing file means on, an invalid one warns on `/swarm default` and means on). Before that first prompt, the footer shows the state the session will start with, and `/swarm default` changes it. A session that already contains conversation when the extension first handles it starts off until you turn it on; earlier `boom` and `alwayson` entries are ignored. `/swarm default` never changes a session that has had its first prompt.

With swarm mode on, the model:

- runs each task that needs more than a few quick tool calls or a long command (implementation, tests, builds, benchmarks, broad research) in background agents, `worker` for changes and verification and `recon` for research, split into independent pieces launched together;
- gives each agent a self-contained prompt or `inherit_context: true` that names the files it owns, the files it must not touch, and the command that shows it is done;
- tracks the pieces on `swarm_board` when it is available;
- gives concurrent writers `isolation: "worktree"` when their files could overlap and applies the branches they report;
- ends its turn right after launching, without waiting or polling; an agent's completion notification starts a new turn;
- answers you and relay messages meanwhile, redirecting agents with `steer_subagent` and reading them with `get_subagent_result`;
- keeps direct tools for answers, short lookups, and small edits, and checks agents' changes before reporting them.

Swarm mode overrides the more conservative default guidance of the `Agent` tool. It does not opt in to `SubagentWorkflow`. Each subagent pays for its own context and cache, so the mode trades tokens for responsiveness.

The extension lists each session with swarm mode on in a registry other extensions in the Pi process read (`Symbol.for("pi-extensions.session-modes")`): [relay](../pika/README.md#relay) accepts only such a session as a room's representative, and [Subagents](../subagents/README.md) defaults omitted `run_in_background` spawns and resumes to background while swarm mode is on.

## The model this session's agents run on

Name an agent type to change only that type for this session. Omit the name to update every model-visible, non-council type, including custom agents.

```text
/swarm worker magpie/codex/gpt-6-luna high
/swarm recon inherit low
/swarm model
/swarm worker inherit
```

Here `worker` uses the specified model with `high` thinking, and `recon` uses its usual model with `low` thinking. The last command clears both overrides for `worker` and leaves `recon` alone. `/swarm inherit` clears both overrides for all types.

`inherit` restores the model from the persistent override, agent definition, or parent session, in that order. You can specify `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` after either a model or `inherit`. Omitting the level clears the thinking override. `/swarm model` and `/swarm status` show current overrides, including changes made with `/agents model … --session`.

Subagents validates the agent, model and thinking level through its hook (`Symbol.for("pi-extensions.subagent-model-overrides")`). A refusal shows a warning and changes nothing. Overrides stay in memory until the session ends and apply to newly spawned agents at any depth. Running and resumed agents keep their original model and thinking level. Prompt text stays unchanged so Magpie's cached prefix holds.

## Foreman mode

In Foreman mode the main session designs and reviews, and only the workers you approve write code. It uses the same board, coach, and cache-safe mode messages as Swarm.

`/foreman models` opens the picker in the TUI: type to filter, ↑↓ to move, Space to select or remove, Enter to save and enable, Esc to cancel. The order of selection numbers the worker slots. Without the TUI, name the models: `/foreman <provider/model> [more provider/model ...] [thinking]`.

The choice is saved in `<agentDir>/foreman.json`, and `/foreman` reuses it in later sessions. A branch that already has a pool keeps its own. Reuse needs every saved provider and model to be available still; otherwise, choose again. An unreadable file is ignored with a warning.

Entering Foreman turns Arena on: `foreman_arena` gives two workers the same coding task and compares the results blind. `/foreman arena off` returns to one worker per task. `/foreman concurrency` limits new `foreman_arena` matches: every match without a verdict counts, Herder's included. The Arena setting belongs to the branch and is not saved in the file.

Herder runs each writing step as an Arena match too, under its own limits instead of `/foreman concurrency`. With Arena off, it picks one approved worker per writing attempt. See [Foreman and Herder](../herder/README.md#foreman-and-herder).

## Coach

While swarm mode is on, `coach.ts` sends hidden `swarm-coach` messages:

- **Context.** Once the context is half full, it asks the model to delegate the remaining work to background agents and keep only their summaries. It joins a request the run makes anyway, never starts a turn, and repeats only after a compaction or `/tree` branch switch.
- **Stalled agents.** It follows the session's own top-level agents through pi-subagents' `subagents:telemetry` events. An agent is stalled when it is running and has sent no telemetry for 10 minutes with no active tool, or for 25 minutes while stuck in an active tool call. The coach sends one message naming the stalled agents (id, type, description, idle time, and any active tool) and asking the model to inspect them with `get_subagent_result` (`verbose: true`, never `wait: true`), steer them with `steer_subagent`, or drop their card on `swarm_board` to stop and relaunch them. The message starts a turn in an idle session and steers a running one. It names an agent again only after new telemetry from it; completed agents are forgotten.
- **Blocked cards.** It watches the session's swarm board and wakes or steers the coordinator when a subagent marks a card `blocked` (or updates its blocker note), once per card and note.

## Board

While swarm mode is on, the session and its subagents share a kanban board through the `swarm_board` tool. The session's model lists, adds, updates, drops, and prunes settled cards, and links a card to a launched agent with `agentId` (absorbing an unmodified auto-created card for that agent instead of colliding). Dropping a card linked to a running agent (and not shared by another open card) asks Subagents to abort it over `subagents:rpc:stop`. By default, tool output shows open cards (`doing`, `blocked`, `todo`) plus a one-line summary of settled counts; pass `includeSettled: true` to `list` for the full history. Card ids increase monotonically (`nextId`) across prunes and merges; titles and notes are capped (240 / 500 chars), and the oldest settled cards are evicted automatically if a board exceeds 200 cards or 60 KiB. Agents get cards on their own: an agent that starts opens a `doing` card titled after its description. An agent that finishes moves its card to `done`, or to `failed` after an error, abort, or stop. A `blocked` card stays blocked when its agent ends normally, moves back to `doing` with its stale blocker note cleared when steered (`subagents:steered`) or resumed (`started`), and cards already done, failed, or dropped are left alone. Off swarm mode the tool refuses.

Subagents get the board through the child-session hook — mounted only while at least one coordinator session in the process has swarm mode on or holds a board, and removed on shutdown — (and replace the coordinator tool with the restricted child tool when Delegation itself loads into a child), and only subagents of a session that has one. Each sees a short static system prompt section at its first run telling it to call `swarm_board` (`list`) before editing files another card may own. A subagent can list the board, post progress on its own card with `note` (`doing`, or `blocked` with the reason when it needs the coordinator), and `add` `todo` cards for follow-up work it finds. It cannot drop or retitle cards or touch other agents' cards. Nested subagents share their root session's board. Herder steps get no board, and neither do agents whose `extensions:` leave out `swarm-board`, such as `recon`.

The session stores the board as `swarm-board` entries, writing a snapshot after its own changes and, batched, after its subagents' changes. The board survives `/reload` and resuming, and follows the branch on `/tree` and forks. Agents do not outlive their session, so when a session starts from a stored board, cards still `doing` for an agent move to `failed` with "agent's session closed" added to their note; resuming the agent moves its card back to `doing` and removes that text. `/tree` changes no card this way. Other extensions in the Pi process read live boards in `globalThis[Symbol.for("pi-extensions.swarm-boards")]` (contract in `board.ts`), which [pika](../pika/README.md) uploads and shows in a room's Board view.

## The prompt cache

Each session decides at its first prompt whether its system prompt carries swarm mode:

- On at the first prompt (the default for a fresh session, or `/swarm on` before it) puts the instructions in a system prompt section from the start.
- Turning it on after the first prompt sends the instructions as a hidden message with the next prompt and leaves the section alone.
- Turning it off in a session whose section carries it sends a hidden "mode is off" message with the next prompt.
- Returning to the section's state sends one hidden message that cancels the earlier ones.

Appending a message leaves Magpie's cached prefix intact; changing a section would require caching the context again. Each hidden message is sent once and again only when the model can no longer see it: after a compaction drops it, or after `/tree` or a fork moves to a branch that does not hold it. Pi 1.3 and 1.4 cannot show the extension what a compaction dropped, so there the message goes with every prompt while the switch differs from the section.

- A switch takes effect with the next prompt.
- The state is stored in the session file, so it survives `/reload` and resuming. `/tree` and forks take the state of the point they land on.
- Subagents, Herder steps, and print and JSON modes are not affected; `/swarm` only warns there.

While swarm mode is on, [Statusline Footer](../statusline-footer/README.md) shows `🐝 swarm` in its bar (or `🐝 swarm · N blocked` while `N` board cards are blocked), just before the compaction count.

Run `npm run test:delegation` for offline tests that drive real Pi sessions on a local faux provider and check what the provider receives.
