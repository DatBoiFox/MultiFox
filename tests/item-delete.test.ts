import { describe, it, expect, afterEach } from "vitest";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempEnv } from "./helpers";
import { loadConfig } from "../src/config/loader";
import { trustProject } from "../src/config/trust";
import { CapabilityRegistry, type CapabilityEntry } from "../src/registry/capabilities";
import { deletePlan, type DeletePlan } from "../src/registry/item-delete";

let env: ReturnType<typeof tempEnv> | undefined;

afterEach(() => {
  env?.cleanup();
  env = undefined;
});

const write = (file: string, text: string) => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
};

const readJson = (file: string) => JSON.parse(readFileSync(file, "utf8"));

/** A trusted project, a MultiFox home, and a separate user home for ~/.claude and ~/.copilot. */
function setup() {
  env = tempEnv();

  const userHome = join(env.home, "..", "user");

  mkdirSync(join(env.project, ".multifox"), { recursive: true });
  mkdirSync(userHome, { recursive: true });

  const { paths } = loadConfig(env.project);

  trustProject(paths);

  const reg = new CapabilityRegistry(() => loadConfig(env!.project).paths, { home: userHome });

  return { paths, reg, userHome, home: env.home };
}

const find = (reg: CapabilityRegistry, kind: string, name: string) =>
  reg.entries().find((e) => e.kind === kind && e.name === name)!;

/** The plan, failing the test when there is none. */
function planFor(reg: CapabilityRegistry, e: CapabilityEntry): DeletePlan {
  const plan = reg.deletePlan(e.id);

  if ("error" in plan) {
    throw new Error(plan.error);
  }

  return plan;
}

