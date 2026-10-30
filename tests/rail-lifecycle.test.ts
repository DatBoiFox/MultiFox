import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { tempEnv } from "./helpers";
import { loadConfig } from "../src/config/loader";
import { AgentManager } from "../src/core/agent-manager";
import { loadRailState, saveRailState } from "../src/tui/rail-state";

let env: ReturnType<typeof tempEnv> | undefined;
let manager: AgentManager | undefined;

afterEach(() => {
  manager?.shutdown?.();
  manager = undefined;
  env?.cleanup();
  env = undefined;
});

describe("auto-archive", () => {
  it("archives quiet agents and teams, sparing pinned, unread, active and busy ones", async () => {
    env = tempEnv();
    mkdirSync(join(env.project, ".multifox"), { recursive: true });

    const { config, paths } = loadConfig(env.project, { icons: "ascii" });

    manager = new AgentManager(config, paths, env.project, { persist: false });

    const [quiet, pinned, unread, active, lead] = await Promise.all(
      ["quiet", "pinned", "unread", "active", "lead"].map((name) => manager!.spawn({ agent: "mock", name })),
    );

    const helper = await manager.spawn({ agent: "mock", name: "helper", parentId: lead!.id });

    for (const a of manager.list()) {
      a.unread = 0;
    }

    pinned!.pinned = true;
    unread!.unread = 1;

    const later = Date.now() + 31 * 60_000;

    expect(manager.archiveIdle(active!.id, Date.now())).toEqual([]);
    expect(manager.archiveIdle(active!.id, later).sort()).toEqual(["lead", "quiet"]);
    expect(quiet!.archived && lead!.archived).toBe(true);
    expect(helper!.archived).toBe(false); // the team is archived through its lead
    expect([pinned, unread, active].some((a) => a!.archived)).toBe(false);
  });

  it("is off at 0 minutes", async () => {
    env = tempEnv();
    mkdirSync(join(env.project, ".multifox"), { recursive: true });

    const { config, paths } = loadConfig(env.project, { icons: "ascii", rail: { autoArchiveMinutes: 0 } });

    manager = new AgentManager(config, paths, env.project, { persist: false });

    const a = await manager.spawn({ agent: "mock", name: "a" });

    a.unread = 0;
    expect(manager.archiveIdle(undefined, Date.now() + 10 * 3600_000)).toEqual([]);
  });
});

describe("rail state", () => {
  it("round-trips and falls back on junk", () => {
    env = tempEnv();
    expect(loadRailState(env.project)).toEqual({ groupBy: "team", showArchived: false, shown: undefined });
    saveRailState(env.project, { groupBy: "provider", showArchived: true, shown: false });
    expect(loadRailState(env.project)).toEqual({ groupBy: "provider", showArchived: true, shown: false });
    saveRailState(env.project, { groupBy: "nonsense" as never, showArchived: true });
    expect(loadRailState(env.project).groupBy).toBe("team");
  });
});
