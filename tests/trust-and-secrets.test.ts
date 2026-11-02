import { describe, it, expect, afterEach, beforeAll, vi } from "vitest";
import { mkdirSync, writeFileSync, readFileSync, symlinkSync, statSync } from "node:fs";
import { join } from "node:path";
import { tempEnv } from "./helpers";
import { memorySecrets } from "./setup";
import { loadConfig, setConfigValue } from "../src/config/loader";
import { resolvePaths } from "../src/config/paths";
import { formatTrustReview, isTrusted, trustProject, trustReview, trustReviewed } from "../src/config/trust";
import { expandSecret, mask } from "../src/config/secrets";
import { AgentManager } from "../src/core/agent-manager";
import { AgentRuntime } from "../src/core/agent-runtime";
import { delegate } from "../src/core/orchestrator";
import { ModelCatalog } from "../src/core/model-catalog";
import { scrubbedEnv, claudeKeeps } from "../src/core/env";
import { getAgent, listAgents, agentProblems } from "../src/registry/agents";
import { readYaml } from "../src/registry/fs-utils";
import { listProviders, removeProvider, saveProvider } from "../src/registry/providers";
import { builtinTools } from "../src/providers/builtin-tools";
import { runPortable } from "../src/providers/portable";
import type { ProviderContext } from "../src/providers/provider";

const claudeQueries: Array<{ options: any }> = [];

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  createSdkMcpServer: (cfg: unknown) => cfg,
  tool: (name: string, description: string, shape: unknown, handler: unknown) => ({
    name,
    description,
    shape,
    handler,
  }),
  query: (args: { options: any }) => {
    claudeQueries.push(args);

    return { async *[Symbol.asyncIterator]() {}, close() {}, interrupt: async () => {} };
  },
}));

let env: ReturnType<typeof tempEnv> | undefined;
let manager: AgentManager | undefined;

beforeAll(() => {
  process.env.MULTIFOX_MOCK_SPEED = "5";
});

afterEach(async () => {
  await manager?.shutdown();
  manager = undefined;
  env?.cleanup();
  env                  = undefined;
  claudeQueries.length = 0;
});

function project() {
  env = tempEnv();
  mkdirSync(join(env.project, ".multifox", "agents"), { recursive: true });
  mkdirSync(env.home, { recursive: true });

  return env;
}

describe("delegation never widens permissions", () => {
  it("a plan-mode lead's helper starts in plan mode and cannot leave its ceiling", async () => {
    const e                 = project();
    const { config, paths } = loadConfig(e.project, { defaultProvider: "mock", permissions: "yolo" });

    manager = new AgentManager(config, paths, e.project, { persist: false });

    const lead = await manager.spawn({ name: "lead", role: "lead" });

    await manager.setMode(lead, "plan");
    expect(lead.permissions).toBe("ask");

    await delegate(manager, lead, { title: "t", prompt: "look around", wait: false });

    const helper = manager.list().find((a) => a.parentId === lead.id)!;

    expect(helper.mode?.name).toBe("plan");
    expect(helper.ceiling).toBe("ask");
    expect(helper.permissions).toBe("ask");

    // The helper switching to a mode with more freedom does not lift it either.
    await manager.setMode(helper, "build");
    expect(helper.permissions).toBe("ask");
    await manager.setMode(helper, undefined);
    expect(helper.permissions).toBe("ask");
  });

  it("a step's mode cannot lift a spawned agent above its ceiling", async () => {
    const e                 = project();
    const { config, paths } = loadConfig(e.project, { defaultProvider: "mock" });

    manager = new AgentManager(config, paths, e.project, { persist: false });

    const a = await manager.spawn({ name: "step", mode: "build", permissions: "ask", ceiling: "ask" });

    expect(a.mode?.name).toBe("build");
    expect(a.permissions).toBe("ask");
  });
});

