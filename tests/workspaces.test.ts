import { describe, it, expect, afterEach, beforeAll } from "vitest";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempEnv } from "./helpers";
import { loadConfig, setConfigValue } from "../src/config/loader";
import { AgentManager } from "../src/core/agent-manager";
import { parseWorkspaces, pathForFile } from "../src/config/workspaces";
import { isTrusted, trustProject, trustReview, formatTrustReview } from "../src/config/trust";
import { commandTouchesReadOnly, readOnlyRoot } from "../src/core/workspace";
import { guardAccess } from "../src/providers/access";
import { builtinTools } from "../src/providers/builtin-tools";
import { runPortable } from "../src/providers/portable";
import { runCommand } from "../src/commands";
import type { CommandContext, View, WizardSpec } from "../src/commands/types";

let env: ReturnType<typeof tempEnv> | undefined;
let manager: AgentManager | undefined;

beforeAll(() => {
  process.env.MULTIFOX_MOCK_SPEED = "5";
});

afterEach(async () => {
  await manager?.shutdown();
  env?.cleanup();
  manager = undefined;
  env     = undefined;
});

/** A project plus sibling folders `api`, `libs` and `other`. */
function layout() {
  env = tempEnv();

  const root = join(env.project, "..");
  const api  = join(root, "api");
  const libs = join(root, "libs");

  for (const d of [
    join(env.project, ".multifox"),
    join(env.project, "src"),
    api,
    libs,
    join(root, "other"),
    env.home,
  ]) {
    mkdirSync(d, { recursive: true });
  }

  return { project: env.project, api, libs, other: join(root, "other"), home: env.home };
}

function open(l: ReturnType<typeof layout>, overrides = {}) {
  const { config, paths } = loadConfig(l.project, overrides);

  manager = new AgentManager(config, paths, l.project, { persist: false });

  return manager;
}

const fileOf = (l: ReturnType<typeof layout>) =>
  JSON.parse(readFileSync(join(l.project, ".multifox", "workspaces.json"), "utf8"));

describe("workspaces.json parsing", () => {
  it("skips bad entries with a reason and keeps the rest", () => {
    const { entries, problems } = parseWorkspaces(
      JSON.stringify({
        agent: "x",
        workspaces: [
          { name: "api", path: "../api", primary: true },
          { name: "API", path: "../other" },
          { path: "../libs", access: "read-only", primary: true },
          { path: "../x", access: "sometimes" },
          { path: "../y", agent: "a" },
          { path: "../z", typo: 1 },
          { name: "bad name", path: "../w" },
        ],
      }),
    );

    expect(entries.map((e) => e.path)).toEqual(["../api", "../libs"]);
    expect(entries[1]!.primary).toBeUndefined();
    expect(problems.join("\n")).toMatch(/unknown key "agent" is ignored/);
    expect(problems.join("\n")).toMatch(/entry 5/);
    expect(problems.join("\n")).toMatch(/already used/);
    expect(problems.join("\n")).toMatch(/only one workspace can be primary/);
    expect(problems.join("\n")).toMatch(/entry 4: access/);
    expect(problems.join("\n")).toMatch(/entry 6/);
    expect(problems.join("\n")).toMatch(/entry 7: name/);
    expect(parseWorkspaces("{oops").problems[0]).toMatch(/not valid JSON/);
  });

  it("writes nearby folders relative to the project", () => {
    const l = layout();

    expect(pathForFile(l.project, l.api)).toBe("../api");
    expect(pathForFile(l.project, l.project)).toBe(".");
  });

  it("writes nearby folders relative to a project opened through a link", () => {
    const l      = layout();
    const root   = join(l.project, "..");
    const linked = join(root, "linked");

    // The parent folder is a link: `../api` still leads to the same folder.
    symlinkSync(root, linked, "junction");
    expect(pathForFile(join(linked, "project"), realpathSync.native(l.api))).toBe("../api");

    // The project itself is a link from elsewhere: `../api` would be read as another folder.
    const direct = join(root, "other", "project");

    symlinkSync(l.project, direct, "junction");
    expect(pathForFile(direct, realpathSync.native(l.api))).not.toBe("../api");
  });
});

