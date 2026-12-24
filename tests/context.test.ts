import { describe, it, expect, afterEach } from "vitest";
import { resolve } from "node:path";
import { tempEnv, fakeOpenAI } from "./helpers";
import { initProject, loadConfig } from "../src/config/loader";
import { AgentManager } from "../src/core/agent-manager";
import { contextReport, type ContextReport } from "../src/core/context-report";
import { saveMcp } from "../src/registry/mcp";
import { saveProvider } from "../src/registry/providers";
import { contextCells, contextLines } from "../src/tui/ContextView";

const ECHO = resolve(__dirname, "fixtures/echo-mcp-server.mjs");

let env: ReturnType<typeof tempEnv> | undefined;
let manager: AgentManager | undefined;
let server: Awaited<ReturnType<typeof fakeOpenAI>> | undefined;

afterEach(async () => {
  await manager?.shutdown();
  server?.close();
  env?.cleanup();
  env     = undefined;
  manager = undefined;
  server  = undefined;
});

function setup(overrides: Record<string, unknown> = {}) {
  env = tempEnv();
  initProject(env.project);

  const { config, paths } = loadConfig(env.project, { defaultProvider: "mock", ...overrides });

  manager = new AgentManager(config, paths, env.project);

  return manager;
}

const screen = (r: ContextReport, all = false) =>
  contextLines(r, 100, { ascii: true, all })
    .map((l) => l.map((s) => s.text).join(""))
    .join("\n");

describe("/context", () => {
  it("breaks down an OpenAI-compatible agent's context, with the MCP servers that work and those that do not", async () => {
    server = await fakeOpenAI(() => ({ text: "hi" }));

    const m = setup({ modelInfo: { "fake/fake-model": { context: 100_000 } }, limits: { compactAt: 0.7 } });

    saveMcp(m.paths, "echo", { command: process.execPath, args: [ECHO] });
    saveMcp(m.paths, "gone", { command: "mfox-no-such-program" });

    saveProvider(m.paths, "fake", {
      type:         "openai-compat",
      baseURL:      server.url,
      apiKey:       "x",
      defaultModel: "fake-model",
    });

    const a = await m.spawn({ agent: "fake" });

    // Before the first call: what that call is going to cost.
    const before = await contextReport(m, a);

    expect(before.total).toBe(before.parts.reduce((n, p) => n + p.tokens, 0));

    expect(before.parts.map((p) => p.label)).toEqual(
      expect.arrayContaining(["System prompt", "File and shell tools", "MCP tools"]),
    );

    a.send("hello");
    await a.waitForIdle();

    const r = await contextReport(m, a);

    expect(r.total, "the size the API reported").toBe(10);
    expect(r).toMatchObject({ window: 100_000, compactsAt: 70_000, estimated: true, model: "fake/fake-model" });
    expect(r.parts.find((p) => p.label === "Messages and tool calls")!.tokens).toBeGreaterThan(0);

    const echo = r.mcp.find((s) => s.name === "echo")!;

    expect(echo).toMatchObject({ status: "connected", loaded: echo.tools });
    expect(echo.tools).toBeGreaterThan(0);
    expect(echo.tokens).toBeGreaterThan(0);

    expect(r.mcp.find((s) => s.name === "gone")).toMatchObject({
      status: "failed",
      error:  expect.stringContaining("not found on PATH"),
    });

    expect(screen({ ...r, mcp: [...r.mcp].reverse() }), "connected servers come first").toMatch(
      /\+ echo +connected[^\n]*\n +x gone +failed +.*not found on PATH/,
    );

    expect(screen(r)).toContain("Compacts by itself at 70.0k (70%)");
  });

  it("still reports the totals when the provider has no breakdown or does not answer", async () => {
    const m = setup();
    const a = await m.spawn({ agent: "mock" });

    a.handleEvent({ type: "context", tokens: 500, window: 2000 });

    expect(await contextReport(m, a)).toMatchObject({
      total:  500,
      window: 2000,
      note:   expect.stringContaining("does not report"),
    });

    a.session!.contextInfo = () => new Promise(() => undefined);

    const r = await contextReport(m, a, 20);

    expect(r).toMatchObject({ total: 500, note: "Could not read the breakdown: no answer in time" });
    expect(screen(r)).toContain("500 / 2.0k tokens (25%)");
  });

  it("draws the window to scale and keeps the long lists for `all`", () => {
    const r: ContextReport = {
      agent:    "a",
      model:    "m",
      total:    30_100,
      window:   100_000,
      buffer:   20_000,
      budgeted: false,
      sent:     0,
      received: 0,
      parts: [
        { label: "System prompt", tokens: 100 },
        { label: "Messages", tokens: 30_000 },
      ],
      mcp: [
        { name: "mail", status: "needs-auth" },
        { name: "docs", status: "connected", tools: 9, loaded: 2, tokens: 50 },
      ],
      lists: [{ title: "Memory files", items: [{ name: "AGENTS.md", tokens: 40 }] }],
    };

    const cells = contextCells(r);

    expect(cells).toHaveLength(100);

    // a small part still gets a square
    expect([0, 1, "free", "buffer"].map((k) => cells.filter((c) => c === k).length)).toEqual([1, 30, 49, 20]);
    expect(contextCells({ ...r, parts: [{ label: "x", tokens: 900_000 }] })).toEqual(Array(100).fill(0));

    const short = screen(r);

    expect(short).toContain("# # # # # # # # # #   30.1k / 100.0k tokens (30%)");
    expect(short).toContain("# System prompt: 100 (0.1%)");
    expect(short).toContain(". Free space: 49.9k (49.9%)");
    expect(short).toContain("x Auto-compact buffer: 20.0k (20%)");
    expect(short).toContain("1 more waiting for a sign-in");
    expect(short).toContain("7 MCP tools loaded on demand · Memory files: 1");
    expect(short).not.toContain("AGENTS.md");
    expect(screen(r, true)).toMatch(/mail +needs-auth[^]*AGENTS\.md +40/);
  });

  it("does not start a stopped agent to look at it", async () => {
    const m   = setup();
    const a   = await m.spawn({ agent: "mock" });
    let asked = false;

    a.session!.contextInfo = async () => ((asked = true), { parts: [], mcp: [] });
    await a.close();
    await contextReport(m, a);
    expect(asked).toBe(false);
  });

  it("empties the context figure on /clear", async () => {
    const m = setup();
    const a = await m.spawn({ agent: "mock" });

    a.handleEvent({ type: "context", tokens: 500 });
    await m.clearSession(a);
    expect(a.contextTokens).toBe(0);
  });

  it("lets no terminal escapes from server names or errors through", () => {
    const text = screen({
      agent:    "a",
      model:    "m",
      total:    1,
      budgeted: false,
      sent:     0,
      received: 0,
      parts:    [],
      mcp:      [{ name: "x\u001b]52;c;aGk=\u0007y", status: "failed", error: "bad\u001b[2J" }],
    });

    expect(text).not.toContain("\u001b");
    expect(text).not.toContain("\u0007");
  });
});
