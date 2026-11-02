import { describe, it, expect, afterEach, beforeAll } from "vitest";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { tempEnv, fakeOpenAI, lastMessage } from "./helpers";
import { loadConfig } from "../src/config/loader";
import { AgentManager } from "../src/core/agent-manager";
import { ModelCatalog, describeModel, formatContext, splitRef } from "../src/core/model-catalog";
import { buildHandoff } from "../src/core/handoff";
import { saveProvider } from "../src/registry/providers";
import type { TranscriptEntry } from "../src/core/types";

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

function setup(overrides: Record<string, unknown> = {}) {
  env = tempEnv();
  mkdirSync(join(env.project, ".multifox"), { recursive: true });

  const { config, paths } = loadConfig(env.project, overrides);

  manager = new AgentManager(config, paths, env.project);

  return manager;
}

describe("splitRef", () => {
  it("splits on the first slash or colon when it names a provider", () => {
    const providers = ["claude", "openrouter", "ollama"];

    expect(splitRef("claude/opus", providers)).toEqual({ provider: "claude", model: "opus" });
    expect(splitRef("ollama:qwen3-coder", providers)).toEqual({ provider: "ollama", model: "qwen3-coder" });
    expect(splitRef("openrouter/openai/gpt-5", providers)).toEqual({ provider: "openrouter", model: "openai/gpt-5" });
    expect(splitRef("meta/llama", providers)).toBeUndefined();
    expect(splitRef("claude/", providers)).toBeUndefined();
  });
});

describe("describeModel", () => {
  it("shows context, price and capabilities, and nothing for unknown models", () => {
    expect(formatContext(200_000)).toBe("200k");
    expect(formatContext(1_000_000)).toBe("1M");

    const m = { ref: "a/b", provider: "a", model: "b" };

    expect(describeModel(m)).toBe("");

    expect(describeModel({ ...m, context: 200_000, priceIn: 3, priceOut: 15, tools: true, reasoning: true })).toBe(
      "200k · $3/$15 · tools · reasoning",
    );
  });
});

describe("ModelCatalog", () => {
  it("resolves aliases, provider/model, provider:model and bare names", () => {
    const m = setup({ aliases: { fast: "claude/claude-haiku-5-5", quick: "fast" } });
    const c = m.models;

    expect(c.resolve("fast")).toEqual({ provider: "claude", model: "claude-haiku-5-5" });
    expect(c.resolve("quick")).toEqual({ provider: "claude", model: "claude-haiku-5-5" }); // alias of an alias
    expect(c.resolve("openai/gpt-5")).toEqual({ provider: "openai", model: "gpt-5" });
    expect(c.resolve("ollama:qwen3-coder")).toEqual({ provider: "ollama", model: "qwen3-coder" });
    expect(c.resolve("claude-opus-5-5", "mock")).toEqual({ provider: "claude", model: "claude-opus-5-5" }); // only claude offers it
    expect(c.resolve("some-new-model", "mock")).toEqual({ provider: "mock", model: "some-new-model" });
    expect(c.resolve("openai")).toEqual({ provider: "openai", model: "" });
    expect(c.resolve("")).toBeUndefined();
  });

  it("lists every provider's models and applies metadata overrides from config", () => {
    const m   = setup({ modelInfo: { "mock/mock-fox-1": { context: 32_000, priceIn: 1, priceOut: 2, tools: true } } });
    const fox = m.models.entries().find((e) => e.ref === "mock/mock-fox-1")!;

    expect(fox).toMatchObject({ provider: "mock", context: 32_000, priceIn: 1, priceOut: 2, tools: true });
    expect(m.models.entries().some((e) => e.ref === "claude/claude-opus-5-5")).toBe(true);
  });

  it("keeps favorites and recents across restarts and cycles through them", () => {
    const m = setup();
    const c = m.models;

    expect(c.next("mock/mock-fox-1")).toBeUndefined();
    expect(c.toggleFavorite("claude/claude-opus-5-5")).toBe(true);
    c.touch("openai/gpt-5");
    c.touch("mock/mock-fox-1");
    expect(c.recents()).toEqual(["mock/mock-fox-1", "openai/gpt-5"]);

    const again = new ModelCatalog(m);

    expect(again.favorites()).toEqual(["claude/claude-opus-5-5"]);
    expect(again.recents()).toEqual(["mock/mock-fox-1", "openai/gpt-5"]);

    // ring: mock → gpt-5 → opus → mock
    expect(c.next("mock/mock-fox-1")).toBe("openai/gpt-5");
    expect(c.next("openai/gpt-5")).toBe("claude/claude-opus-5-5");
    expect(c.next("claude/claude-opus-5-5")).toBe("mock/mock-fox-1");
    expect(c.next("something/else")).toBe("mock/mock-fox-1");
    expect(c.toggleFavorite("claude/claude-opus-5-5")).toBe(false);
  });

  it("fills in a price the first models.dev listing of a model left out", async () => {
    const m = setup();

    const fake = (async () =>
      new Response(
        JSON.stringify({
          first: { models: { "gpt-5": { limit: { context: 400_000 }, tool_call: true } } },
          second: {
            models: { "gpt-5": { limit: { context: 128_000 }, cost: { input: 1.25, output: 10 }, reasoning: true } },
          },
        }),
      )) as unknown as typeof fetch;

    await m.models.refreshMetadata(fake);

    // the first listing keeps what it said (context), the second only supplies what was missing
    expect(m.models.info("openai", "gpt-5")).toMatchObject({
      context:   400_000,
      priceIn:   1.25,
      priceOut:  10,
      tools:     true,
      reasoning: true,
    });
  });

  it("learns context windows and prices from models.dev data", async () => {
    const m = setup();

    const fake = (async () =>
      new Response(
        JSON.stringify({
          anthropic: {
            models: {
              "claude-sonnet-5-5": {
                limit:     { context: 1_000_000 },
                cost:      { input: 3, output: 15 },
                tool_call: true,
                reasoning: true,
              },
            },
          },
          openrouter: {
            models: { "openai/gpt-5": { limit: { context: 400_000 }, cost: { input: 1.25, output: 10 } } },
          },
        }),
      )) as unknown as typeof fetch;

    expect(await m.models.refreshMetadata(fake)).toBeGreaterThan(2);

    expect(m.models.info("claude", "claude-sonnet-5-5")).toMatchObject({
      context:   1_000_000,
      priceIn:   3,
      tools:     true,
      reasoning: true,
    });

    expect(m.models.info("openai", "gpt-5")).toMatchObject({ context: 400_000, priceOut: 10 }); // matched by its short id
    // and it is remembered
    expect(new ModelCatalog(m).info("claude", "claude-sonnet-5-5").context).toBe(1_000_000);

    await expect(
      m.models.refreshMetadata((async () => new Response("no", { status: 503 })) as unknown as typeof fetch),
    ).rejects.toThrow("503");
  });
});