describe("Workspaces in the manager", () => {
  it("adds, edits and removes saved and session workspaces", () => {
    const l = layout();
    const m = open(l);

    expect(m.workspaces.map((w) => w.source)).toEqual(["root"]);
    expect(m.addWorkspace({ path: l.api, primary: true })).toMatch(/saved to workspaces\.json/);
    expect(m.addWorkspace({ path: l.libs, access: "read-only", name: "shared" })).toMatch(/read-only/);
    expect(m.addWorkspace({ path: l.other }, { session: true })).toMatch(/this session only/);

    expect(fileOf(l).workspaces).toEqual([
      { path: "../api", access: "read-write", primary: true },
      { name: "shared", path: "../libs", access: "read-only" },
    ]);

    expect(m.primaryDir?.toLowerCase()).toBe(m.findWorkspace("api")!.dir.toLowerCase());
    expect(m.workspaces).toHaveLength(4);

    m.editWorkspace("shared", { access: "read-write", primary: true });

    expect(fileOf(l).workspaces).toEqual([
      { path: "../api", access: "read-write" },
      { name: "shared", path: "../libs", access: "read-write", primary: true },
    ]);

    expect(() => m.editWorkspace("api", { name: "Shared" })).toThrow(/already used/);
    expect(() => m.editWorkspace("api", { name: "no spaces" })).toThrow(/Invalid workspace name/);

    expect(m.removeWorkspace(l.other)).toMatch(/Removed/);
    expect(m.removeWorkspace("api")).toMatch(/Removed/);
    expect(fileOf(l).workspaces).toHaveLength(1);
    expect(() => m.removeWorkspace(m.workspaces[0]!.name)).toThrow(/project root/);
    expect(() => m.removeWorkspace("nope")).toThrow(/not a working folder/);
  });

  it("refuses protected folders and folders that hold the MultiFox, Claude or Copilot homes", () => {
    const l = layout();
    const m = open(l);

    expect(() => m.addWorkspace({ path: join(l.project, ".git") })).toThrow();
    mkdirSync(join(l.project, ".claude"), { recursive: true });
    expect(() => m.addWorkspace({ path: join(l.project, ".claude") })).toThrow(/configuration/);

    // MULTIFOX_HOME lives next to the project in tests: its parent holds it.
    expect(() => m.addWorkspace({ path: join(l.project, "..") })).toThrow(/contains/);
  });

  it("changing the project root turns it into an entry; it keeps its name", () => {
    const l    = layout();
    const m    = open(l);
    const root = m.workspaces[0]!;

    m.editWorkspace(root.name, { access: "read-only" });
    expect(fileOf(l).workspaces).toEqual([{ path: ".", access: "read-only" }]);
    expect(m.workspaces[0]).toMatchObject({ name: root.name, source: "root", access: "read-only" });
    expect(() => m.editWorkspace(root.name, { path: l.api })).toThrow(/cannot change/);
  });

  it("keeps the project trusted after its own changes, and ignores a hand-edited file until trusted again", () => {
    const l = layout();

    writeFileSync(join(l.project, ".multifox", "config.yaml"), "permissions: ask\n");
    trustProject(loadConfig(l.project).paths);

    const m = open(l);

    m.addWorkspace({ path: l.api });
    expect(isTrusted(m.paths)).toBe(true);

    // Someone (a cloned repo, a script) adds a folder by hand: trust is gone and the file is ignored.
    const file = join(l.project, ".multifox", "workspaces.json");

    writeFileSync(file, JSON.stringify({ workspaces: [{ path: "../api" }, { path: "../other" }] }));

    const again = open(l);

    expect(again.workspaces.map((w) => w.source)).toEqual(["root"]);
    expect(again.workspaceProblems.join("\n")).toMatch(/not trusted/);
    expect(() => again.addWorkspace({ path: l.libs })).toThrow(/not trusted/);
    expect(again.addWorkspace({ path: l.libs }, { session: true })).toMatch(/Added/);

    const review = formatTrustReview(trustReview(again.paths).entries);

    expect(review).toMatch(/workspaces\.json: gives agents the folder \.\.\/other/);
  });

  it("moves additionalDirectories from config.yaml into workspaces.json", () => {
    const l         = layout();
    const { paths } = loadConfig(l.project);

    setConfigValue(paths, "additionalDirectories", ["../api", "../missing"], "project");

    const m = open(l);

    expect(m.hasConfigDirs).toBe(true);
    expect(m.findWorkspace("api")!.source).toBe("config");
    expect(() => m.removeWorkspace("api")).toThrow(/workspace migrate/);
    expect(m.migrateConfigDirs()).toMatch(/Moved 1 folder[\s\S]*left out: \.\.\/missing/);
    expect(m.hasConfigDirs).toBe(false);
    expect(readFileSync(paths.project.config, "utf8")).not.toMatch(/additionalDirectories/);
    expect(fileOf(l).workspaces).toEqual([{ path: "../api", access: "read-write" }]);
  });

  it("starts agents in the primary workspace and tells them which folders are read-only", async () => {
    const l = layout();
    const m = open(l, { defaultProvider: "mock" });

    m.addWorkspace({ path: l.api, primary: true });
    m.addWorkspace({ path: l.libs, access: "read-only" });

    const a = await m.spawn({ name: "a" });

    expect(a.cwd.toLowerCase()).toBe(m.findWorkspace("api")!.dir.toLowerCase());

    const roots = m.protectedRootsFor(a);

    expect(roots.extra.map((d) => d.toLowerCase())).toContain(m.findWorkspace("libs")!.dir.toLowerCase());
    expect(roots.readOnly).toHaveLength(1);
    expect(m.workDirsNote(a)).toMatch(/Read-only working directories[^\n]*libs/);

    m.editWorkspace("libs", { access: "read-write" });
    expect(a.modeNote).toMatch(/working folders changed/);
    expect(m.protectedRootsFor(a).readOnly).toHaveLength(0);
  });
});

