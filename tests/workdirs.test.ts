import { describe, it, expect, afterEach, beforeAll } from "vitest";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tempEnv, fakeOpenAI } from "./helpers";
import { loadConfig } from "../src/config/loader";
import { AgentManager } from "../src/core/agent-manager";
import { approvalScope } from "../src/core/approval-scope";
import { mentionsProtectedPath } from "../src/core/path-guard";
import { argsReachOutside, commandReachesOutside, insideRoots } from "../src/core/workspace";
import { guardAccess } from "../src/providers/access";
import { builtinTools, OUTSIDE_APPROVED } from "../src/providers/builtin-tools";
import { runPortable } from "../src/providers/portable";
import { saveProvider } from "../src/registry/providers";

let env: ReturnType<typeof tempEnv> | undefined;
let manager: AgentManager | undefined;
let server: Awaited<ReturnType<typeof fakeOpenAI>> | undefined;

beforeAll(() => {
  process.env.MULTIFOX_MOCK_SPEED = "5";
});

afterEach(async () => {
  await manager?.shutdown();
  await server?.close();
  env?.cleanup();
  manager = undefined;
  server  = undefined;
  env     = undefined;
});

/** A project plus two sibling folders: `api` (to be added) and `other` (never added). */
function layout() {
  env = tempEnv();

  const root  = join(env.project, "..");
  const api   = join(root, "api");
  const other = join(root, "other");

  for (const d of [join(env.project, ".multifox"), join(env.project, "src"), api, other, env.home]) {
    mkdirSync(d, { recursive: true });
  }

  return { project: env.project, api, other, home: env.home };
}

const roots = (l: ReturnType<typeof layout>, extra: string[] = []) => ({
  projectRoot: l.project,
  globalRoot:  l.home,
  cwd:         l.project,
  home:        l.home,
  extra,
});

describe("Shell commands that reach outside the working folders", () => {
  it("finds literal outside paths and leaves inside ones alone", () => {
    const l   = layout();
    const w   = { cwd: l.project, extra: [l.api] };
    const out = (c: string) => commandReachesOutside(c, w);

    for (const c of [
      `cat ${l.other}/x.txt`,
      `rm -rf ${join(l.other, "dist")}`,
      "cat ../other/x",
      "ls src/../../other",
      "git -C ../other status",
      "cat ~/.ssh/id_rsa",
      "echo $HOME",
      "type %APPDATA%\\x",
      "Get-Content $env:USERPROFILE\\x",
      "cd",
      "cd - && ls",
      "cp a.txt /tmp/a.txt",
      "npm run build -- --outDir=../other/dist",
    ]) {
      expect(out(c), c).toBeDefined();
    }

    for (const c of [
      "npm test",
      "git status",
      "ls src",
      "cat src/a.ts 2>/dev/null",
      "echo x > /dev/null",
      `cat ${join(l.api, "README.md")}`,
      "cat ../api/README.md",
      "curl https://example.com/a/b",
      "git log origin/main..HEAD",
      "sed -e s/foo/bar/g src/a.ts",
      "cmd /c dir /s /b",
      "git clone git@github.com:org/repo.git",
      "npx tsc -p .",
    ]) {
      expect(out(c), c).toBeUndefined();
    }
  });

  it.runIf(process.platform === "win32")("reads Git Bash drive paths on Windows", () => {
    const l    = layout();
    const msys = `/${l.project[0]!.toLowerCase()}${l.project.slice(2).replace(/\\/g, "/")}/src`;
    const w    = { cwd: l.project };

    expect(commandReachesOutside(`ls ${msys}`, w)).toBeUndefined();
  });

  it("no longer flags ordinary commands as protected, but still catches tricks", () => {
    for (const c of [
      "sed -e s/foo/barbazqux/g file.txt",
      "grep -e someVeryLongIdentifier src",
      "python eval.py",
      "npm run eval",
      "ls .env*",
    ]) {
      expect(mentionsProtectedPath(c), c).toBe(false);
    }

    for (const c of [
      "cd .g?t",
      "cat .cl*/settings.json",
      "rm -rf .*",
      'eval "$X"',
      "powershell -enc ZQBjAGgAbwAgAGgAaQBoAGkAaABpAA==",
    ]) {
      expect(mentionsProtectedPath(c), c).toBe(true);
    }
  });
});

