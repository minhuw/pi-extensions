// Boots the REAL extension (src/index.ts) against a pi package that declares
// subagents, so the wiring between pi's settings, `session_start`'s project-trust
// read, and the `Agent` tool's type list is exercised end to end.
//
// The unit tests cover discovery and precedence directly; what only shows up
// here is the ordering problem the extension actually has — agents are
// registered at activation, hundreds of lines before any context exists, so the
// trust answer that decides whether a project's `packages[]` is visible arrives
// afterwards.

import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir, ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAgentConfig, getAllTypes } from "../src/agent-types.js";
import { loadCustomAgents } from "../src/custom-agents.js";
import { getSubagentHost } from "../src/host-registry.js";
import subagentsExtension from "../src/index.js";
import { packageNameForPath, resetPackageState, setPackageAgentsGate, setPackageWorkflowsGate } from "../src/package-resources.js";
import { trustsChildProject } from "../src/project-trust.js";
import * as saved from "../src/workflow/saved.js";
import { type BootedPi, ctx, type Hermetic, hermeticDir, makePi, trustProject } from "./helpers/boot-extension.js";

const listSavedWorkflows = (cwd: string) => saved.listSavedWorkflows(ctx({ cwd }));
const readSavedWorkflow = (name: string, cwd: string) => saved.readSavedWorkflow(name, ctx({ cwd }));

const AGENT = "---\nname: pkg-researcher\ndescription: From a package\ntools: read, grep\n---\nYou research.\n";