describe("Read-only workspaces are enforced on the host", () => {
  const ctxFor = (l: ReturnType<typeof layout>) => ({
    cwd:         l.project,
    permissions: "yolo" as const,
    protectedRoots: {
      projectRoot: l.project,
      globalRoot:  l.home,
      cwd:         l.project,
      home:        l.home,
      extra:       [l.api, l.libs],
      readOnly:    [l.libs],
    },
  });

  it("refuses file writes, even in yolo, and allows reads", () => {
    const l   = layout();
    const ctx = ctxFor(l);

    for (const tool of ["Write", "Edit", "MultiEdit", "write"]) {
      const g = guardAccess(tool, { file_path: join(l.libs, "a.ts"), fileName: join(l.libs, "a.ts") }, "allow", ctx);

      expect(g.verdict, tool).toBe("deny");
      expect(g.message, tool).toMatch(/read-only workspace/);
    }

    expect(guardAccess("Read", { file_path: join(l.libs, "a.ts") }, "allow", ctx).verdict).toBe("allow");
    expect(guardAccess("Write", { file_path: join(l.api, "a.ts") }, "allow", ctx).verdict).toBe("allow");

    // Even an approval in ask mode cannot open it.
    expect(guardAccess("Write", { file_path: join(l.libs, "a.ts") }, "ask", ctx).verdict).toBe("deny");
  });

  it("asks for shell commands that name a read-only folder, even in yolo (best effort)", () => {
    const l   = layout();
    const ctx = ctxFor(l);

    expect(guardAccess("Bash", { command: `rm -rf ${l.libs}/x` }, "allow", ctx).verdict).toBe("ask");
    expect(guardAccess("Bash", { command: "echo hi > ../libs/x" }, "allow", ctx).verdict).toBe("ask");
    expect(guardAccess("Bash", { command: "npm test" }, "allow", ctx).verdict).toBe("allow");
    expect(guardAccess("Bash", { command: `touch ${l.api}/x` }, "allow", ctx).verdict).toBe("allow");
  });

  it("the most specific folder wins", () => {
    const l      = layout();
    const vendor = join(l.project, "vendor");
    const inner  = join(l.libs, "scratch");

    mkdirSync(vendor);
    mkdirSync(inner);

    const w = { cwd: l.project, projectRoot: l.project, extra: [l.libs, inner, vendor], readOnly: [l.libs, vendor] };

    expect(readOnlyRoot(w, join(l.libs, "a"))).toBeDefined();
    expect(readOnlyRoot(w, join(inner, "a"))).toBeUndefined();
    expect(readOnlyRoot(w, "vendor/lib.js")).toBeDefined();
    expect(readOnlyRoot(w, "src/a.ts")).toBeUndefined();
    expect(commandTouchesReadOnly("rm vendor/lib.js", w)).toBe("vendor/lib.js");

    // An agent working in a read-only folder: every shell command is looked at.
    expect(commandTouchesReadOnly("ls", { ...w, cwd: l.libs })).toBeDefined();
  });

  it("the built-in tools refuse to write there", async () => {
    const l = layout();

    const tools = builtinTools({
      cwd:            l.project,
      bash:           { timeoutMs: 1000 } as never,
      checkWrite:     () => ({ ok: true }),
      protectedRoots: ctxFor(l).protectedRoots,
    });

    const write = tools.find((t) => t.name === "write_file")!;
    const res   = await runPortable(write, { path: join(l.libs, "a.txt"), content: "x" });

    expect(res.isError).toBe(true);
    expect(res.output).toMatch(/read-only workspace/);
    expect(existsSync(join(l.libs, "a.txt"))).toBe(false);
    expect((await runPortable(write, { path: join(l.api, "a.txt"), content: "x" })).isError).toBe(false);
  });
});

