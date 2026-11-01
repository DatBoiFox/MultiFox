import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tempEnv, fakeOpenAI } from "./helpers";
import { loadConfig } from "../src/config/loader";
import { AgentManager } from "../src/core/agent-manager";
import { saveProvider } from "../src/registry/providers";
import { trimOutput, contextLevel, contextPercent } from "../src/core/tokens";
import { looksLikeNewTopic } from "../src/core/topic";
import { mcpCatalog, matchMcpTools } from "../src/mcp/client";
import { cacheShare } from "../src/tui/DenView";
import { topicOffer, phaseOffer } from "../src/commands/handoff";
import { createCollabTools } from "../src/core/collab-tools";
import type { AgentSnapshot } from "../src/core/types";
import {
  compactionCut,
  renderForSummary,
  summaryMessage,
  summaryOf,
  summaryRecallIds,
  summaryInput,
} from "../src/core/compact";
import { ContextStore, recallTool } from "../src/core/context-store";
import { pruneToolResults, CLEARED_MARK, type PrunableMessage } from "../src/core/prune";

let env: ReturnType<typeof tempEnv> | undefined;
let manager: AgentManager | undefined;
let server: Awaited<ReturnType<typeof fakeOpenAI>> | undefined;

afterEach(async () => {
  await manager?.shutdown();
  await server?.close();
  env?.cleanup();
  manager = undefined;
  server  = undefined;
  env     = undefined;
});

describe("trimOutput", () => {
  it("strips colour codes, folds repeated lines and progress rewrites", () => {
    const esc = String.fromCharCode(27);
    const cr  = String.fromCharCode(13);

    const raw = [
      `${esc}[31mFAIL${esc}[0m a.test`,
      "noise",
      "noise",
      "noise",
      "noise",
      "",
      "",
      "",
      `10%${cr}50%${cr}100%`,
      "done",
    ].join("\n");

    const out = trimOutput(raw);

    expect(out).toContain("FAIL a.test");
    expect(out).not.toContain(esc);
    expect(out).toContain("noise  [repeated 4x]");
    expect(out).toContain("100%");
    expect(out).not.toContain("10%");
    expect(out).not.toMatch(/\n\n\n/);
  });

  it("keeps the head and the tail of long output", () => {
    const lines = Array.from({ length: 2000 }, (_, i) => `line ${i}`);
    const out   = trimOutput(lines.join("\n"), { max: 1000 });

    expect(out.length).toBeLessThan(1200);
    expect(out).toContain("line 0");
    expect(out).toContain("line 1999");
    expect(out).toContain("chars omitted");
  });

  it("leaves short plain output alone", () => {
    expect(trimOutput("ok\nall good")).toBe("ok\nall good");
  });
});

describe("context meter", () => {
  it("turns yellow at 60% and red at 80%", () => {
    expect(contextLevel(100, undefined)).toBeUndefined();
    expect(contextLevel(0, 1000)).toBeUndefined();
    expect(contextLevel(500, 1000)).toBe("ok");
    expect(contextLevel(600, 1000)).toBe("warn");
    expect(contextLevel(800, 1000)).toBe("high");
    expect(contextPercent(250, 1000)).toBe(25);
  });
});

describe("compactionCut", () => {
  const msg = (role: string, n: number, extra: object = {}) => ({ role, content: "x".repeat(n), ...extra });

  it("keeps the system prompt and a tail, and never starts the tail on a tool result", () => {
    const messages = [
      msg("system", 40),
      msg("user", 400),
      msg("assistant", 400, { tool_calls: [{ type: "function", function: { name: "read", arguments: "{}" } }] }),
      msg("tool", 400),
      msg("assistant", 400),
      msg("user", 400),
    ];

    const cut = compactionCut(messages, 150)!;

    expect(cut).toBeGreaterThan(1);
    expect(messages[cut]!.role).not.toBe("tool");
  });

  it("returns undefined when there is nothing to cut", () => {
    expect(compactionCut([msg("system", 10), msg("user", 10)], 1000)).toBeUndefined();
  });

  it("renders a summary request and the replacement message", () => {
    const text = renderForSummary([msg("user", 5), msg("tool", 5000)]);

    expect(text).toContain("User: xxxxx");
    expect(text).toContain("[cut]");
    expect(summaryMessage(" did things ").content).toContain("did things");
  });
});