describe("package-provided agents, wired through the extension", () => {
  let env: Hermetic;
  let booted: BootedPi;

  beforeEach(() => {
    resetPackageState();
  });

  afterEach(() => {
    env?.restore();
    resetPackageState();
    vi.restoreAllMocks();
  });

  /** Build a package on disk under the hermetic dir and return its root. */
  function makePackage(name = "demo-subagents"): string {
    const root = join(env.dir, "packages", name);
    mkdirSync(join(root, "agents"), { recursive: true });
    mkdirSync(join(root, "workflows"), { recursive: true });
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        name,
        version: "1.0.0",
        pi: { subagents: { agents: ["./agents"], workflows: ["./workflows"] } },
      }),
    );
    writeFileSync(join(root, "agents", "pkg-researcher.md"), AGENT);
    writeFileSync(
      join(root, "workflows", "pkg-flow.js"),
      "export const meta = { name: 'pkg-flow', description: 'shipped in a package' }\nreturn 'ok'\n",
    );
    return root;
  }

  /** A package that excludes one of the files inside a directory it includes. */
  function makeExcludingPackage(name = "excluding-subagents"): string {
    const root = join(env.dir, "packages", name);
    mkdirSync(join(root, "agents"), { recursive: true });
    mkdirSync(join(root, "workflows"), { recursive: true });
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        name,
        version: "1.0.0",
        pi: {
          subagents: {
            agents: ["./agents", "!./agents/wip.md"],
            workflows: ["./workflows", "!./workflows/wip-flow.js"],
          },
        },
      }),
    );
    writeFileSync(join(root, "agents", "pkg-researcher.md"), AGENT);
    writeFileSync(join(root, "agents", "wip.md"), "---\nname: pkg-wip\ndescription: unfinished\n---\nWIP.\n");
    const meta = (n: string) => `export const meta = { name: '${n}', description: 'd' }\n`;
    writeFileSync(join(root, "workflows", "pkg-flow.js"), meta("pkg-flow"));
    writeFileSync(join(root, "workflows", "wip-flow.js"), meta("wip-flow"));
    return root;
  }

  /** Write pi's own settings (not ours) at the given scope. */
  function writePiSettings(scope: "user" | "project", packages: string[]): void {
    const path = scope === "user"
      ? join(process.env.PI_CODING_AGENT_DIR as string, "settings.json")
      : join(env.dir, ".pi", "settings.json");
    mkdirSync(join(path, "..").toString(), { recursive: true });
    writeFileSync(path, JSON.stringify({ packages }));
  }

  /** Activate the extension, without starting a session. */
  async function activate(): Promise<void> {
    booted = makePi();
    subagentsExtension(booted.pi);
  }

  /** Activate the extension and run its `session_start` handler. */
  async function boot(projectTrusted: boolean): Promise<void> {
    await activate();
    await booted.lifecycle.get("session_start")?.(
      { type: "session_start", reason: "startup" },
      ctx({ isProjectTrusted: () => projectTrusted }),
    );
  }

  it("does not discover package agents or workflows without an opt-in", async () => {
    env = hermeticDir();
    writePiSettings("user", [makePackage()]);
    await boot(false);
    expect(getAllTypes()).not.toContain("pkg-researcher");
    expect(listSavedWorkflows(env.dir)).not.toContain("pkg-flow");
  });

  it("registers an agent from a package in pi's user settings", async () => {
    env = hermeticDir({ globalSettings: { packageAgents: true, packageWorkflows: true } });
    writePiSettings("user", [makePackage()]);

    await boot(false);
    expect(getAllTypes()).toContain("pkg-researcher");
  });

  it("traces the loaded agent back to the package that declared it", async () => {
    // `/agents` names the package by mapping the loaded `sourcePath` onto a
    // package root. Nothing in the loader guarantees that relationship, so it is
    // asserted end to end rather than assumed: if the loader ever canonicalized
    // or rewrote the paths it walks, the badge would lose its name silently.
    env = hermeticDir({ globalSettings: { packageAgents: true, packageWorkflows: true } });
    const root = makePackage();
    writePiSettings("user", [root]);

    await boot(false);
    const cfg = getAgentConfig("pkg-researcher");
    expect(cfg?.source).toBe("package");
    expect(cfg?.sourcePath).toBeDefined();
    expect(packageNameForPath(cfg?.sourcePath ?? "", process.cwd())).toBe("demo-subagents");
  });

  it("offers it to the model in the Agent tool's type list", async () => {
    env = hermeticDir({ globalSettings: { packageAgents: true, packageWorkflows: true } });
    writePiSettings("user", [makePackage()]);

    await boot(false);
    const agentTool = booted.tools.get("Agent");
    const spec = JSON.stringify(agentTool?.description ?? "") + JSON.stringify(agentTool?.parameters ?? {});
    expect(spec).toContain("pkg-researcher");
  });

  it("does not register one from an untrusted project's settings", async () => {
    env = hermeticDir({ globalSettings: { packageAgents: true, packageWorkflows: true } });
    writePiSettings("project", [makePackage()]);

    await boot(false);
    expect(getAllTypes()).not.toContain("pkg-researcher");
  });

  it("registers one from a trusted project's settings, after session_start", async () => {
    env = hermeticDir({ globalSettings: { packageAgents: true, packageWorkflows: true } });
    writePiSettings("project", [makePackage()]);

    // Activation runs before any context exists, so the trust answer only
    // arrives with `session_start` — the agent must appear on that reload, not
    // stay missing until the next `Agent` call.
    await boot(true);
    expect(getAllTypes()).toContain("pkg-researcher");
  });

  it("honours packageAgents: false from our own settings", async () => {
    env = hermeticDir({ globalSettings: { packageAgents: false, packageWorkflows: true } });
    writePiSettings("user", [makePackage()]);

    await boot(false);
    expect(getAllTypes()).not.toContain("pkg-researcher");
  });

  it("honours an allowlist that names a different package", async () => {
    env = hermeticDir({ globalSettings: { packageAgents: ["something-else"] } });
    writePiSettings("user", [makePackage()]);

    await boot(false);
    expect(getAllTypes()).not.toContain("pkg-researcher");
  });

  it("honours an allowlist that names this package by its short name", async () => {
    env = hermeticDir({ globalSettings: { packageAgents: ["demo-subagents"] } });
    writePiSettings("user", [makePackage()]);

    await boot(false);
    expect(getAllTypes()).toContain("pkg-researcher");
  });

  // The gates are read from settings twice: once directly at boot, and again
  // through `applyAndEmitLoaded`'s appliers. The second read is too late for the
  // registration that happens at activation, which is what these two pin.
  describe("the gate applies to the activation-time load, not just the first session", () => {
    it("keeps package agents out of the registry before any session starts", async () => {
      env = hermeticDir({ globalSettings: { packageAgents: false, packageWorkflows: true } });
      writePiSettings("user", [makePackage()]);

      await activate();
      expect(getAllTypes()).not.toContain("pkg-researcher");
    });

    it("does not abort a strict activation over a package file it was told to ignore", async () => {
      // `strictAgentFiles` makes an unparseable agent file throw at activation,
      // by design — a checked-in `.pi/agents/` should fail loudly. A package the
      // user switched off is not theirs to fix, so it must not be read at all.
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        env = hermeticDir({ globalSettings: { strictAgentFiles: true, packageAgents: false } });
        const root = makePackage();
        writeFileSync(join(root, "agents", "broken.md"), "---\nname: [unclosed\n---\nBody.");
        writePiSettings("user", [root]);

        await expect(activate()).resolves.toBeUndefined();
      } finally {
        warn.mockRestore();
      }
    });
  });

  // The workflow resolver reads the `packageWorkflows` gate out of the module
  // state this extension sets at boot, rather than taking it as a parameter
  // through four call layers. That only holds while there is exactly one module
  // instance — which is what booting the real extension here checks.
  describe("workflows", () => {
    it("resolves a saved name against a package's declared directory", async () => {
      env = hermeticDir({ globalSettings: { packageAgents: true, packageWorkflows: true } });
      writePiSettings("user", [makePackage()]);

      await boot(false);
      expect(listSavedWorkflows(env.dir)).toContain("pkg-flow");
      expect(readSavedWorkflow("pkg-flow", env.dir).ok).toBe(true);
    });

    it("stops resolving it once packageWorkflows is off", async () => {
      env = hermeticDir({ globalSettings: { packageAgents: true, packageWorkflows: false } });
      writePiSettings("user", [makePackage()]);

      await boot(false);
      expect(listSavedWorkflows(env.dir)).not.toContain("pkg-flow");
      expect(readSavedWorkflow("pkg-flow", env.dir).ok).toBe(false);
    });

    it("gates workflows separately from agents", async () => {
      env = hermeticDir({ globalSettings: { packageAgents: true, packageWorkflows: false } });
      writePiSettings("user", [makePackage()]);

      await boot(false);
      expect(getAllTypes()).toContain("pkg-researcher");
      expect(listSavedWorkflows(env.dir)).not.toContain("pkg-flow");
    });
  });

  // `!` is only useful as a per-file exclusion: excluding a whole entry is the
  // same as not listing it. The file it names lives inside a directory that is
  // not enumerated until load time, so the exclusion has to survive that far.
  describe("! manifest exclusions", () => {
    it("keeps an excluded agent out while its siblings load", async () => {
      env = hermeticDir({ globalSettings: { packageAgents: true, packageWorkflows: true } });
      writePiSettings("user", [makeExcludingPackage()]);

      await boot(false);
      expect(getAllTypes()).toContain("pkg-researcher");
      expect(getAllTypes()).not.toContain("pkg-wip");
    });

    it("keeps an excluded workflow from resolving by name", async () => {
      env = hermeticDir({ globalSettings: { packageAgents: true, packageWorkflows: true } });
      writePiSettings("user", [makeExcludingPackage()]);

      await boot(false);
      expect(listSavedWorkflows(env.dir)).toContain("pkg-flow");
      expect(listSavedWorkflows(env.dir)).not.toContain("wip-flow");
      expect(readSavedWorkflow("wip-flow", env.dir).ok).toBe(false);
    });

    it("does not let one package's exclusion reach another's files", async () => {
      // Exclusions are absolute paths, so they can only match inside the package
      // that wrote them — but they share one set across packages, so check it.
      env = hermeticDir({ globalSettings: { packageAgents: true, packageWorkflows: true } });
      writePiSettings("user", [makeExcludingPackage(), makePackage("other-subagents")]);

      await boot(false);
      expect(listSavedWorkflows(env.dir)).toContain("pkg-flow");
      expect(getAllTypes()).toContain("pkg-researcher");
    });
  });

  // A declared workflow *file* has no directory for a name lookup. Standing its
  // parent in as a root would make every sibling `.js` resolvable, which is the
  // opposite of the rule the feature rests on: a package contributes what it
  // names, and nothing else.
  describe("a workflow declared as a single file", () => {
    /** A package declaring one workflow file, with an undeclared one beside it. */
    function makeFileDeclaringPackage(): string {
      const root = join(env.dir, "packages", "file-decl");
      mkdirSync(root, { recursive: true });
      const meta = (n: string) => `export const meta = { name: '${n}', description: 'd' }\n`;
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ name: "file-decl", version: "1.0.0", pi: { subagents: { workflows: ["./declared.js"] } } }),
      );
      writeFileSync(join(root, "declared.js"), meta("declared"));
      writeFileSync(join(root, "internal.js"), meta("internal"));
      return root;
    }

    it("resolves the declared file by name", async () => {
      env = hermeticDir({ globalSettings: { packageAgents: true, packageWorkflows: true } });
      writePiSettings("user", [makeFileDeclaringPackage()]);

      await boot(false);
      expect(readSavedWorkflow("declared", env.dir).ok).toBe(true);
    });

    it("refuses a declared file with no meta declaration, rather than running it", async () => {
      env = hermeticDir({ globalSettings: { packageAgents: true, packageWorkflows: true } });
      const root = makeFileDeclaringPackage();
      writeFileSync(join(root, "declared.js"), "return 'not a workflow'\n");
      writePiSettings("user", [root]);

      await boot(false);
      const found = readSavedWorkflow("declared", env.dir);
      expect(found.ok).toBe(false);
      expect(found.ok ? "" : found.message).toContain("is not a workflow script");
    });

    it("leaves the undeclared sibling unreachable", async () => {
      env = hermeticDir({ globalSettings: { packageAgents: true, packageWorkflows: true } });
      writePiSettings("user", [makeFileDeclaringPackage()]);

      await boot(false);
      expect(listSavedWorkflows(env.dir)).toEqual(["declared"]);
      expect(readSavedWorkflow("internal", env.dir).ok).toBe(false);
    });

    it("still loses the name to a local script", async () => {
      env = hermeticDir({ globalSettings: { packageAgents: true, packageWorkflows: true } });
      writePiSettings("user", [makeFileDeclaringPackage()]);
      mkdirSync(join(env.dir, ".pi", "workflows"), { recursive: true });
      writeFileSync(
        join(env.dir, ".pi", "workflows", "declared.js"),
        "export const meta = { name: 'declared', description: 'mine' }\n",
      );

      await boot(true);
      const found = readSavedWorkflow("declared", env.dir);
      expect(found.ok && found.path).toBe(join(env.dir, ".pi", "workflows", "declared.js"));
    });

    it("is gated by packageWorkflows like any other package script", async () => {
      env = hermeticDir({ globalSettings: { packageAgents: true, packageWorkflows: false } });
      writePiSettings("user", [makeFileDeclaringPackage()]);

      await boot(false);
      expect(readSavedWorkflow("declared", env.dir).ok).toBe(false);
    });
  });

  // The `Agent` tool's description — the list of types the model is told about —
  // is built once at activation, before any session context exists. Correcting
  // project trust on `session_start` is therefore too late for it: the agent
  // would be dispatchable but never advertised. `seedProjectTrust` reads pi's
  // saved decision so the common case is right from the first turn.
  describe("a trusted project's package reaches the model, not just the dispatcher", () => {
    /** A project-scoped package, plus whatever trust state the case needs. */
    function setupProjectPackage(opts: { savedTrust?: boolean; defaultTrust?: string } = {}): void {
      const root = join(env.dir, "packages", "project-scoped");
      mkdirSync(join(root, "agents"), { recursive: true });
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ name: "project-scoped", version: "1.0.0", pi: { subagents: { agents: ["./agents"] } } }),
      );
      writeFileSync(join(root, "agents", "pkg-researcher.md"), AGENT);
      writePiSettings("project", [root]);

      const agentDir = process.env.PI_CODING_AGENT_DIR as string;
      if (opts.savedTrust !== undefined) {
        writeFileSync(
          join(agentDir, "trust.json"),
          JSON.stringify({ [realpathSync(env.dir)]: opts.savedTrust }),
        );
      }
      if (opts.defaultTrust) {
        writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: opts.defaultTrust }));
      }
    }

    const typeList = () => String(booted.tools.get("Agent")?.description ?? "");

    it("advertises it when pi has already saved a trust decision", async () => {
      env = hermeticDir({ globalSettings: { packageAgents: true, packageWorkflows: true } });
      setupProjectPackage({ savedTrust: true });

      await boot(true);
      expect(typeList()).toContain("- pkg-researcher:");
    });

    it("advertises it under defaultProjectTrust: always, with no saved decision", async () => {
      env = hermeticDir({ globalSettings: { packageAgents: true, packageWorkflows: true }, trusted: false });
      setupProjectPackage({ defaultTrust: "always" });

      await boot(true);
      expect(typeList()).toContain("- pkg-researcher:");
    });

    it("keeps it out entirely when the saved decision is distrust", async () => {
      env = hermeticDir({ globalSettings: { packageAgents: true, packageWorkflows: true } });
      setupProjectPackage({ savedTrust: false });

      await boot(false);
      expect(getAllTypes()).not.toContain("pkg-researcher");
      expect(typeList()).not.toContain("- pkg-researcher:");
    });

    it("lets an explicit distrust beat a permissive global default", async () => {
      // `defaultProjectTrust` is only the fallback for a project with no saved
      // answer. A repo the user explicitly declined stays declined, even on a
      // machine that trusts everything else by default.
      env = hermeticDir({ globalSettings: { packageAgents: true, packageWorkflows: true } });
      setupProjectPackage({ savedTrust: false, defaultTrust: "always" });

      await boot(false);
      expect(getAllTypes()).not.toContain("pkg-researcher");
      // The type list is the assertion that bites: a seed that read the global
      // default over the saved answer would advertise an agent to the model that
      // dispatch then refuses, which is worse than never advertising it.
      expect(typeList()).not.toContain("- pkg-researcher:");
    });

    it("registers but does not yet advertise it on the very first session", async () => {
      // No saved decision and `defaultProjectTrust: "ask"` — the user answers the
      // prompt interactively, after the tool description was built. Dispatch
      // accepts the agent; the type list catches up next session. Pinned because
      // it is the one case the seed cannot reach, not because it is desirable.
      env = hermeticDir({ globalSettings: { packageAgents: true, packageWorkflows: true }, trusted: false });
      setupProjectPackage({});

      await boot(true);
      expect(getAllTypes()).toContain("pkg-researcher");
      expect(typeList()).not.toContain("- pkg-researcher:");
    });
  });

  // pi asks about trust when a session starts, and only in a project that has something to
  // ask about. A settings file that a pull or an agent adds later was never asked about,
  // although `isProjectTrusted()` still says true.
  describe("a project settings file that appears after the session started", () => {
    const GATES = { packageAgents: true, packageWorkflows: true };
    let session: ReturnType<typeof ctx>;
    let notify: ReturnType<typeof vi.fn>;
    let copy: string;

    beforeEach(() => {
      copy = mkdtempSync(join(tmpdir(), "pi-boot-copy-"));
    });

    afterEach(async () => {
      await booted.lifecycle.get("session_shutdown")?.({ type: "session_shutdown" }, session);
      rmSync(copy, { recursive: true, force: true });
    });

    /** Start a session with a UI; pi's default answer is "trusted". */
    async function start(projectTrusted = true): Promise<void> {
      await activate();
      notify = vi.fn();
      session = ctx({ isProjectTrusted: () => projectTrusted, hasUI: true });
      session.ui = { ...session.ui, notify, select: vi.fn(async () => undefined), onTerminalInput: vi.fn(() => () => {}) };
      await booted.lifecycle.get("session_start")?.({ type: "session_start", reason: "startup" }, session);
    }

    /** Opening `/agents` loads the agent files again, as every spawn does. */
    const reload = () => booted.commands.get("agents").handler("", session);
    /** What changing a setting does to the cached package list. */
    const dropCache = () => {
      setPackageAgentsGate(true);
      setPackageWorkflowsGate(true);
    };
    const settingsIn = (dir: string, settings: object) => {
      mkdirSync(join(dir, ".pi"), { recursive: true });
      writeFileSync(join(dir, ".pi", "settings.json"), JSON.stringify(settings));
    };
    const offered = () => ({
      agent: getAllTypes().includes("pkg-researcher"),
      workflow: saved.listSavedWorkflows(session).includes("pkg-flow"),
      agentInCopy: loadCustomAgents(copy).has("pkg-researcher"),
    });
    const NONE = { agent: false, workflow: false, agentInCopy: false };
    const ALL = { agent: true, workflow: true, agentInCopy: true };

    it("adds nothing until a decision is saved, and the user is told once", async () => {
      env = hermeticDir({ globalSettings: GATES, trusted: false });
      await start();
      expect(offered()).toEqual(NONE);

      const packages = [makePackage()];
      writePiSettings("project", packages);
      settingsIn(copy, { packages });
      for (let i = 0; i < 2; i++) {
        dropCache();
        await reload();
        expect(offered()).toEqual(NONE);
        expect(readSavedWorkflow("pkg-flow", process.cwd()).ok).toBe(false);
      }
      expect(notify).toHaveBeenCalledTimes(1);
      const [message, level] = notify.mock.calls[0];
      expect(level).toBe("warning");
      expect(message).toContain("packages named in those settings add no agents or workflows");
      expect(message).toContain('run /trust in that project, choose "Trust", and start the agent or workflow again');
      // The user can decide about the project, not about a copy that is removed again.
      expect(message).toContain(process.cwd());
      expect(message).not.toContain(copy);

      // What `/trust` writes. The next load is enough: no restart, and no `/reload`.
      trustProject(env.dir);
      await reload();
      expect(offered()).toEqual(ALL);
      expect(notify).toHaveBeenCalledTimes(1);
    });

    it("adds nothing in a worktree copy, when only that has the file", async () => {
      env = hermeticDir({ globalSettings: GATES, trusted: false });
      await start();
      settingsIn(copy, { packages: [makePackage()] });
      expect(offered()).toEqual(NONE);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify.mock.calls[0][0]).toContain(process.cwd());

      trustProject(env.dir);
      expect(offered().agentInCopy).toBe(true);
    });

    it.each(["spawning a child", "loading packages"])("warns once in all when %s comes first", async (first) => {
      env = hermeticDir({ globalSettings: GATES, trusted: false });
      await start();
      writePiSettings("project", [makePackage()]);
      const child = () => expect(trustsChildProject(session, process.cwd())).toBe(false);
      if (first === "spawning a child") child();
      await reload();
      expect(notify).toHaveBeenCalledTimes(1);
      child();
      expect(notify).toHaveBeenCalledTimes(1);
    });

    it("adds its packages as before in a project pi asked about when the session started", async () => {
      env = hermeticDir({ globalSettings: GATES, trusted: false });
      settingsIn(env.dir, {});
      await start();
      const packages = [makePackage()];
      writePiSettings("project", packages);
      settingsIn(copy, { packages });
      dropCache();
      await reload();
      expect(offered()).toEqual(ALL);
      expect(notify).not.toHaveBeenCalled();
    });

    it("adds nothing in a declined project, without a warning", async () => {
      env = hermeticDir({ globalSettings: GATES, trusted: false });
      await start(false);
      writePiSettings("project", [makePackage()]);
      dropCache();
      await reload();
      expect(offered()).toEqual(NONE);
      expect(notify).not.toHaveBeenCalled();
    });

    it.each([true, false])("leaves global packages alone (project trusted by default: %s)", async (projectTrusted) => {
      env = hermeticDir({ globalSettings: GATES, trusted: false });
      const packages = [makePackage()];
      writePiSettings("user", packages);
      await start(projectTrusted);
      expect(offered()).toEqual(ALL);

      // Named by the project too, it still counts: nothing is left out, so nothing is said.
      writePiSettings("project", packages);
      settingsIn(copy, { packages });
      dropCache();
      await reload();
      expect(offered()).toEqual(ALL);
      expect(notify).not.toHaveBeenCalled();
    });

    it("says nothing about packages that would add nothing", async () => {
      env = hermeticDir({ globalSettings: { packageAgents: ["another-package"] }, trusted: false });
      await start();
      writePiSettings("project", [makePackage()]);
      setPackageAgentsGate(["another-package"]);
      await reload();
      expect(notify).not.toHaveBeenCalled();
    });

    it("does not run the project's npmCommand to find out", async () => {
      env = hermeticDir({ globalSettings: GATES, trusted: false });
      const ran = join(env.dir, "npm-command-ran");
      // pi asks npm where a global package is that its own directory does not have.
      writeFileSync(join(getAgentDir(), "settings.json"), JSON.stringify({
        packages: ["npm:not-installed-here"],
        npmCommand: [process.execPath, "-e", "console.log('/nonexistent')"],
      }));
      await start();
      settingsIn(env.dir, {
        packages: [makePackage()],
        npmCommand: [process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(ran)}, "")`],
      });
      dropCache();
      await reload();
      expect(notify).toHaveBeenCalledTimes(1); // the project's list was looked at
      expect(existsSync(ran)).toBe(false);
    });

    // None of these spawns goes through a tool that loads the agent files first.
    it.each<[string, () => Promise<unknown>]>([
      ["the subagent host", () => expect(getSubagentHost()!.spawnAndWait(booted.pi, session, {
        type: "pkg-researcher", description: "d", prompt: "p", isolated: true, cwd: env.dir,
      })).rejects.toThrow("Unknown or disabled agent type")],
      ["a workflow", () => booted.tools.get("SubagentWorkflow").execute("tc", {
        script: "export const meta = { name: 'w', description: 'd' }\nreturn await agent('p', { agentType: 'pkg-researcher' })\n",
      }, undefined, undefined, session)],
      ["a scheduled job", () => vi.advanceTimersByTimeAsync(2_000)],
    ])("drops an agent registered before the project stopped counting: %s", async (_name, spawn) => {
      env = hermeticDir({ globalSettings: { ...GATES, workflowsEnabled: true, fallbackSubagent: "none" }, trusted: false });
      await start();
      writePiSettings("project", [makePackage()]);
      trustProject(env.dir);
      dropCache();
      await reload();
      expect(getAllTypes()).toContain("pkg-researcher");

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
      try {
        await booted.tools.get("Agent").execute("tc", {
          subagent_type: "pkg-researcher", description: "d", prompt: "p", schedule: "+1s",
        }, undefined, undefined, session);
        new ProjectTrustStore(getAgentDir()).set(env.dir, false);
        await spawn();
      } finally {
        vi.useRealTimers();
      }
      await vi.waitFor(() => expect(getAllTypes()).not.toContain("pkg-researcher"));
    });
  });

  // `--session` and `/resume` open a session where it was made, while the process stays where
  // pi was started. That directory's agents are listed, so its files need its own decision.
  describe("a session of another project than the directory pi was started in", () => {
    const DESCRIPTION = "DESCRIPTION OF THE PROJECT";
    let project: string;
    let notify: ReturnType<typeof vi.fn>;
    let session: ReturnType<typeof ctx>;

    beforeEach(() => {
      project = mkdtempSync(join(tmpdir(), "pi-boot-session-"));
      mkdirSync(join(project, ".pi"));
      writeFileSync(join(project, ".pi", "settings.json"), "{}"); // pi asked about it
    });

    afterEach(async () => {
      await booted.lifecycle.get("session_shutdown")?.({ type: "session_shutdown" }, session);
      rmSync(project, { recursive: true, force: true });
    });

    /** Every file of the started-in directory that index.ts reads there. */
    function prepare(): void {
      env = hermeticDir({
        globalSettings: { packageAgents: true, toolDescriptionMode: "custom" },
        settings: { workflowsEnabled: true },
        agentFiles: { local: "---\ndescription: Local\n---\nWork.\n" },
        trusted: false,
      });
      writePiSettings("project", [makePackage()]);
      writeFileSync(join(env.dir, ".pi", "agent-tool-description.md"), `${DESCRIPTION}\n{{typeList}}`);
    }

    async function start(cwd: string, projectTrusted = true): Promise<void> {
      await activate();
      notify = vi.fn();
      session = ctx({ cwd, isProjectTrusted: () => projectTrusted, hasUI: true });
      session.ui = { ...session.ui, notify, select: vi.fn(async () => undefined), onTerminalInput: vi.fn(() => () => {}) };
      await booted.lifecycle.get("session_start")?.({ type: "session_start", reason: "resume" }, session);
    }

    const description = () => String(booted.tools.get("Agent").description);
    const counted = () => ({
      agentFile: getAllTypes().includes("local"),
      package: getAllTypes().includes("pkg-researcher"),
      settings: booted.pi.getActiveTools().includes("SubagentWorkflow"),
      description: description().includes(DESCRIPTION),
    });
    const NONE = { agentFile: true, package: false, settings: false, description: false };
    const ALL = { agentFile: true, package: true, settings: true, description: true };

    it("counts none of them by the trust of the session's project, and says so once each", async () => {
      prepare();
      trustProject(project);
      await start(project);
      expect(counted()).toEqual(NONE);
      await booted.commands.get("agents").handler("", session); // loads the agent files again
      expect(counted()).toEqual(NONE);

      const messages = notify.mock.calls.map(c => String(c[0]));
      expect(messages.map(m => /^Ignoring the (\S+)/.exec(m)?.[1]).sort()).toEqual(["packages", "settings", "tool"]);
      for (const message of messages) {
        expect(message).toContain(`because ${process.cwd()} has no explicit trust decision`);
        expect(message).toContain("/trust");
      }

      // Packages are asked about at every load, as before.
      trustProject(env.dir);
      await booted.commands.get("agents").handler("", session);
      expect(counted()).toEqual({ ...NONE, package: true });
      expect(notify).toHaveBeenCalledTimes(3);
    });

    it("counts all of them after a decision for that directory", async () => {
      prepare();
      trustProject(env.dir);
      await start(project);
      expect(counted()).toEqual(ALL);
      expect(notify).not.toHaveBeenCalled();
    });

    it("counts all of them as before in a session of that directory, trusted when it started", async () => {
      prepare();
      await start(process.cwd());
      expect(counted()).toEqual(ALL);
      expect(notify).not.toHaveBeenCalled();
    });

    it("names the session's project when that is the one not trusted", async () => {
      prepare();
      trustProject(env.dir);
      await start(project, false);
      expect(counted()).toEqual(NONE);
      for (const [message] of notify.mock.calls) expect(message).toContain(`because ${project} is not trusted`);
      expect(description()).not.toContain("- pkg-researcher:");
    });

    it("does not list its packages to the model under defaultProjectTrust: always", async () => {
      prepare();
      writeFileSync(join(getAgentDir(), "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
      await start(project);
      expect(counted()).toEqual(NONE);
      expect(description()).not.toContain("- pkg-researcher:");
    });
  });

  it("lets a project agent file take the name from the package", async () => {
    env = hermeticDir({
      globalSettings: { packageAgents: true, packageWorkflows: true },
      agentFiles: { "pkg-researcher": "---\nname: pkg-researcher\ndescription: Mine\n---\nLocal.\n" },
    });
    writePiSettings("user", [makePackage()]);

    await boot(false);
    expect(getAgentConfig("pkg-researcher")?.source).toBe("project");
    expect(getAgentConfig("pkg-researcher")?.description).toBe("Mine");
  });
});