describe("buildHandoff", () => {
  const at = (kind: TranscriptEntry["kind"], text: string, meta?: Record<string, unknown>): TranscriptEntry => ({
    ts: 0,
    kind,
    text,
    meta,
  });

  it("renders the conversation as text and skips noise", () => {
    const h = buildHandoff(
      [
        at("system", "started"),
        at("user", "fix the bug"),
        at("thinking", "hmm"),
        at("tool_call", "read", { input: { path: "a.ts" } }),
        at("assistant", "done"),
      ],
      "claude/opus",
    );

    expect(h.truncated).toBe(false);
    expect(h.text).toContain("carried over from claude/opus");
    expect(h.text).toContain("User: fix the bug");
    expect(h.text).toContain('[used tool read {"path":"a.ts"}]');
    expect(h.text).toContain("Assistant: done");
    expect(h.text).not.toContain("hmm");
    expect(buildHandoff([at("system", "x")], "a/b").text).toBe("");
  });

  it("keeps the newest turns when it has to cut", () => {
    const entries = [at("user", "a".repeat(100)), at("assistant", "b".repeat(100)), at("user", "newest")];
    const h       = buildHandoff(entries, "a/b", 150);

    expect(h.truncated).toBe(true);
    expect(h.text).toContain("older turns left out");
    expect(h.text).toContain("User: newest");
    expect(h.text).not.toContain("a".repeat(100));
  });
});

describe("switchModel", () => {
  it("changes model inside a provider and remembers it", async () => {
    const m   = setup();
    const a   = await m.spawn({ agent: "mock", name: "alpha" });
    const res = await m.switchModel(a, "mock/other-model");

    expect(res.ref).toBe("mock/other-model");
    expect(a.model).toBe("other-model");
    expect(m.models.recents()[0]).toBe("mock/other-model");
    await m.switchModel(a, "mock-fox-1", { remember: false });
    expect(a.model).toBe("mock-fox-1");
    expect(m.models.recents()[0]).toBe("mock/other-model");
    await expect(m.switchModel(a, "")).rejects.toThrow("Unknown model");
  });

  it("moves to another provider and carries the conversation into the next prompt", async () => {
    server = await fakeOpenAI(() => ({ text: "ok from fake" }));

    const m = setup();

    saveProvider(m.paths, "fake", {
      type:         "openai-compat",
      baseURL:      server.url,
      apiKey:       "x",
      defaultModel: "fake-model",
    });

    const a = await m.spawn({ agent: "mock", name: "alpha" });

    a.send("remember the word fox-123");
    await a.waitForIdle();

    const res = await m.switchModel(a, "fake/fake-model");

    expect(res.ref).toBe("fake/fake-model");
    expect(a.providerName).toBe("fake");
    expect(a.model).toBe("fake-model");
    a.send("what word?");
    await a.waitForIdle();

    const sent = lastMessage(server.requests[0]);

    expect(sent).toContain("carried over from mock/mock-fox-1");
    expect(sent).toContain("remember the word fox-123");
    expect(sent).toContain("what word?");

    // only the first prompt carries it
    a.send("again");
    await a.waitForIdle();
    expect(lastMessage(server.requests[1])).not.toContain("carried over");
  });

  it("refuses to change provider while the agent is working", async () => {
    const m = setup();

    saveProvider(m.paths, "fake", {
      type:         "openai-compat",
      baseURL:      "http://127.0.0.1:1/v1",
      apiKey:       "x",
      defaultModel: "fake-model",
    });

    const a = await m.spawn({ agent: "mock", name: "alpha" });

    a.send("busy");
    await expect(m.switchModel(a, "fake/fake-model")).rejects.toThrow("is working");
    await a.waitForIdle();
  });

  it("starts agents from an alias or provider/model passed as --model", async () => {
    const m = setup({ aliases: { demo: "mock/mock-fox-2" } });
    const a = await m.spawn({ agent: "mock", model: "demo" });

    expect(`${a.providerName}/${a.model}`).toBe("mock/mock-fox-2");

    const b = await m.spawn({ agent: "claude", model: "mock/mock-fox-3" });

    expect(`${b.providerName}/${b.model}`).toBe("mock/mock-fox-3");
  });
});