describe("pruneToolResults", () => {
  const call = (id: string, name: string, args: object) => ({
    role:       "assistant",
    content:    null,
    tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
  });

  const result = (id: string, n: number, ch = "x") => ({ role: "tool", tool_call_id: id, content: ch.repeat(n) });
  const user   = (t: string) => ({ role: "user", content: t });

  type M = { role: string; content: string | null; tool_calls?: PrunableMessage["tool_calls"]; tool_call_id?: string };

  const history = (): M[] => [
    { role: "system", content: "sys" },
    user("first"),
    call("1", "read_file", { path: "src/a.ts" }),
    result("1", 4000),
    call("2", "write_file", { path: "src/a.ts", content: "..." }),
    result("2", 4000, "w"),
    { role: "assistant", content: "done" },
    user("second"),
    call("3", "grep", { pattern: "foo" }),
    result("3", 4000, "g"),
  ];

  it("stubs old tool output, keeps the current turn and write results, and keeps pairing intact", () => {
    const before                       = history();
    const { messages, cleared, saved } = pruneToolResults(before, 100);

    expect(cleared).toBe(1);
    expect(saved).toBeGreaterThan(900);
    expect(messages).toHaveLength(before.length);
    expect(messages[3]!.content).toContain(CLEARED_MARK);
    expect(messages[3]!.content).toContain("read_file src/a.ts");
    expect(messages[3]!.tool_call_id).toBe("1");
    expect(messages[5]!.content).toBe(before[5]!.content);
    expect(messages[9]!.content).toBe(before[9]!.content);
    expect(before[3]!.content).toHaveLength(4000);
  });

  it("is idempotent", () => {
    const once  = pruneToolResults(history(), 100);
    const twice = pruneToolResults(once.messages, 100);

    expect(twice.cleared).toBe(0);
    expect(twice.messages).toEqual(once.messages);
  });

  it("drops an older result that an identical later call repeated, even inside the tail", () => {
    const m = [
      { role: "system", content: "sys" },
      user("go"),
      call("1", "read_file", { path: "a.ts" }),
      result("1", 4000),
      call("2", "read_file", { path: "a.ts" }),
      result("2", 4000),
    ];

    const { messages, cleared } = pruneToolResults(m, 100_000);

    expect(cleared).toBe(1);
    expect(messages[3]!.content).toContain("appears again later");
    expect(messages[5]!.content).toHaveLength(4000);
  });

  it("keeps both when the file changed between reads", () => {
    const m = [
      { role: "system", content: "sys" },
      user("go"),
      call("1", "read_file", { path: "a.ts" }),
      result("1", 4000, "a"),
      call("2", "read_file", { path: "a.ts" }),
      result("2", 4000, "b"),
    ];

    expect(pruneToolResults(m, 100_000).cleared).toBe(0);
  });

  it("round-trips a summary so the next compaction can update it", () => {
    const msg = summaryMessage("## Goal\nship it");

    expect(summaryOf(msg)).toBe("## Goal\nship it");
    expect(summaryOf({ role: "user", content: "hello" })).toBeUndefined();
    expect(summaryInput("old", "new stuff")).toBe("PREVIOUS SUMMARY:\nold\n\nNEW MESSAGES:\nnew stuff");
    expect(summaryInput(undefined, "new stuff")).toBe("new stuff");
  });
});

