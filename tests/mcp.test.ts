import { describe, it, expect, afterEach } from "vitest";
import { writeFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tempEnv } from "./helpers";
import { loadConfig, initProject } from "../src/config/loader";
import { isTrusted, trustProject } from "../src/config/trust";
import { listMcp, mcpProblems, removeMcp, saveMcp } from "../src/registry/mcp";
import { AgentManager } from "../src/core/agent-manager";
import { McpPool } from "../src/mcp/client";

const ECHO = resolve(__dirname, "fixtures/echo-mcp-server.mjs");

let env: ReturnType<typeof tempEnv> | undefined;
let manager: AgentManager | undefined;

afterEach(async () => {
  await manager?.shutdown();
  env?.cleanup();
  env = manager = undefined;
});

function project(mcpJson?: unknown) {
  env = tempEnv();
  initProject(env.project);

  if (mcpJson !== undefined) {
    writeFileSync(
      join(env.project, ".multifox", "mcp.json"),
      typeof mcpJson === "string" ? mcpJson : JSON.stringify(mcpJson),
    );
  }

  return loadConfig(env.project, { defaultProvider: "mock" });
}

describe("MCP registry", () => {
  it("reads url-only and streamable-http entries (VS Code / Cursor spellings) as http", () => {
    const { paths } = project();

    saveMcp(paths, "keep", { command: "node" });

    writeFileSync(
      paths.project.mcp,
      JSON.stringify({
        mcpServers: {
          a: { url: "https://x/mcp" },
          b: { type: "streamable-http", url: "https://y/mcp" },
          c: { type: "local", command: "node" },
        },
      }),
    );

    trustProject(paths); // edited outside MultiFox, so the user trusts it again

    const byName = Object.fromEntries(listMcp(paths).map((m) => [m.name, m.def]));

    expect(byName.a).toMatchObject({ type: "http", url: "https://x/mcp" });
    expect(byName.b).toMatchObject({ type: "http", url: "https://y/mcp" });
    expect(byName.c).toMatchObject({ command: "node" });
    expect(mcpProblems(paths)).toEqual([]);
  });

  it("one invalid entry is reported and does not hide the others", () => {
    const { paths } = project();

    saveMcp(paths, "good", { command: "node", args: ["x"] });

    const file = paths.project.mcp;
    const raw  = JSON.parse(readFileSync(file, "utf8"));

    raw.mcpServers.bad   = { nope: true };
    raw.mcpServers.webby = { url: "https://x/mcp" };
    writeFileSync(file, JSON.stringify(raw));

    // saveMcp trusts the project it wrote; trust again after the manual edit.
    const trusted = loadConfig(env!.project, { defaultProvider: "mock" });

    expect(isTrusted(trusted.paths)).toBe(false);
    trustProject(trusted.paths);

    const names = listMcp(trusted.paths)
      .map((m) => m.name)
      .sort();

    expect(names).toEqual(["good", "webby"]);
    expect(mcpProblems(trusted.paths).join("\n")).toMatch(/server 'bad' skipped/);

    expect(listMcp(trusted.paths).find((m) => m.name === "webby")?.def).toMatchObject({
      type: "http",
      url:  "https://x/mcp",
    });
  });

  it("malformed JSON is reported instead of throwing, and saving refuses to overwrite it", () => {
    const { paths } = project("{ not json");

    expect(listMcp(paths)).toEqual([]);
    expect(mcpProblems(paths).join("\n")).toMatch(/not valid JSON/);
    expect(() => saveMcp(paths, "x", { command: "node" })).toThrow();
  });

  it("saving or removing a server keeps entries it could not parse", () => {
    const { paths } = project();

    saveMcp(paths, "one", { command: "node" });

    const raw = JSON.parse(readFileSync(paths.project.mcp, "utf8"));

    raw.mcpServers.weird = { future: "field" };
    writeFileSync(paths.project.mcp, JSON.stringify(raw));
    saveMcp(paths, "two", { command: "node" });
    expect(removeMcp(paths, "one")).toBe(true);

    expect(Object.keys(JSON.parse(readFileSync(paths.project.mcp, "utf8")).mcpServers).sort()).toEqual([
      "two",
      "weird",
    ]);
  });

  it("says why project servers are hidden when the project is not trusted", () => {
    const { paths } = project({ mcpServers: { echo: { command: "node" } } });

    expect(isTrusted(paths)).toBe(false);
    expect(listMcp(paths)).toEqual([]);
    expect(mcpProblems(paths).join("\n")).toMatch(/hidden until you trust.*echo/);
  });
});

describe("which servers an agent gets", () => {
  async function setup() {
    const { config, paths } = project();

    saveMcp(paths, "alpha", { command: "node" });
    saveMcp(paths, "beta", { command: "node" });
    saveMcp(paths, "off", { command: "node", disabled: true });
    manager = new AgentManager(config, paths, env!.project);

    return (names: string[]) =>
      Object.keys((manager as unknown as { mcpFor(n: string[]): object }).mcpFor(names)).sort();
  }

  it("no list (the default agent) = every enabled server", async () => {
    const mcpFor = await setup();

    expect(mcpFor([])).toEqual(["alpha", "beta"]);
    expect(mcpFor(["*"])).toEqual(["alpha", "beta"]);
  });

  it("a list picks by name, and `none` opts out", async () => {
    const mcpFor = await setup();

    expect(mcpFor(["beta"])).toEqual(["beta"]);
    expect(mcpFor(["none"])).toEqual([]);
    expect(mcpFor(["off"])).toEqual([]);
  });

  it("warns in the transcript when a server is hidden, for an agent started without a list", async () => {
    const { config, paths } = project({ mcpServers: { echo: { command: "node" } } });

    manager = new AgentManager(config, paths, env!.project);

    const agent = await manager.spawn({ name: "w" });

    expect(agent.transcript.map((t) => t.text).join("\n")).toMatch(/MCP: Project servers hidden/);
  });
});

describe("MCP client (BYOM)", () => {
  it("connects to a stdio server, lists its tools and calls one", async () => {
    const pool = await McpPool.connect({ echo: { command: process.execPath, args: [ECHO] } }, process.cwd());

    try {
      expect(pool.errors).toEqual([]);
      expect(pool.tools.map((t) => t.name)).toEqual(["mcp__echo__echo"]);
      expect(await pool.call("mcp__echo__echo", { text: "hi" })).toEqual({ output: "echo: hi", isError: false });
    } finally {
      await pool.close();
    }
  }, 30000);

  it("reports a server that cannot start while keeping the working one", async () => {
    const pool = await McpPool.connect(
      { echo: { command: process.execPath, args: [ECHO] }, broken: { command: "definitely-not-a-real-command-xyz" } },
      process.cwd(),
    );

    try {
      expect(pool.tools.map((t) => t.server)).toEqual(["echo"]);
      expect(pool.errors.join("\n")).toMatch(/^broken:/m);
    } finally {
      await pool.close();
    }
  }, 30000);
});