describe("Deleting an item from /capabilities", () => {
  it("lists every file of a skill, deletes the folder, and logs it", async () => {
    const { paths, reg, home } = setup();
    const dir                  = join(paths.global.skills, "helper");

    write(join(dir, "SKILL.md"), "---\nname: helper\ndescription: helps\n---\nHelp.\n");
    write(join(dir, "scripts", "run.sh"), "echo hi\n");
    await reg.refresh();

    const plan = planFor(reg, find(reg, "skill", "helper"));

    expect(plan.what).toBe("the MultiFox skill helper");
    expect(plan.remove).toEqual([dir]);
    expect(plan.files).toEqual([join(dir, "SKILL.md"), join(dir, "scripts", "run.sh")]);
    expect(plan.total).toBe(2);

    expect(await reg.deleteItem(plan.id, plan)).toBe("Deleted the MultiFox skill helper (2 files)");
    expect(existsSync(dir)).toBe(false);
    expect(reg.entries().some((e) => e.name === "helper")).toBe(false);

    const log = readFileSync(join(home, "state", "capabilities.log"), "utf8");

    expect(log).toMatch(/deleted multifox skill helper/);
    expect(log).not.toMatch(/removed multifox skill helper/);
  });

  it("deletes nothing when the item changed since the user was asked", async () => {
    const { paths, reg } = setup();
    const dir            = join(paths.global.skills, "helper");

    write(join(dir, "SKILL.md"), "---\nname: helper\ndescription: helps\n---\nHelp.\n");
    await reg.refresh();

    const plan = planFor(reg, find(reg, "skill", "helper"));

    write(join(dir, "extra.sh"), "echo more\n");
    await expect(reg.deleteItem(plan.id, plan)).rejects.toThrow(/changed since you were asked/);
    expect(existsSync(join(dir, "SKILL.md"))).toBe(true);
  });

  it("takes an MCP server out of its file and keeps the others; an MCP tool goes through its server", async () => {
    const { paths, reg } = setup();
    const def            = { command: "node", args: ["srv.js"] };

    write(paths.global.mcp, JSON.stringify({ mcpServers: { srv: def, other: { command: "node", args: ["o.js"] } } }));
    await reg.refresh();
    await reg.recordMcpTools("srv", def, [{ name: "tidy", description: "Tidies files" }], { scope: "global" });

    const tool = find(reg, "mcp-tool", "srv/tidy");
    const plan = planFor(reg, tool);

    expect(plan.what).toBe("the MultiFox MCP server srv");
    expect(plan.remove).toEqual([]);
    expect(plan.edits).toEqual([{ file: paths.global.mcp, what: 'the server "srv" in mcpServers' }]);
    expect(plan.notes.join(" ")).toMatch(/can't be deleted on its own/);

    await reg.deleteItem(tool.id, plan);
    expect(Object.keys(readJson(paths.global.mcp).mcpServers)).toEqual(["other"]);
    expect(reg.entries().some((e) => e.name === "srv" || e.name === "srv/tidy")).toBe(false);
  });

  it("removes one hook from Claude's settings and keeps the rest of the file", async () => {
    const { reg, userHome } = setup();
    const file              = join(userHome, ".claude", "settings.json");

    write(
      file,
      JSON.stringify({
        model: "opus",
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [
                { type: "command", command: "echo one" },
                { type: "command", command: "echo two" },
              ],
            },
          ],
          Stop: [{ hooks: [{ type: "command", command: "echo bye" }] }],
        },
      }),
    );

    await reg.refresh();

    const plan = planFor(reg, find(reg, "hook", "PreToolUse:Bash#2"));

    expect(plan.edits).toEqual([{ file, what: "the hook PreToolUse:Bash#2: echo two" }]);
    await reg.deleteItem(plan.id, plan);

    expect(readJson(file)).toEqual({
      model: "opus",
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo one" }] }],
        Stop:       [{ hooks: [{ type: "command", command: "echo bye" }] }],
      },
    });

    // The last hook of an event takes the event with it.
    await reg.refresh();

    const stop = planFor(reg, find(reg, "hook", "Stop#1"));

    await reg.deleteItem(stop.id, stop);
    expect(Object.keys(readJson(file).hooks)).toEqual(["PreToolUse"]);
  });

  it("deletes a Claude plugin's folder and its line in the installed plugins", async () => {
    const { reg, userHome } = setup();
    const dir               = join(userHome, ".claude", "plugins", "cache", "market", "tidy");
    const list              = join(userHome, ".claude", "plugins", "installed_plugins.json");

    write(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "tidy" }));
    write(join(dir, "skills", "t", "SKILL.md"), "---\nname: t\ndescription: t\n---\nTidy.\n");

    write(
      list,
      JSON.stringify({
        version: 2,
        plugins: { "tidy@market": [{ installPath: dir }], "keep@market": [{ installPath: "x" }] },
      }),
    );

    await reg.refresh();

    const plan = planFor(reg, find(reg, "plugin", "tidy@market"));

    expect(plan.edits).toEqual([{ file: list, what: 'the plugin "tidy@market" in the installed plugins' }]);
    expect(plan.total).toBe(2);
    await reg.deleteItem(plan.id, plan);
    expect(existsSync(dir)).toBe(false);
    expect(Object.keys(readJson(list).plugins)).toEqual(["keep@market"]);
  });

  it("removes only the link of a linked skill, never what it points to", async () => {
    const { reg, userHome, home } = setup();
    const target                  = join(home, "..", "elsewhere", "shared-skill");
    const link                    = join(userHome, ".claude", "skills", "shared");

    write(join(target, "SKILL.md"), "---\nname: shared\ndescription: s\n---\nShared.\n");
    mkdirSync(join(link, ".."), { recursive: true });
    symlinkSync(target, link, "junction");
    await reg.refresh();

    const plan = planFor(reg, find(reg, "skill", "shared"));

    expect(plan.files).toEqual([`${link} (a link: only the link is removed)`]);
    expect(plan.notes.join(" ")).toMatch(/only the link is removed/);
    await reg.deleteItem(plan.id, plan);
    expect(existsSync(link)).toBe(false);
    expect(existsSync(join(target, "SKILL.md"))).toBe(true);
  });

  it("refuses built-in items and anything outside the item folders", async () => {
    const { paths, reg, userHome } = setup();

    await reg.refresh();

    expect(reg.deletePlan(find(reg, "builtin", "Bash").id)).toEqual({
      error: "Bash is built into Claude Code: it can't be deleted",
    });

    const outside = {
      ...find(reg, "builtin", "Bash"),
      kind:   "skill",
      scope:  "global",
      source: join(userHome, "Documents"),
    } as CapabilityEntry;

    expect(deletePlan(outside, { paths, home: userHome, entries: [] })).toEqual({
      error: `${join(userHome, "Documents")} is not in a MultiFox, Claude Code or Copilot item folder, so it is not deleted from here`,
    });

    // Not even an item folder itself.
    expect(
      deletePlan({ ...outside, source: join(userHome, ".claude") }, { paths, home: userHome, entries: [] }),
    ).toHaveProperty("error");
  });
});