describe("cleared context is kept and can be recalled", () => {
  const dirs: string[] = [];

  const store = () => {
    const d = mkdtempSync(join(tmpdir(), "mfox-ctx-"));

    dirs.push(d);

    return new ContextStore(join(d, "context"));
  };

  afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

  it("saves, reads, lists and searches entries, and keeps numbering across instances", () => {
    const a   = store();
    const id1 = a.save("tool", "read_file src/a.ts", "alpha\nneedle here\nomega");
    const id2 = a.save("messages", "2 earlier messages", "nothing special");

    expect([id1, id2]).toEqual(["c1", "c2"]);
    expect(a.get("c1")!.content).toContain("needle");
    expect(a.get("../etc/passwd")).toBeUndefined();
    expect(a.get("c9")).toBeUndefined();
    expect(a.search("NEEDLE").map((r) => r.entry.id)).toEqual(["c1"]);
    expect(a.search("NEEDLE")[0]!.hits).toEqual(["needle here"]);
    expect(a.search("earlier").map((r) => r.entry.id)).toEqual(["c2"]); // label match

    const again = new ContextStore((a as any).dir);

    expect(again.save("tool", "x", "y")).toBe("c3");
  });

  it("the recall tool returns an entry in parts, searches, lists, and explains a miss", async () => {
    const s = store();

    s.save("tool", "read_file big.txt", "0123456789".repeat(10));

    const tool = recallTool(s);

    expect(await tool.handler({})).toContain("c1 · read_file big.txt");

    const part = await tool.handler({ id: "c1", limit: 30 });

    expect(part).toContain("0123456789".repeat(3));
    expect(part).toContain("70 more chars; call recall with offset 30");
    expect(await tool.handler({ id: "c1", offset: 90 })).toContain("0123456789");
    expect(await tool.handler({ query: "012" })).toContain("c1 · read_file big.txt");
    expect(await tool.handler({ query: "zzz" })).toContain("No cleared item");
    expect(await tool.handler({ id: "c7" })).toContain("Nothing stored under 'c7'. Stored: c1.");
  });

  it("pruning stores each cleared result and puts its id in the stub, but not what it merely dropped as a repeat", () => {
    const saved: [string, string][] = [];

    const save = (label: string, content: string) => {
      saved.push([label, content]);

      return `c${saved.length}`;
    };

    const call = (id: string, name: string, args: object) => ({
      role:       "assistant",
      content:    null,
      tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
    });

    const res = (id: string, c: string) => ({ role: "tool", tool_call_id: id, content: c });

    const m = [
      { role: "system", content: "sys" },
      { role: "user", content: "go" },
      call("1", "read_file", { path: "a.ts" }),
      res("1", "a".repeat(4000)),
      call("2", "read_file", { path: "a.ts" }),
      res("2", "a".repeat(4000)),
      call("3", "grep", { pattern: "x" }),
      res("3", "g".repeat(4000)),
      { role: "assistant", content: "done" },
      { role: "user", content: "next" },
    ];

    const out = pruneToolResults(m, 50, save);

    expect(saved).toHaveLength(2); // the repeat (call 1) was dropped without a copy
    expect(out.messages[3]!.content).toContain("appears again later");
    expect(out.messages[5]!.content).toContain("[cleared c1 · read_file a.ts");
    expect(out.messages[5]!.content).toContain("recall c1");
    expect(out.messages[7]!.content).toContain("[cleared c2 · grep x");
    expect(saved[0]![1]).toBe("a".repeat(4000));
  });

  it("clearing a recalled result points back at the same id instead of storing it again", () => {
    const save = () => {
      throw new Error("must not store again");
    };

    const m = [
      { role: "system", content: "sys" },
      { role: "user", content: "go" },
      {
        role:       "assistant",
        content:    null,
        tool_calls: [{ id: "1", type: "function", function: { name: "recall", arguments: '{"id":"c4"}' } }],
      },
      { role: "tool", tool_call_id: "1", content: "r".repeat(4000) },
      { role: "user", content: "next" },
    ];

    const out = pruneToolResults(m, 50, save);

    expect(out.messages[3]!.content).toContain("[cleared c4 · recall");
  });

  it("a summary message lists the stored copies and still round-trips", () => {
    const msg = summaryMessage("## Goal\nship it", ["c1", "c4"]);

    expect(msg.content).toContain("[Details kept on disk: recall c1, c4]");
    expect(summaryOf(msg)).toBe("## Goal\nship it");
    expect(summaryRecallIds(msg)).toEqual(["c1", "c4"]);
    expect(summaryRecallIds(summaryMessage("x"))).toEqual([]);
  });
});

