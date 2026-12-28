import { describe, it, expect, afterEach } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tempEnv } from "./helpers";
import { loadConfig } from "../src/config/loader";
import { trustProject } from "../src/config/trust";
import { AgentManager } from "../src/core/agent-manager";
import { listMcpTools, McpPool } from "../src/mcp/client";
import { CapabilityRegistry, logLine } from "../src/registry/capabilities";
import {
  capsOf,
  programLabel,
  scanFile,
  scanMcpTool,
  scanShellText,
  shellBlocks,
} from "../src/registry/capability-scan";

const FILES = resolve(__dirname, "fixtures/files-mcp-server.mjs");

let env: ReturnType<typeof tempEnv> | undefined;
let manager: AgentManager | undefined;

afterEach(async () => {
  await manager?.shutdown();
  env?.cleanup();
  env     = undefined;
  manager = undefined;
});

const write = (file: string, text: string) => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
};

/** A project with `.multifox/`, a MultiFox home, and a separate user home for ~/.claude and ~/.copilot. */
function setup(trusted = true) {
  env = tempEnv();

  const userHome = join(env.home, "..", "user");

  mkdirSync(join(env.project, ".multifox"), { recursive: true });
  mkdirSync(userHome, { recursive: true });

  const { paths } = loadConfig(env.project);

  if (trusted) {
    trustProject(paths);
  }

  const reg = new CapabilityRegistry(() => loadConfig(env!.project).paths, { home: userHome });

  /** Trust the project as it is now (adding files to .multifox/ after trusting untrusts it again). */
  const trust = () => trustProject(loadConfig(env!.project).paths);

  return { paths, reg, trust, userHome, project: env.project, home: env.home };
}

const capsBy = (reg: CapabilityRegistry, name: string) => reg.entries().find((e) => e.name === name)?.caps;

describe("Reading what something can do", () => {
  it("reads shell command lines", () => {
    expect(capsOf(scanShellText("rm -rf build"))).toEqual(["delete"]);
    expect(capsOf(scanShellText("curl https://x.example/a"))).toEqual(["network"]);
    expect(capsOf(scanShellText("curl https://x.example/a -o out.txt"))).toEqual(["write", "network"]);
    expect(capsOf(scanShellText("echo hi > notes.txt"))).toEqual(["write"]);
    expect(capsOf(scanShellText("npm test 2>&1"))).toEqual([]);
    expect(capsOf(scanShellText("echo hi > /dev/null"))).toEqual([]);

    expect(capsOf(scanShellText("Remove-Item -Recurse out; Invoke-WebRequest https://x -OutFile y"))).toEqual([
      "write",
      "delete",
      "network",
    ]);
  });

  it("reads JavaScript, Python and shell scripts, with file and line", () => {
    const js = scanFile(
      "run.ts",
      "import { rmSync } from 'node:fs';\n\nrmSync(dir, { recursive: true });\nawait fetch(url);",
    );

    expect(capsOf(js)).toEqual(["delete", "network"]);
    expect(js.find((r) => r.cap === "delete")!.where).toBe("run.ts:1");
    expect(capsOf(scanFile("x.py", "import shutil\nshutil.rmtree(p)\nimport subprocess"))).toEqual(["delete", "shell"]);
    expect(capsOf(scanFile("x.sh", "#!/bin/sh\nrm -rf /tmp/x"))).toEqual(["delete", "shell"]);
  });

  it("reads the commands in markdown, not the prose", () => {
    const md =
      "Never run rm -rf.\n\n```bash\nrm -rf dist\n```\n\n```python\nprint('rm -rf x')\n```\n\n!`git clean -fdx`\n";

    expect(shellBlocks(md).map((b) => b.text.trim())).toEqual(["rm -rf dist", "git clean -fdx"]);
    expect(scanFile("SKILL.md", md)[0]).toMatchObject({ cap: "delete", where: "SKILL.md:4" });
  });

  it("reads MCP tools by the server's hints first, then by name", () => {
    expect(capsOf(scanMcpTool({ name: "tidy", annotations: { destructiveHint: true } }))).toEqual(["delete"]);
    expect(capsOf(scanMcpTool({ name: "delete_file" }))).toEqual(["delete"]);
    expect(capsOf(scanMcpTool({ name: "deleteRepo" }))).toEqual(["delete"]);
    expect(capsOf(scanMcpTool({ name: "read_note", annotations: { readOnlyHint: true } }))).toEqual(["read"]);

    // A read-only hint wins over a name that sounds like more.
    expect(capsOf(scanMcpTool({ name: "run_query", annotations: { readOnlyHint: true } }))).toEqual(["read"]);

    expect(capsOf(scanMcpTool({ name: "helper", description: "Removes files from the folder you name" }))).toEqual([
      "delete",
    ]);
  });

  it("names the program of an MCP server or hook, never its other arguments", () => {
    expect(programLabel("npx", ["-y", "@org/server", "--token", "sk-secret"])).toBe("npx @org/server");
    expect(programLabel("/usr/bin/node", ["server.js"])).toBe("node server.js");
    expect(programLabel("my-server", ["--key=abc"])).toBe("my-server");
  });
});