describe("/workspace", () => {
  function ctxFor(m: AgentManager) {
    const seen: { views: View[]; wizards: WizardSpec[]; notes: string[] } = { views: [], wizards: [], notes: [] };

    const ctx: CommandContext = {
      manager: m,
      reload:  () => undefined,
      ui: {
        openWindow:    () => undefined,
        closeWindow:   () => undefined,
        setView:       (v) => seen.views.push(v),
        activeAgentId: () => undefined,
        notify:        (msg) => seen.notes.push(msg),
        startWizard:   (w) => seen.wizards.push(w),
        form:          () => undefined,
        pick:          () => undefined,
        groupBy:       () => undefined,
        setDisplay:    () => undefined,
        exit:          () => undefined,
      },
    };

    return { ctx, seen };
  }

  it("lists, adds with flags, quick-edits and removes after a confirmation", async () => {
    const l             = layout();
    const { ctx, seen } = ctxFor(open(l));

    await runCommand("/workspace", ctx);
    await runCommand("/dirs", ctx);
    expect(seen.views).toEqual([{ kind: "workspaces" }, { kind: "workspaces" }]);

    await runCommand(`/workspace add ${l.api} --ro --name api`, ctx);
    expect(manager!.findWorkspace("api")!.access).toBe("read-only");
    await runCommand("/workspace edit api --access read-write --primary", ctx);
    expect(manager!.findWorkspace("api")).toMatchObject({ access: "read-write", primary: true });

    await runCommand("/workspace remove api", ctx);

    const confirm = seen.wizards.at(-1)!;

    expect(confirm.steps[0]!.prompt).toContain(manager!.findWorkspace("api")!.dir);
    await confirm.onDone({ ok: "yes" });
    expect(manager!.findWorkspace("api")).toBeUndefined();
  });

  it("opens the editor without flags, and the editor adds the workspace", async () => {
    const l             = layout();
    const { ctx, seen } = ctxFor(open(l));

    await runCommand(`/workspace add ${l.libs}`, ctx);

    const editor = seen.wizards.at(-1)!;

    expect(editor.steps.map((s) => s.key)).toEqual(["path", "name", "access", "primary"]);
    expect(editor.steps[0]!.default).toBe(l.libs);
    expect(editor.steps[0]!.validate!(join(l.project, "nope"), {})).toMatch(/No such folder/);

    const access = (editor.steps[2]!.options as string[])[1]!;

    expect(String(await editor.onDone({ path: l.libs, name: "libs", access, primary: "no" }))).toMatch(/read-only/);
    expect(editor.steps[0]!.validate!(l.libs, {})).toMatch(/already a working folder/);
  });

  it("/add-dir adds for the session, --save keeps it in workspaces.json, /remove-dir removes", async () => {
    const l             = layout();
    const { ctx, seen } = ctxFor(open(l));

    await runCommand(`/add-dir ${l.api}`, ctx);
    expect(manager!.findWorkspace("api")!.source).toBe("session");
    await runCommand(`/add-dir ${l.libs} --save --ro`, ctx);
    expect(manager!.findWorkspace("libs")).toMatchObject({ source: "file", access: "read-only" });
    await runCommand("/remove-dir api", ctx);
    await seen.wizards.at(-1)!.onDone({ ok: "yes" });
    expect(manager!.findWorkspace("api")).toBeUndefined();
  });
});