describe("guardAccess: outside always asks", () => {
  it("asks for reads, writes, listings and commands outside, even in yolo", () => {
    const l   = layout();
    const ctx = { cwd: l.project, permissions: "yolo" as const, protectedRoots: roots(l, [l.api]) };

    const cases: Array<[string, unknown]> = [
      ["Read", { file_path: join(l.other, "x.txt") }],
      ["Write", { file_path: join(l.other, "x.txt"), content: "x" }],
      ["Edit", { file_path: "../other/x.txt" }],
      ["LS", { path: l.other }],
      ["Glob", { pattern: `${l.other.replace(/\\/g, "/")}/**/*.ts` }],
      ["Glob", { pattern: "**/*.ts", path: l.other }],
      ["Bash", { command: `rm -rf ${l.other}` }],
      ["shell", { fullCommandText: "node build.js", possiblePaths: [join(l.other, "out.js")] }],
      ["mcp__fs__delete_file", { path: join(l.other, "x") }],
    ];

    for (const [tool, input] of cases) {
      const g = guardAccess(tool, input, "allow", ctx);

      expect(g.verdict, tool).toBe("ask");
      expect(g.outside, tool).toBeDefined();
    }
  });

  it("allows the same calls inside the project and inside an added folder", () => {
    const l   = layout();
    const ctx = { cwd: l.project, permissions: "yolo" as const, protectedRoots: roots(l, [l.api]) };

    for (const [tool, input] of [
      ["Read", { file_path: join(l.api, "x.ts") }],
      ["Write", { file_path: "src/a.ts", content: "x" }],
      ["Edit", { file_path: "../api/x.ts" }],
      ["Glob", { pattern: "src/**/*.ts" }],
      ["Grep", { pattern: "/api/", path: "src" }],
      ["Bash", { command: `ls ${l.api}` }],
      ["mcp__fs__read_file", { path: join(l.api, "x") }],
    ] as Array<[string, unknown]>) {
      expect(guardAccess(tool, input, "allow", ctx).verdict, tool).toBe("allow");
    }
  });

  it("still refuses protected paths, including inside an added folder", () => {
    const l   = layout();
    const ctx = { cwd: l.project, permissions: "yolo" as const, protectedRoots: roots(l, [l.api]) };

    expect(guardAccess("Write", { file_path: join(l.api, ".git", "hooks", "pre-commit") }, "allow", ctx).verdict).toBe(
      "deny",
    );

    expect(guardAccess("Write", { file_path: join(l.api, ".claude", "settings.json") }, "allow", ctx).verdict).toBe(
      "deny",
    );
  });

  it("only treats path-like arguments of unknown tools as paths", () => {
    const l = layout();
    const w = { cwd: l.project };

    expect(argsReachOutside({ text: "see /etc/passwd for details" }, w)).toBeUndefined();
    expect(argsReachOutside({ url: "https://x.example/a" }, w)).toBeUndefined();
    expect(argsReachOutside({ file: "/etc/passwd" }, w)).toBe("/etc/passwd");
    expect(argsReachOutside({ nested: { files: ["src/a", "../../x"] } }, w)).toBe("../../x");
  });
});

describe("Built-in file tools", () => {
  it("write outside the working folders only with the user's approval for that call", async () => {
    const l = layout();

    const tools = builtinTools({
      cwd:            l.project,
      bash:           { timeoutMs: 1000 } as never,
      checkWrite:     () => ({ ok: true }),
      protectedRoots: roots(l, [l.api]),
    });

    const write = tools.find((t) => t.name === "write_file")!;

    const refused = await runPortable(write, { path: join(l.other, "a.txt"), content: "x" });

    expect(refused.isError).toBe(true);
    expect(existsSync(join(l.other, "a.txt"))).toBe(false);

    const approved = await runPortable(write, { path: join(l.other, "a.txt"), content: "x", [OUTSIDE_APPROVED]: true });

    expect(approved.isError).toBe(false);
    expect(readFileSync(join(l.other, "a.txt"), "utf8")).toBe("x");

    const added = await runPortable(write, { path: join(l.api, "b.txt"), content: "y" });

    expect(added.isError).toBe(false);
  });
});