describe("openai-compat context handling", () => {
  function tempProject(): string {
    env ??= tempEnv();
    mkdirSync(env.project, { recursive: true });

    return env.project;
  }

  function setup(overrides: Record<string, unknown> = {}) {
    env ??= tempEnv();
    mkdirSync(join(env.project, ".multifox"), { recursive: true });

    const { config, paths } = loadConfig(env.project, overrides);

    manager = new AgentManager(config, paths, env.project);

    return manager;
  }

  it("reports context size and cache hits, and shows them in the snapshot", async () => {
    server = await fakeOpenAI(() => ({ text: "hi" }));

    const m = setup({ modelInfo: { "fake/fake-model": { context: 1000 } } });

    saveProvider(m.paths, "fake", {
      type:         "openai-compat",
      baseURL:      server.url,
      apiKey:       "x",
      defaultModel: "fake-model",
    });

    const a = await m.spawn({ agent: "fake" });

    a.send("hello");
    await a.waitForIdle();

    const s = a.snapshot();

    expect(s.contextTokens).toBe(10);
    expect(s.contextWindow).toBe(1000);

    // the fake API reports no cached-token details, so no cache figure is shown
    expect(s.cacheHitPct).toBeUndefined();
  });

  it("summarizes older turns when the context passes the compaction threshold", async () => {
    server = await fakeOpenAI((body) =>
      body.stream ? { text: "reply ".repeat(30) } : { text: "SUMMARY: user asked for things" },
    );

    const m = setup({ modelInfo: { "fake/fake-model": { context: 400 } } });

    saveProvider(m.paths, "fake", {
      type:         "openai-compat",
      baseURL:      server.url,
      apiKey:       "x",
      defaultModel: "fake-model",
    });

    const a = await m.spawn({ agent: "fake" });

    for (const q of ["first " + "a".repeat(300), "second " + "b".repeat(300), "third " + "c".repeat(300)]) {
      a.send(q);
      await a.waitForIdle();
    }

    const summaryCall = server.requests.find((r) => !r.stream);

    expect(summaryCall, "a summary request was made").toBeDefined();

    const last   = server.requests.at(-1)!;
    const joined = JSON.stringify(last.messages);

    expect(joined).toContain("SUMMARY: user asked for things");
    expect(last.messages[0].role).toBe("system");
    expect(joined).toContain("third");
    expect(a.transcript.some((e) => e.text.includes("Compacted the conversation"))).toBe(true);
  });

  const readScript = (body: any) => {
    const last = body.messages.at(-1);

    if (last.role === "user" && String(last.content).startsWith("read")) {
      return { toolCalls: [{ name: "read_file", args: { path: "big.txt" } }] };
    }

    return { text: "ok" };
  };

  it("clears old tool output when the context passes pruneAt, keeping calls and results paired", async () => {
    writeFileSync(join(tempProject(), "big.txt"), "line of file content\n".repeat(200));
    server = await fakeOpenAI(readScript);

    const m = setup({ modelInfo: { "fake/fake-model": { context: 2000 } }, limits: { compactAt: 0 } });

    saveProvider(m.paths, "fake", {
      type:         "openai-compat",
      baseURL:      server.url,
      apiKey:       "x",
      defaultModel: "fake-model",
    });

    const a = await m.spawn({ agent: "fake", permissions: "yolo" });

    for (const q of ["read big.txt", "thanks", "and now?"]) {
      a.send(q);
      await a.waitForIdle();
    }

    const last   = server.requests.at(-1)!;
    const joined = JSON.stringify(last.messages);

    expect(joined).toContain(CLEARED_MARK);
    expect(joined).not.toContain("line of file content");
    expect(a.transcript.some((e) => e.text.includes("Cleared 1 old tool result"))).toBe(true);

    const idx = last.messages.findIndex((x: any) => x.role === "tool");

    expect(last.messages[idx - 1].tool_calls[0].id).toBe(last.messages[idx].tool_call_id);
  });

  it("keeps cleared output on disk, and the agent can recall it", async () => {
    writeFileSync(join(tempProject(), "big.txt"), "line of file content\n".repeat(200));

    server = await fakeOpenAI((body) => {
      const last = body.messages.at(-1);

      if (last.role === "user" && String(last.content).startsWith("read")) {
        return { toolCalls: [{ name: "read_file", args: { path: "big.txt" } }] };
      }

      if (last.role === "user" && String(last.content).startsWith("recall")) {
        return { toolCalls: [{ name: "recall", args: { id: "c1" } }] };
      }

      return { text: "ok" };
    });

    const m = setup({ modelInfo: { "fake/fake-model": { context: 2000 } }, limits: { compactAt: 0 } });

    saveProvider(m.paths, "fake", {
      type:         "openai-compat",
      baseURL:      server.url,
      apiKey:       "x",
      defaultModel: "fake-model",
    });

    const a = await m.spawn({ agent: "fake" });

    for (const q of ["read big.txt", "thanks", "recall that file"]) {
      a.send(q);
      await a.waitForIdle();
    }

    const stored = join(a.sessionDir!, "context", "c1.json");

    expect(JSON.parse(readFileSync(stored, "utf8")).content).toContain("line of file content");

    const stub = JSON.stringify(
      server.requests.find((r) => JSON.stringify(r.messages).includes("[cleared c1"))?.messages,
    );

    expect(stub).toContain("recall c1 to get it back");

    // the recall call itself ran without asking (permissions are the default `ask`) and returned the file
    const last  = server.requests.at(-1)!;
    const tools = last.messages.filter((x: any) => x.role === "tool");

    expect(tools.at(-1).content).toContain("line of file content");
    expect(readdirSync(join(a.sessionDir!, "context"))).toContain("c1.json");
  });

  it("does not prune when pruneAt is 0", async () => {
    writeFileSync(join(tempProject(), "big.txt"), "line of file content\n".repeat(200));
    server = await fakeOpenAI(readScript);

    const m = setup({ modelInfo: { "fake/fake-model": { context: 2000 } }, limits: { compactAt: 0, pruneAt: 0 } });

    saveProvider(m.paths, "fake", {
      type:         "openai-compat",
      baseURL:      server.url,
      apiKey:       "x",
      defaultModel: "fake-model",
    });

    const a = await m.spawn({ agent: "fake", permissions: "yolo" });

    for (const q of ["read big.txt", "thanks"]) {
      a.send(q);
      await a.waitForIdle();
    }

    expect(JSON.stringify(server.requests.at(-1)!.messages)).toContain("line of file content");
  });

  it("does not compact when compactAt is 0", async () => {
    server = await fakeOpenAI(() => ({ text: "reply ".repeat(30) }));

    const m = setup({ modelInfo: { "fake/fake-model": { context: 400 } }, limits: { compactAt: 0 } });

    saveProvider(m.paths, "fake", {
      type:         "openai-compat",
      baseURL:      server.url,
      apiKey:       "x",
      defaultModel: "fake-model",
    });

    const a = await m.spawn({ agent: "fake" });

    for (const q of ["a".repeat(500), "b".repeat(500)]) {
      a.send(q);
      await a.waitForIdle();
    }

    expect(server.requests.some((r) => !r.stream)).toBe(false);
  });
});