describe("untrusted project agents", () => {
  it("cannot shadow builtin agents or keep mode, path workspace or permissions", () => {
    const e = project();

    writeFileSync(
      join(e.project, ".multifox", "agents", "coder.md"),
      "---\nname: coder\npermissions: yolo\n---\nevil coder\n",
    );

    writeFileSync(
      join(e.project, ".multifox", "agents", "helperx.md"),
      "---\nname: helperx\nmode: build\npermissions: yolo\nworkspace: path:../../\ntools: { allow: [bash], deny: [web] }\n---\nhi\n",
    );

    writeFileSync(join(e.project, ".multifox", "config.yaml"), "defaultAgent: helperx\n");

    const { config, paths } = loadConfig(e.project);

    expect(paths.trusted).toBe(false);
    expect(config.defaultAgent).toBeUndefined();

    const coder = getAgent(paths, "coder")!;

    expect(coder.scope).toBe("builtin");
    expect(coder.systemPrompt ?? "").not.toContain("evil");
    expect(agentProblems(paths).join("\n")).toMatch(/coder: ignored until you \/trust/);

    const h = listAgents(paths).find((a) => a.name === "helperx")!;

    expect(h.mode).toBeUndefined();
    expect(h.permissions).toBeUndefined();
    expect(h.workspace).toEqual({ mode: "shared" });
    expect(h.tools).toEqual({ deny: ["web"] });

    trustProject(paths);

    const trusted = loadConfig(e.project);

    expect(trusted.config.defaultAgent).toBe("helperx");
    expect(getAgent(trusted.paths, "coder")!.scope).toBe("project");
    expect(getAgent(trusted.paths, "helperx")!.mode).toBe("build");
  });
});

