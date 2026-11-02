import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tempEnv, fakeOpenAI } from "./helpers";
import { loadConfig } from "../src/config/loader";
import { AgentManager } from "../src/core/agent-manager";
import { saveProvider } from "../src/registry/providers";
import { parseTurn, pickTurn, preview, turnsOf } from "../src/core/rewind";
import { runCommand } from "../src/commands";
import type { CommandContext } from "../src/commands/types";
import type { TranscriptEntry } from "../src/core/types";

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

const entry = (kind: TranscriptEntry["kind"], text: string): TranscriptEntry => ({ ts: 1, kind, text });

describe("turn helpers", () => {
  const log = [
    entry("system", "started"),
    entry("user", "first"),
    entry("assistant", "a1"),
    entry("message", "from bot"),
    entry("user", "second"),
    entry("assistant", "a2"),
  ];

  it("numbers only the user's prompts", () => {
    expect(turnsOf(log).map((t) => [t.turn, t.index, t.text])).toEqual([
      [1, 1, "first"],
      [2, 4, "second"],
    ]);
  });

  it("picks the latest turn by default and explains a bad number", () => {
    expect(pickTurn(log).turn).toBe(2);
    expect(pickTurn(log, 1).index).toBe(1);
    expect(() => pickTurn(log, 3)).toThrow("turns 1-2");
    expect(() => pickTurn([entry("system", "x")])).toThrow("no conversation");
  });

  it("accepts only whole turn numbers", () => {
    expect(parseTurn(undefined)).toBeUndefined();
    expect(parseTurn("12")).toBe(12);

    for (const bad of ["0", "-1", "1.5", "abc", "1e3", ""]) {
      expect(() => parseTurn(bad)).toThrow("not a turn number");
    }
  });

  it("shortens prompts to one line", () => {
    expect(preview("a\n  b", 10)).toBe("a b");
    expect(preview("x".repeat(100), 10)).toHaveLength(10);
  });
});

describe("rewind and branch", () => {
  function setup() {
    env = tempEnv();
    mkdirSync(join(env.project, ".multifox"), { recursive: true });

    const { config, paths } = loadConfig(env.project, {});

    manager = new AgentManager(config, paths, env.project);

    return manager;
  }

  const fake = async () => {
    server = await fakeOpenAI((body) => ({
      text: `reply ${body.messages.filter((m: any) => m.role === "user").length}`,
    }));

    const m = setup();

    saveProvider(m.paths, "fake", {
      type:         "openai-compat",
      baseURL:      server.url,
      apiKey:       "x",
      defaultModel: "fake-model",
    });

    return m;
  };

  const say = async (a: Awaited<ReturnType<AgentManager["spawn"]>>, prompt: string) => {
    a.send(prompt);
    await a.waitForIdle();
  };

  const lastBody = () => JSON.stringify(server!.requests.at(-1)!.messages);

  it("rewinds: the dropped turn is gone from the window and the model's next request", async () => {
    const m = await fake();
    const a = await m.spawn({ agent: "fake" });

    await say(a, "alpha question");
    await say(a, "bravo question");
    await say(a, "charlie question");

    const res = await m.rewindSession(a, 2);

    expect(res).toMatchObject({ turn: 2, prompt: "bravo question", truncated: false });

    const texts = a.transcript
      .filter((e) => e.kind === "user" || e.kind === "assistant")
      .map((e) => e.text)
      .join("\n");

    expect(texts).toContain("alpha question");
    expect(texts).not.toContain("bravo question");
    expect(texts).not.toContain("charlie question");
    expect(a.transcript.some((e) => e.kind === "system" && e.text.includes("Rewound to before turn 2"))).toBe(true);

    await say(a, "delta question");

    const sent = lastBody();

    expect(sent).toContain("alpha question");
    expect(sent).toContain("after a rewind");
    expect(sent).toContain("delta question");
    expect(sent).not.toContain("bravo question");
    expect(sent).not.toContain("charlie question");

    // the log on disk keeps everything
    expect(readFileSync(join(a.sessionDir!, "transcript.jsonl"), "utf8")).toContain("charlie question");
  });

  it("rewinds the latest turn by default, and to the very start with turn 1", async () => {
    const m = await fake();
    const a = await m.spawn({ agent: "fake" });

    await say(a, "one");
    await say(a, "two");
    expect((await m.rewindSession(a)).turn).toBe(2);
    expect((await m.rewindSession(a, 1)).turn).toBe(1);
    await say(a, "fresh start");

    const sent = lastBody();

    expect(sent).not.toContain("after a rewind");
    expect(sent).not.toContain('"one"');
  });

  it("refuses to rewind while the agent is working, or when there is nothing to go back to", async () => {
    const m = await fake();
    const a = await m.spawn({ agent: "fake" });

    await expect(m.rewindSession(a)).rejects.toThrow("no conversation");
    await say(a, "one");
    await expect(m.rewindSession(a, 5)).rejects.toThrow("no turn 5");
    a.send("two"); // queued, so the agent is busy
    await expect(m.rewindSession(a)).rejects.toThrow("is working");
    await a.waitForIdle();
  });

  it("branches: the copy starts from the conversation, the original is untouched", async () => {
    const m = await fake();
    const a = await m.spawn({ agent: "fake", name: "fox" });

    await say(a, "alpha question");
    await say(a, "bravo question");

    const before = a.transcript.length;

    const copy = await m.branchAgent(a, { turn: 2 });

    expect(copy.id).not.toBe(a.id);
    expect(copy.name).toBe("fox-branch");
    expect(copy.providerName).toBe(a.providerName);
    expect(copy.model).toBe(a.model);
    expect(a.transcript).toHaveLength(before);

    await say(copy, "charlie question");

    const sent = lastBody();

    expect(sent).toContain("alpha question");
    expect(sent).toContain("branch of another conversation");
    expect(sent).not.toContain("bravo question");
    expect(sent).toContain("charlie question");
  });

  it("branches the whole conversation when no turn is given, with a unique name each time", async () => {
    const m = await fake();
    const a = await m.spawn({ agent: "fake", name: "fox" });

    await say(a, "alpha question");

    const one = await m.branchAgent(a);
    const two = await m.branchAgent(a, { name: "other" });

    expect([one.name, two.name]).toEqual(["fox-branch", "other"]);
    await say(one, "next");
    expect(lastBody()).toContain("alpha question");
  });

  it("keeps the mode of the original in the branch", async () => {
    const m = await fake();
    const a = await m.spawn({ agent: "fake", mode: "plan" });

    await say(a, "think about it");

    const copy = await m.branchAgent(a);

    expect(copy.mode?.name).toBe("plan");
  });

  describe("commands", () => {
    const notices: string[] = [];

    const ctxFor = (m: AgentManager, active: string): CommandContext =>
      ({
        manager: m,
        reload:  () => undefined,
        ui:      { activeAgentId: () => active, notify: (t: string) => notices.push(t), openWindow: () => undefined },
      }) as unknown as CommandContext;

    it("/rewind <turn> and /branch work on the active agent and validate their input", async () => {
      notices.length = 0;

      const m = await fake();
      const a = await m.spawn({ agent: "fake", name: "fox" });

      await say(a, "alpha question");
      await say(a, "bravo question");

      const ctx = ctxFor(m, a.id);

      await runCommand("/rewind 2", ctx);
      expect(notices.at(-1)).toContain("Rewound fox to before turn 2");
      expect(notices.at(-1)).toContain("bravo question");

      await expect(runCommand("/rewind abc", ctx)).rejects.toThrow("not a turn number");
      await expect(runCommand("/rewind", ctx)).rejects.toThrow();
      await expect(runCommand("/branch --name ../evil", ctx)).rejects.toThrow("Invalid agent name");

      await runCommand("/branch --name copy", ctx);
      expect(m.list().map((x) => x.name)).toContain("copy");
    });
  });
});