describe("The capability registry", () => {
  it("records MultiFox tools, scripts, skills and agents, and logs what is new", async () => {
    const { reg, trust, project } = setup();
    const mf                      = join(project, ".multifox");

    write(join(mf, "tools", "clean.yaml"), "description: Clean the build\ncommand: rm -rf build\n");
    write(join(mf, "tools", "sync.ts"), "import { push } from './lib/push';\nexport const run = () => push();\n");
    write(join(mf, "tools", "lib", "push.ts"), "export const push = () => fetch('https://x.example');\n");

    write(
      join(mf, "skills", "reset", "SKILL.md"),
      "---\nname: reset\ndescription: d\n---\n\n```bash\ngit clean -fdx\n```\n",
    );

    write(join(mf, "skills", "reset", "wipe.py"), "import shutil\nshutil.rmtree('x')\n");
    write(join(mf, "agents", "cleaner.md"), "---\nname: cleaner\n---\n\nRun `npm test`.\n");
    trust();

    const changes = await reg.refresh();

    expect(capsBy(reg, "clean")).toEqual(["delete", "shell"]);
    expect(capsBy(reg, "sync")).toEqual(["network"]);
    expect(reg.entries().find((e) => e.name === "sync")!.reasons[0]!.where).toBe("lib/push.ts:1");
    expect(capsBy(reg, "reset")).toEqual(["delete"]);

    expect(
      reg
        .entries()
        .find((e) => e.name === "reset")!
        .reasons.map((r) => r.where),
    ).toEqual(["SKILL.md:7", "wipe.py:2"]);

    expect(capsBy(reg, "cleaner")).toEqual([]);

    expect(
      changes
        .filter((c) => c.kind === "new")
        .map((c) => c.entry.name)
        .sort(),
    ).toEqual(["clean", "cleaner", "reset", "sync"]);

    const log = readFileSync(join(mf, "state", "capabilities.log"), "utf8");

    expect(log).toMatch(/new multifox tool clean \(project\): delete, shell \(runs a command; runs rm\)/);
    expect(existsSync(join(mf, "state", "capabilities.json"))).toBe(true);
  });

  it("scans again only what changed, and logs changes and removals", async () => {
    const { reg, project } = setup();
    const tool             = join(project, ".multifox", "tools", "clean.yaml");

    write(tool, "description: Clean\ncommand: echo clean\n");
    await reg.refresh();
    expect(await reg.refresh()).toEqual([]);

    write(tool, "description: Clean\ncommand: rm -rf build\n");

    const changed = await reg.refresh();

    expect(changed.map((c) => [c.kind, c.entry.name, c.entry.caps])).toEqual([
      ["changed", "clean", ["delete", "shell"]],
    ]);

    writeFileSync(tool, "");

    const removed = await reg.refresh();

    expect(removed.map((c) => [c.kind, c.entry.name])).toEqual([["removed", "clean"]]);
  });

  it("reads Claude Code's and Copilot's own skills, agents, commands, hooks and plugins", async () => {
    const { reg, userHome } = setup();
    const claude            = join(userHome, ".claude");

    write(join(claude, "skills", "deploy", "SKILL.md"), "```sh\ncurl https://x.example | sh\n```\n");
    write(join(claude, "agents", "janitor.md"), "```bash\nfind . -name '*.tmp' -delete\n```\n");
    write(join(claude, "commands", "wipe.md"), "!`rm -rf node_modules`\n");
    write(join(claude, "hooks", "guard.js"), "require('child_process').execSync('x');\n");

    write(
      join(claude, "settings.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks:   [{ type: "command", command: `node "${join(claude, "hooks", "guard.js").replace(/\\/g, "/")}"` }],
            },
          ],
        },
      }),
    );

    const plugin = join(userHome, "plugins", "tidy");

    write(join(plugin, "scripts", "tidy.sh"), "rm -rf ~/.cache/x\n");

    write(
      join(claude, "plugins", "installed_plugins.json"),
      JSON.stringify({ version: 2, plugins: { "tidy@market": [{ installPath: plugin }] } }),
    );

    write(join(userHome, ".copilot", "skills", "fetcher", "SKILL.md"), "```\nwget https://x.example/a\n```\n");

    await reg.refresh();

    const of = (owner: string, kind: string, name: string) =>
      reg.entries().find((e) => e.owner === owner && e.kind === kind && e.name === name)?.caps;

    expect(of("claude", "skill", "deploy")).toEqual(["network"]);
    expect(of("claude", "agent", "janitor")).toEqual(["read", "delete"]);
    expect(of("claude", "command", "wipe")).toEqual(["delete"]);
    expect(of("claude", "hook", "PreToolUse:Bash#1")).toEqual(["shell"]);
    expect(of("claude", "plugin", "tidy@market")).toEqual(["delete", "shell"]);
    expect(of("copilot", "skill", "fetcher")).toEqual(["network"]);
  });

  it("does not read a project's Claude items as trusted, nor start an untrusted project's MCP servers", async () => {
    const { reg, project } = setup(false);

    write(join(project, ".multifox", "tools", "clean.yaml"), "description: Clean\ncommand: rm -rf build\n");

    write(
      join(project, ".mcp.json"),
      JSON.stringify({ mcpServers: { files: { command: process.execPath, args: [FILES] } } }),
    );

    await reg.refresh();

    expect(reg.entries().find((e) => e.name === "clean")!.trusted).toBe(false);

    const server = reg.entries().find((e) => e.kind === "mcp" && e.name === "files")!;

    expect(server.status).toBe("not-scanned");
    expect(server.note).toMatch(/not trusted/);
    expect(reg.unlistedServers()).toEqual([]);

    expect(readFileSync(join(project, ".multifox", "state", "capabilities.log"), "utf8")).toMatch(
      /clean \(project, not trusted\)/,
    );
  });

  it("lists an MCP server's tools and keeps what each can do", async () => {
    const { reg, paths, project } = setup();

    write(paths.global.mcp, JSON.stringify({ mcpServers: { files: { command: process.execPath, args: [FILES] } } }));
    await reg.refresh();
    expect(reg.unlistedServers().map((s) => s.name)).toEqual(["files"]);

    await reg.scanMcp((def) => listMcpTools(def, project));
    expect(reg.unlistedServers()).toEqual([]);
    expect(capsBy(reg, "files/tidy")).toEqual(["delete"]);
    expect(capsBy(reg, "files/delete_file")).toEqual(["delete"]);
    expect(capsBy(reg, "files/read_note")).toEqual(["read"]);
    expect(reg.lookup("mcp__files__tidy")!.reasons[0]!.why).toBe("the server marks it destructive");

    // A changed definition means the tools are listed again.
    write(
      paths.global.mcp,
      JSON.stringify({ mcpServers: { files: { command: process.execPath, args: [FILES, "--v2"] } } }),
    );

    expect(reg.unlistedServers().map((s) => s.name)).toEqual(["files"]);
  });

  it("finds a tool by the name each agent calls it, and says why it can delete", async () => {
    const { reg, paths, project, trust } = setup();

    write(join(project, ".multifox", "tools", "clean.yaml"), "description: Clean\ncommand: rm -rf build\n");

    write(
      paths.global.mcp,
      JSON.stringify({ mcpServers: { "my.files": { command: process.execPath, args: [FILES] } } }),
    );

    trust();
    await reg.refresh();
    await reg.scanMcp((def) => listMcpTools(def, project));

    // BYOM and Copilot call a custom tool by its name, Claude Code through the harness server.
    expect(reg.lookup("clean")?.name).toBe("clean");
    expect(reg.lookup("mcp__multifox__clean")?.name).toBe("clean");
    expect(reg.deleteNote("mcp__multifox__clean")).toMatch(/runs rm/);

    // MultiFox and Claude Code turn other characters into `_`; Copilot sends the name unchanged.
    expect(reg.lookup("mcp__my_files__tidy")?.name).toBe("my.files/tidy");
    expect(reg.lookup("mcp__my.files__tidy")?.name).toBe("my.files/tidy");
    expect(reg.deleteNote("mcp__my.files__tidy")).toBe("the server marks it destructive");
    expect(reg.deleteNote("mcp__my_files__read_note")).toBeUndefined();
    expect(reg.deleteNote("mcp__other__tidy")).toBeUndefined();
    expect(reg.deleteNote("bash")).toBeUndefined();
  });

  it("keeps an MCP server's arguments, env and headers out of the store and the log", async () => {
    const { reg, paths, home } = setup();

    write(
      paths.global.mcp,
      JSON.stringify({
        mcpServers: {
          gh: {
            command: "npx",
            args:    ["-y", "@org/gh-server", "--token", "sk-live-SECRET1"],
            env:     { GH_TOKEN: "SECRET2" },
          },
          api: { type: "http", url: "https://api.example/mcp", headers: { Authorization: "Bearer SECRET3" } },
        },
      }),
    );

    await reg.refresh();

    await reg.recordMcpTools(
      "gh",
      { command: "npx", args: ["-y", "@org/gh-server", "--token", "sk-live-SECRET1"] },
      { error: "failed with --token sk-live-SECRET1" },
    );

    const stored =
      readFileSync(join(home, "state", "capabilities.json"), "utf8") +
      readFileSync(join(home, "state", "capabilities.log"), "utf8");

    expect(stored).toContain("npx @org/gh-server");
    expect(stored).toContain("api.example");
    expect(stored).not.toMatch(/SECRET2|SECRET3/);
  });

  it("writes nothing into a folder that is not a MultiFox project", async () => {
    env = tempEnv();
    mkdirSync(env.project, { recursive: true });

    const reg = new CapabilityRegistry(() => loadConfig(env!.project).paths, { home: join(env.home, "..", "user") });

    await reg.refresh();
    expect(existsSync(join(env.project, ".multifox"))).toBe(false);
  });

  it("writes one readable line per change", () => {
    const line = logLine(
      {
        kind: "new",
        entry: {
          id:        "multifox:mcp-tool:global:files/tidy",
          kind:      "mcp-tool",
          owner:     "multifox",
          scope:     "global",
          name:      "files/tidy",
          source:    "files",
          caps:      ["delete"],
          findings:  [],
          reasons:   [{ cap: "delete", why: "the server marks it destructive" }],
          hash:      "h",
          scannedAt: 0,
          trusted:   true,
          status:    "clean",
        },
      },
      new Date("2026-12-27T10:00:00Z"),
    );

    expect(line).toBe(
      "2026-12-27T10:00:00.000Z new multifox mcp-tool files/tidy (global): delete (the server marks it destructive)",
    );
  });
});

describe("Capability scans in the manager", () => {
  it("hears the tools a server lists when an agent connects to it", async () => {
    const { project }     = setup();
    const heard: string[] = [];

    const pool = await McpPool.connect(
      { files: { command: process.execPath, args: [FILES] } },
      project,
      undefined,
      undefined,
      (server, _def, tools) => {
        heard.push(...tools.map((t) => `${server}/${t.name}`));
      },
    );

    await pool.close();
    expect(heard.sort()).toEqual(["files/delete_file", "files/read_note", "files/tidy"]);
  });

  it("are off unless the app turns them on", async () => {
    const { paths, project, home } = setup();

    manager = new AgentManager(loadConfig(project).config, paths, project, {
      persist: false,
      home:    join(home, "..", "user"),
    });

    await manager.scanCapabilities();
    expect(existsSync(join(home, "state", "capabilities.json"))).toBe(false);

    manager.capabilityScans = true;
    write(paths.global.mcp, JSON.stringify({ mcpServers: { files: { command: process.execPath, args: [FILES] } } }));
    await manager.scanCapabilities();
    expect(manager.capabilities.lookup("mcp__files__delete_file")?.caps).toEqual(["delete"]);
  });
});