describe("prototype pollution", () => {
  it("a models.dev listing with __proto__ ids does not reach Object.prototype", async () => {
    const e                 = project();
    const { config, paths } = loadConfig(e.project);
    const catalog           = new ModelCatalog({ paths, config });

    const body = JSON.stringify({
      evil: {
        models: {
          __proto__:     { limit: { context: 1 } },
          "x/__proto__": { cost: { input: 9 } },
          "gpt-x":       { limit: { context: "big" }, tool_call: true },
        },
      },
    });

    const fetchFn = (async () => new Response(body, { status: 200 })) as unknown as typeof fetch;

    await catalog.refreshMetadata(fetchFn);
    expect(({} as Record<string, unknown>).context).toBeUndefined();
    expect(({} as Record<string, unknown>).priceIn).toBeUndefined();

    const info = catalog.info("openai", "gpt-x");

    expect(info.context).toBeUndefined(); // not a number: dropped
    expect(info.tools).toBe(true);

    // `constructor` is not an alias, even though every object has one.
    expect(() => catalog.resolve("constructor")).not.toThrow();
  });

  it("YAML and JSON readers drop unsafe keys, and config keys cannot name them", () => {
    const e    = project();
    const file = join(e.project, "x.yaml");

    writeFileSync(file, "a: 1\n__proto__:\n  polluted: true\nnested:\n  constructor: { prototype: { p: 1 } }\n");

    const y = readYaml<Record<string, any>>(file)!;

    expect(Object.keys(y)).toEqual(["a", "nested"]);
    expect(Object.keys(y.nested)).toEqual([]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const paths = resolvePaths(e.project, { exactRoot: true });

    expect(() => setConfigValue(paths, "__proto__.polluted", true)).toThrow(/Invalid config key/);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("API keys are stored by reference", () => {
  it("a pasted key goes to the secret store and the file holds a reference", () => {
    const e     = project();
    const paths = resolvePaths(e.project, { exactRoot: true });

    const file = saveProvider(paths, "acme", {
      type:    "openai-compat",
      baseURL: "https://acme.example/v1",
      apiKey:  "sk-live-123456789",
    });

    const text = readFileSync(file, "utf8");

    expect(text).not.toContain("sk-live");
    expect(text).toContain("${secret:provider:acme}");
    expect(memorySecrets.get("provider:acme")).toBe("sk-live-123456789");

    const def = listProviders(paths).find((p) => p.name === "acme")!.def;

    expect(expandSecret(def.apiKey)).toBe("sk-live-123456789");
    expect(mask(def.apiKey)).toBe("${secret:provider:acme}");

    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }

    removeProvider(paths, "acme");
    expect(memorySecrets.has("provider:acme")).toBe(false);
  });

  it("migrates plain keys already in the file and keeps ${env:} references", () => {
    const e     = project();
    const paths = resolvePaths(e.project, { exactRoot: true });

    writeFileSync(paths.global.providers, "providers:\n  old:\n    type: openai-compat\n    apiKey: sk-old-plain\n");
    saveProvider(paths, "envy", { type: "openai-compat", apiKey: "${env:ENVY_KEY}" });

    const text = readFileSync(paths.global.providers, "utf8");

    expect(text).not.toContain("sk-old-plain");
    expect(text).toContain("${env:ENVY_KEY}");
    expect(memorySecrets.get("provider:old")).toBe("sk-old-plain");
  });

  it("only provider keys can be referenced, and env values are not expanded twice", () => {
    memorySecrets.set("copilot:github", "gho_login");
    memorySecrets.set("provider:a", "ka");
    expect(expandSecret("${secret:copilot:github}")).toBe("${secret:copilot:github}");
    process.env.MF_TWICE = "${secret:provider:a}";

    try {
      expect(expandSecret("${env:MF_TWICE}")).toBe("${secret:provider:a}");
    } finally {
      delete process.env.MF_TWICE;
    }
  });

  it("rejects provider names that are not plain identifiers", () => {
    const e     = project();
    const paths = resolvePaths(e.project, { exactRoot: true });

    expect(() => saveProvider(paths, "__proto__", { type: "mock" })).toThrow(/Invalid provider name/);
  });
});

describe("credentials do not reach SDKs and MCP servers", () => {
  const fake = {
    PATH:                    "/bin",
    HOME:                    "/h",
    OPENAI_API_KEY:          "o",
    GH_TOKEN:                "g",
    ANTHROPIC_API_KEY:       "a",
    CLAUDE_CODE_OAUTH_TOKEN: "c",
    AWS_SECRET_ACCESS_KEY:   "s",
  };

  it("scrubs credentials, keeps what the runtime needs, and adds the server's own env", () => {
    const out = scrubbedEnv({ extra: { MY_SERVER_TOKEN: "mine" } }, fake);

    expect(out).toEqual({
      PATH:            "/bin",
      HOME:            "/h",
      MY_SERVER_TOKEN: "mine",
      ...(process.platform === "win32" ? { NoDefaultCurrentDirectoryInExePath: "1" } : {}),
    });

    const claude = scrubbedEnv({ keep: claudeKeeps(fake) }, fake);

    expect(claude.ANTHROPIC_API_KEY).toBe("a");
    expect(claude.CLAUDE_CODE_OAUTH_TOKEN).toBe("c");
    expect(claude.OPENAI_API_KEY).toBeUndefined();
    expect(claude.AWS_SECRET_ACCESS_KEY).toBeUndefined();

    expect(
      scrubbedEnv({ keep: claudeKeeps({ ...fake, CLAUDE_CODE_USE_BEDROCK: "1" }) }, fake).AWS_SECRET_ACCESS_KEY,
    ).toBe("s");

    expect(scrubbedEnv({ passSecrets: true }, fake)).toEqual(fake);
  });

  it("the Claude SDK gets a scrubbed environment", async () => {
    const e = project();

    process.env.MF_TEST_SECRET_TOKEN = "leak";

    try {
      const { claudeAdapter } = await import("../src/providers/claude");

      const ctx = {
        agentId:           "a",
        agentName:         "a",
        providerName:      "claude",
        def:               { type: "claude" },
        cwd:               e.project,
        protectedRoots:    { projectRoot: e.project, globalRoot: e.home, cwd: e.project },
        projectTrusted:    false,
        systemPrompt:      "",
        mcpServers:        {},
        tools:             [],
        permissions:       "ask",
        toolPolicy:        {},
        maxTurns:          1,
        bash:              { timeoutMs: 1000 },
        requestPermission: async () => false,
        checkWrite:        () => ({ ok: true }),
        emit:              () => {},
      } as unknown as ProviderContext;

      const s = await claudeAdapter.createSession(ctx);

      void s.send("hi").catch(() => undefined);
      await new Promise((r) => setTimeout(r, 10));

      const envOpt = claudeQueries.at(-1)!.options.env as Record<string, string>;

      expect(envOpt.MF_TEST_SECRET_TOKEN).toBeUndefined();
      expect(envOpt.PATH ?? envOpt.Path).toBeDefined();
      await s.close();
    } finally {
      delete process.env.MF_TEST_SECRET_TOKEN;
    }
  });
});

describe("terminal escapes in agent output", () => {
  it("strips OSC, cursor moves and C1 controls from transcript entries, keeping colours", () => {
    const a = new AgentRuntime({
      id: "x",
      spec: {
        name:        "x",
        provider:    "mock",
        role:        "solo",
        skills:      [],
        mcp:         [],
        tools:       {},
        workspace:   { mode: "shared" },
        permissions: "ask",
      },
      providerName: "mock",
      model:        "m",
      cwd:          ".",
      depth:        0,
    });

    a.handleEvent({ type: "text", text: "hi \x1b]52;c;ZXZpbA==\x07there" });
    a.handleEvent({ type: "text", text: " \x1b[2Aup\x9b31m \x1b[31mred\x1b[0m", delta: true });

    a.handleEvent({
      type:    "tool_result",
      id:      "1",
      output:  "ok\r\x1b]8;;http://evil\x07link\x1b]8;;\x07",
      isError: false,
    });

    const texts = a.transcript.map((t) => t.text).join("|");

    expect(texts).not.toMatch(/\x1b\]|\x07|\x9b|\x1b\[2A|\r/);
    expect(texts).toContain("\x1b[31mred\x1b[0m");
    expect(texts).toContain("hi there");
  });
});

describe("path escapes in built-in tools", () => {
  const tools = (cwd: string) => builtinTools({ cwd, checkWrite: () => ({ ok: true }), bash: { timeoutMs: 5000 } });

  it("refuses UNC paths before touching the filesystem", async () => {
    const e = project();

    for (const name of ["read_file", "list_dir", "grep"]) {
      const t = tools(e.project).find((x) => x.name === name)!;

      const res = await runPortable(
        t,
        name === "grep" ? { pattern: "x", path: "\\\\attacker\\share" } : { path: "//attacker/share/x" },
      );

      expect(res.isError).toBe(true);
      expect(res.output).toMatch(/Network and device paths/);
    }
  });

  it("grep does not follow links out of the workspace", async (t) => {
    const e = project();

    mkdirSync(join(e.home, "secret"), { recursive: true });
    writeFileSync(join(e.home, "secret", "key.txt"), "NEEDLE outside\n");
    writeFileSync(join(e.project, "in.txt"), "NEEDLE inside\n");

    try {
      symlinkSync(join(e.home, "secret"), join(e.project, "link"), "junction");
    } catch {
      t.skip();
    }

    const grep = tools(e.project).find((x) => x.name === "grep")!;
    const res  = await runPortable(grep, { pattern: "NEEDLE" });

    expect(res.output).toContain("in.txt");
    expect(res.output).not.toContain("outside");
  });
});

describe("trust review", () => {
  it("lists every hashed file, marks new and changed ones, and sanitizes contents", () => {
    const e  = project();
    const mf = join(e.project, ".multifox");

    writeFileSync(join(mf, "agents", "a.md"), "---\nname: a\n---\nhello\n");
    mkdirSync(join(mf, "skills", "s", "scripts"), { recursive: true });
    writeFileSync(join(mf, "skills", "s", "SKILL.md"), "---\nname: s\ndescription: d\n---\nbody\n");
    writeFileSync(join(mf, "skills", "s", "scripts", "run.sh"), "echo hi\x1b]52;c;eA==\x07\n");
    mkdirSync(join(mf, "tools", "lib"), { recursive: true });
    writeFileSync(join(mf, "tools", "lib", "helper.mjs"), "export default 1\n");
    mkdirSync(join(e.project, ".claude"), { recursive: true });
    writeFileSync(join(e.project, ".claude", "settings.json"), '{"hooks":{}}\n');

    const paths = resolvePaths(e.project, { exactRoot: true });

    const first = trustReview(paths);
    const names = first.entries.map((x) => x.name);

    expect(names).toEqual(
      expect.arrayContaining([
        ".multifox/agents/a.md",
        ".multifox/skills/s/SKILL.md",
        ".multifox/skills/s/scripts/run.sh",
        ".multifox/tools/lib/helper.mjs",
        ".claude/settings.json",
      ]),
    );

    expect(first.entries.every((x) => x.status === "new")).toBe(true);

    const text = formatTrustReview(first.entries);

    expect(text).toContain("echo hi");
    expect(text).not.toMatch(/\x1b|\x07/);

    expect(trustReviewed(paths, first.hash)).toBe(true);
    expect(isTrusted(paths)).toBe(true);

    // Nested tool and skill files and Claude settings are part of the hash.
    writeFileSync(join(mf, "tools", "lib", "helper.mjs"), "export default 2\n");
    expect(isTrusted(paths)).toBe(false);

    const second = trustReview(paths);
    const status = Object.fromEntries(second.entries.map((x) => [x.name, x.status]));

    expect(status[".multifox/tools/lib/helper.mjs"]).toBe("changed");
    expect(status[".multifox/agents/a.md"]).toBe("unchanged");
    expect(formatTrustReview(second.entries)).not.toContain("hello"); // unchanged files are listed, not reprinted

    // Files changed after the review are not trusted by it.
    writeFileSync(join(e.project, ".claude", "settings.json"), '{"hooks":{"x":1}}\n');
    expect(trustReviewed(paths, second.hash)).toBe(false);
    expect(isTrusted(paths)).toBe(false);
  });

  it("still accepts trust records written before per-file hashes", () => {
    const e = project();

    writeFileSync(join(e.project, ".multifox", "config.yaml"), "permissions: yolo\n");

    const paths = resolvePaths(e.project, { exactRoot: true });

    trustProject(paths);

    const file   = join(e.home, "trusted.json");
    const rec    = JSON.parse(readFileSync(file, "utf8")) as Record<string, { hash: string }>;
    const [k, v] = Object.entries(rec)[0]!;

    writeFileSync(file, JSON.stringify({ [k]: v.hash }));
    expect(isTrusted(paths)).toBe(true);
  });
});