describe("Working folders in the manager", () => {
  it("adds, lists and removes folders, from the session and from config", () => {
    const l                 = layout();
    const { config, paths } = loadConfig(l.project, { additionalDirectories: ["../api"] });

    manager = new AgentManager(config, paths, l.project, { persist: false });

    expect(manager.rootsFor(l.project).extra).toEqual(
      [l.api].map((d) => expect.stringMatching(new RegExp(`${d.slice(-3)}$`, "i"))),
    );

    expect(manager.addWorkDir(l.other)).toMatch(/Added working folder/);
    expect(manager.rootsFor(l.project).extra).toHaveLength(2);
    expect(manager.addWorkDir(l.other)).toMatch(/already/);
    expect(() => manager!.addWorkDir(join(l.project, "nope"))).toThrow(/No such folder/);
    expect(() => manager!.addWorkDir(join(l.project, ".multifox"))).toThrow(/configuration/);
    expect(() => manager!.removeWorkspace(l.api)).toThrow(/config\.yaml/);
    expect(manager.removeWorkspace(l.other)).toMatch(/Removed/);
    expect(manager.rootsFor(l.project).extra).toHaveLength(1);
  });

  it('an "always" answer never covers a call outside the working folders', () => {
    const l                 = layout();
    const { config, paths } = loadConfig(l.project);

    manager = new AgentManager(config, paths, l.project, { persist: false });

    expect(approvalScope("Write", { file_path: join(l.api, "a.ts") }, l.project, {}, [l.api])!.label).toMatch(
      /edits under/,
    );

    expect(approvalScope("Write", { file_path: join(l.other, "a.ts") }, l.project, {}, [l.api])).toBeUndefined();
  });

  it("an own-model agent in yolo asks before writing outside, and writes once approved", async () => {
    const l    = layout();
    const file = join(l.other, "out.txt");
    let turn   = 0;

    server = await fakeOpenAI(() =>
      ++turn === 1 ? { toolCalls: [{ name: "write_file", args: { path: file, content: "fox" } }] } : { text: "done" },
    );

    const { config, paths } = loadConfig(l.project, { permissions: "yolo" });

    manager = new AgentManager(config, paths, l.project, { persist: false });
    saveProvider(manager.paths, "fake", { type: "openai-compat", baseURL: server.url, apiKey: "x", defaultModel: "m" });

    const a = await manager.spawn({ provider: "fake", name: "a" });
    const asked: Array<{ outside?: string; scope?: unknown }> = [];

    manager.on("permission", (p: { agentId: string; outside?: string; scope?: unknown }) => {
      asked.push(p);
      manager!.resolvePermission(p.agentId, "always");
    });

    a.send("write it");
    await a.waitForIdle();
    expect(asked).toHaveLength(1);
    expect(asked[0]!.outside).toBeDefined();
    expect(asked[0]!.scope).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe("fox");
  });

  it("tells agents about added folders", async () => {
    const l                 = layout();
    const { config, paths } = loadConfig(l.project, { defaultProvider: "mock" });

    manager = new AgentManager(config, paths, l.project, { persist: false });

    const a = await manager.spawn({ name: "a" });

    manager.addWorkDir(l.api);

    // Added folders are listed by their real path (the temp folder may be a link or a short name).
    expect(a.modeNote).toContain(realpathSync.native(l.api));
    expect(insideRoots({ cwd: l.project, extra: manager.rootsFor(l.project).extra }, join(l.api, "x"))).toBe(true);
  });
});