describe("topic shift", () => {
  const recent = ["fix the failing login test in auth.ts", "I updated auth.ts, the login test passes now"];
  const base   = { recent, userTurns: 5, contextTokens: 20_000 };

  it("flags an unrelated prompt in a big conversation", () => {
    expect(looksLikeNewTopic({ ...base, prompt: "write a poem about autumn leaves falling quietly" })).toBe(true);
  });

  it("lets a related, short or early prompt through", () => {
    expect(looksLikeNewTopic({ ...base, prompt: "also add a logout test to auth.ts please" })).toBe(false);
    expect(looksLikeNewTopic({ ...base, prompt: "yes do it" })).toBe(false);

    expect(
      looksLikeNewTopic({ ...base, userTurns: 1, prompt: "write a poem about autumn leaves falling quietly" }),
    ).toBe(false);

    expect(
      looksLikeNewTopic({ ...base, contextTokens: 500, prompt: "write a poem about autumn leaves falling quietly" }),
    ).toBe(false);
  });
});

describe("lazy MCP", () => {
  const tools = [
    {
      name:        "mcp__gh__create_issue",
      server:      "gh",
      toolName:    "create_issue",
      description: "Create a GitHub issue",
      inputSchema: {},
    },
    {
      name:        "mcp__gh__list_prs",
      server:      "gh",
      toolName:    "list_prs",
      description: "List pull requests",
      inputSchema: {},
    },
    { name: "mcp__db__query", server: "db", toolName: "query", description: "Run a SQL query", inputSchema: {} },
  ];

  it("lists tools by name and finds them by name or query", () => {
    expect(mcpCatalog(tools)).toContain("- mcp__db__query: Run a SQL query");
    expect(matchMcpTools(tools, ["mcp__gh__list_prs"]).map((t) => t.toolName)).toEqual(["list_prs"]);
    expect(matchMcpTools(tools, [], "sql").map((t) => t.toolName)).toEqual(["query"]);
    expect(matchMcpTools(tools, ["nothing"])).toEqual([]);
  });
});