describe("helper context budgets", () => {
  function setup(limits: Record<string, unknown> = {}) {
    env = tempEnv();
    mkdirSync(join(env.project, ".multifox"), { recursive: true });

    const { config, paths } = loadConfig(env.project, {
      modelInfo: { "fake/fake-model": { context: 1000 } },
      limits,
    } as Record<string, unknown>);

    manager = new AgentManager(config, paths, env.project);

    return manager;
  }

  const withServer = async (m: AgentManager) => {
    server = await fakeOpenAI(() => ({ text: "ok" }));

    saveProvider(m.paths, "fake", {
      type:         "openai-compat",
      baseURL:      server.url,
      apiKey:       "x",
      defaultModel: "fake-model",
    });
  };

  it("gives helpers half the window by default and leaves leads alone", async () => {
    const m = setup();

    await withServer(m);

    const lead   = await m.spawn({ agent: "fake", name: "boss", role: "solo" });
    const helper = await m.spawn({ agent: "fake", name: "worker", role: "helper" });

    expect(lead.snapshot().contextWindow).toBe(1000);
    expect(lead.snapshot().contextBudgeted).toBeUndefined();
    expect(helper.snapshot().contextWindow).toBe(500);
    expect(helper.snapshot().contextBudgeted).toBe(true);
  });

  it("can be tuned or switched off", async () => {
    const m = setup({ helperContextShare: 0.25 });

    await withServer(m);
    expect((await m.spawn({ agent: "fake", name: "a", role: "helper" })).snapshot().contextWindow).toBe(250);

    for (const off of [0, 1]) {
      const m2 = setup({ helperContextShare: off });

      await withServer(m2);

      const h = await m2.spawn({ agent: "fake", name: "b", role: "helper" });

      expect(h.snapshot().contextWindow).toBe(1000);
      expect(h.snapshot().contextBudgeted).toBeUndefined();
    }
  });

  it("does not claim a budget for providers MultiFox cannot enforce it on", async () => {
    const m      = setup();
    const helper = await m.spawn({ agent: "mock", name: "mocky", role: "helper" });

    expect(helper.snapshot().contextBudgeted).toBeUndefined();
  });

  it("makes a helper compact earlier than a lead on the same window", async () => {
    // 1000-token window: a lead compacts at 750, a helper (budget 500) at 375.
    let summaries = 0;

    server = await fakeOpenAI((body) => {
      if (!body.stream) {
        summaries++;

        return { text: "SUMMARY" };
      }

      return { text: "reply ".repeat(120) };
    });

    const m = setup({ pruneAt: 0 });

    saveProvider(m.paths, "fake", {
      type:         "openai-compat",
      baseURL:      server.url,
      apiKey:       "x",
      defaultModel: "fake-model",
    });

    const helper = await m.spawn({ agent: "fake", name: "worker", role: "helper" });

    for (const p of ["one", "two", "three", "four"]) {
      helper.send(p);
      await helper.waitForIdle();
    }

    expect(summaries).toBeGreaterThan(0);
  });
});
