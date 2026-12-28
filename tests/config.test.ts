import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tempEnv } from "./helpers";
import { loadConfig, initProject, setConfigValue, ignoredChange } from "../src/config/loader";
import { resolvePaths } from "../src/config/paths";
import { trustProject } from "../src/config/trust";
import { listAgents, saveAgent, removeAgent, getAgent } from "../src/registry/agents";
import { listSkills, saveSkill, parseSkill } from "../src/registry/skills";
import { listMcp, saveMcp, setMcpDisabled } from "../src/registry/mcp";
import { listProviders, saveProvider, resolveProviderRef } from "../src/registry/providers";
import { expandSecret } from "../src/config/secrets";
import { AgentDefSchema } from "../src/config/schema";

let env: ReturnType<typeof tempEnv>;

afterEach(() => env?.cleanup());

describe("config", () => {
  it("merges defaults <- global <- project <- overrides", () => {
    env = tempEnv();
    mkdirSync(join(env.home), { recursive: true });
    mkdirSync(join(env.project, ".multifox"), { recursive: true });
    writeFileSync(join(env.home, "config.yaml"), "defaultProvider: copilot\nlimits:\n  maxConcurrentAgents: 3\n");

    writeFileSync(
      join(env.project, ".multifox", "config.yaml"),
      "defaultModel: m-proj\nlimits:\n  maxDelegationDepth: 1\n",
    );

    // An untrusted project may not pick the default model (whose provider gets the prompts).
    expect(loadConfig(env.project).config.defaultModel).toBeUndefined();
    trustProject(resolvePaths(env.project));

    const { config } = loadConfig(env.project, { permissions: "yolo" });

    expect(config.defaultProvider).toBe("copilot");
    expect(config.defaultModel).toBe("m-proj");
    expect(config.limits.maxConcurrentAgents).toBe(3);
    expect(config.limits.maxDelegationDepth).toBe(1);
    expect(config.permissions).toBe("yolo");
  });

  it("init scaffolds project + global dirs and setConfigValue writes nested keys", () => {
    env = tempEnv();
    mkdirSync(env.project, { recursive: true });

    const { paths } = initProject(env.project);

    expect(existsSync(paths.project.config)).toBe(true);
    expect(existsSync(paths.project.mcp)).toBe(true);
    expect(existsSync(paths.global.agents)).toBe(true);
    setConfigValue(paths, "limits.maxTurns", 7);
    expect(loadConfig(env.project).config.limits.maxTurns).toBe(7);
  });

  it("does not treat the global home as a project root", () => {
    env = tempEnv();
    mkdirSync(env.project, { recursive: true });

    const p = resolvePaths(env.project);

    expect(p.projectRoot.toLowerCase()).toBe(env.project.toLowerCase());
  });

  it("expands env secrets", () => {
    process.env.MF_TEST_KEY = "abc";
    expect(expandSecret("Bearer ${env:MF_TEST_KEY}")).toBe("Bearer abc");
  });

  it("parses workspace shorthands", () => {
    expect(AgentDefSchema.parse({ name: "a", workspace: "worktree" }).workspace).toEqual({ mode: "worktree" });

    expect(AgentDefSchema.parse({ name: "a", workspace: "path:../x" }).workspace).toEqual({
      mode: "path",
      path: "../x",
    });
  });
});

describe("registries", () => {
  it("agents: builtin, save (project overrides builtin), remove", () => {
    env = tempEnv();

    const paths = resolvePaths(env.project, { exactRoot: true });

    expect(listAgents(paths).map((a) => a.name)).toContain("lead");
    saveAgent(paths, AgentDefSchema.parse({ name: "lead", provider: "copilot", role: "lead" }));
    expect(getAgent(paths, "lead")?.scope).toBe("project");
    expect(getAgent(paths, "lead")?.provider).toBe("copilot");
    expect(removeAgent(paths, "lead")).toBe(true);
    expect(getAgent(paths, "lead")?.scope).toBe("builtin");
  });

  it("skills: SKILL.md frontmatter round trip", () => {
    env = tempEnv();

    const paths = resolvePaths(env.project, { exactRoot: true });

    saveSkill(paths, { name: "tdd", description: "write tests first", body: "1. red\n2. green" }, "global");

    const s = listSkills(paths).filter((x) => x.scope !== "builtin");

    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ name: "tdd", description: "write tests first", scope: "global" });
    expect(parseSkill("no frontmatter", "x")).toEqual({ name: "x", description: "", body: "no frontmatter" });
  });

  it("mcp: claude-compatible mcpServers file, enable/disable", () => {
    env = tempEnv();

    const paths = resolvePaths(env.project, { exactRoot: true });

    saveMcp(paths, "fs", { command: "npx", args: ["-y", "server-fs"] });
    saveMcp(paths, "remote", { type: "http", url: "https://example.com/mcp" }, "global");

    expect(
      listMcp(paths)
        .map((m) => m.name)
        .sort(),
    ).toEqual(["fs", "remote"]);

    setMcpDisabled(paths, "fs", true);
    expect(listMcp(paths).find((m) => m.name === "fs")?.def.disabled).toBe(true);
  });

  it("providers: BYOM entries and provider:model refs", () => {
    env = tempEnv();

    const paths = resolvePaths(env.project, { exactRoot: true });

    saveProvider(paths, "lmstudio", {
      type:         "openai-compat",
      baseURL:      "http://localhost:1234/v1",
      defaultModel: "qwen",
    });

    expect(listProviders(paths).find((p) => p.name === "lmstudio")?.scope).toBe("global");
    expect(resolveProviderRef(paths, "lmstudio:llama3")).toMatchObject({ name: "lmstudio", model: "llama3" });
    expect(resolveProviderRef(paths, "openai-compat:lmstudio")?.name).toBe("lmstudio");
    expect(resolveProviderRef(paths, "nope")).toBeUndefined();
  });
});

describe("The config watcher", () => {
  it("skips MultiFox's own state, worktrees, logs and temp files, the folders themselves too", () => {
    for (const f of [
      "state",
      "state\\agents.json",
      "state/runs/x.json",
      "worktrees",
      "worktrees\\a",
      "logs\\a.log",
      "x.json.123.tmp",
      "rail-state.json",
    ]) {
      expect(ignoredChange(f), f).toBe(true);
    }

    for (const f of [
      "config.yaml",
      "skills\\a\\SKILL.md",
      "mcp.json",
      "statements.yaml",
      "agents\\state.md",
      "tools\\logs.ts",
    ]) {
      expect(ignoredChange(f), f).toBe(false);
    }
  });
});