describe("cacheShare", () => {
  it("weights each agent's hit rate by its input", () => {
    const snap = (inputTokens: number, cacheHitPct?: number) => ({ inputTokens, cacheHitPct }) as AgentSnapshot;

    expect(cacheShare([snap(1000, 90), snap(1000, 10)])).toBe(50);
    expect(cacheShare([snap(1000, undefined)])).toBeUndefined();
  });
});

describe("context_reset and offers", () => {
  function setup(overrides: Record<string, unknown> = {}) {
    env = tempEnv();
    mkdirSync(join(env.project, ".multifox"), { recursive: true });

    const { config, paths } = loadConfig(env.project, overrides);

    manager = new AgentManager(config, paths, env.project);

    return manager;
  }

  it("clears the model's context after the turn and carries the checkpoint, keeping the transcript", async () => {
    const summary = "Goal: ship the parser. Decided: use recursive descent. Changed src/parser.ts. Left: tests.";
    let turn      = 0;

    server = await fakeOpenAI(() =>
      ++turn === 1 ? { toolCalls: [{ name: "context_reset", args: { summary } }] } : { text: "ok" },
    );

    const m = setup();

    saveProvider(m.paths, "fake", {
      type:         "openai-compat",
      baseURL:      server.url,
      apiKey:       "x",
      defaultModel: "fake-model",
    });

    const a = await m.spawn({ agent: "fake" });

    a.send("do a long task");
    await a.waitForIdle();
    a.send("next thing");
    await a.waitForIdle();

    const last = server.requests.at(-1)!;
    const sent = JSON.stringify(last.messages);

    expect(sent).toContain("Your own checkpoint");
    expect(sent).toContain("recursive descent");
    expect(sent).not.toContain("do a long task");
    expect(last.messages[0].content).toContain("context_reset");
    expect(a.transcript.some((e) => e.text === "do a long task")).toBe(true);
    expect(a.transcript.some((e) => e.text.includes("reset its context"))).toBe(true);
    expect(readFileSync(join(a.sessionDir!, "checkpoint.md"), "utf8")).toContain("recursive descent");
  });

  it("does not give helpers the context_reset tool", async () => {
    const m      = setup();
    const lead   = await m.spawn({ name: "boss", role: "solo", provider: "mock" });
    const helper = await m.spawn({ name: "worker", role: "helper", provider: "mock" });
    const names  = (r: typeof lead) => createCollabTools(m, r).map((t) => t.name);

    expect(names(lead)).toContain("context_reset");
    expect(names(helper)).not.toContain("context_reset");
  });

  it("offers a fresh chat for an unrelated prompt, and not when switched off or related", async () => {
    const m = setup();
    const a = await m.spawn({ name: "fox", provider: "mock" });

    for (const t of [
      "fix the login test in auth.ts",
      "now the logout test in auth.ts",
      "and the session test in auth.ts",
    ]) {
      a.transcript.push({ ts: Date.now(), kind: "user", text: t });
      a.transcript.push({ ts: Date.now(), kind: "assistant", text: `done with ${t}` });
    }

    a.contextTokens = 20_000;

    const send = () => undefined;

    expect(topicOffer(m, a, "write a poem about autumn leaves falling quietly", send)?.title).toContain("fresh chat");
    expect(topicOffer(m, a, "also check the session test in auth.ts again", send)).toBeUndefined();
    m.config.nudges.topicShift = false;
    expect(topicOffer(m, a, "write a poem about autumn leaves falling quietly", send)).toBeUndefined();
  });

  it("offers a summary-only handoff when the mode changes", async () => {
    const m = setup();
    const a = await m.spawn({ name: "fox", provider: "mock" });

    for (const t of ["plan the parser", "refine the plan"]) {
      a.transcript.push({ ts: Date.now(), kind: "user", text: t });
    }

    a.contextTokens = 20_000;
    expect(phaseOffer(m, a, "plan", "build")?.title).toContain("plan → build");
    expect(phaseOffer(m, a, undefined, "build")).toBeUndefined();
    expect(phaseOffer(m, a, "plan", "plan")).toBeUndefined();
  });
});
