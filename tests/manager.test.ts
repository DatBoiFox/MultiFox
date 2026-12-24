import { describe, it, expect, afterEach, beforeAll } from "vitest";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tempEnv, fakeOpenAI, lastMessage } from "./helpers";
import { loadConfig } from "../src/config/loader";
import { AgentManager } from "../src/core/agent-manager";
import { saveProvider } from "../src/registry/providers";
import { resolvePaths } from "../src/config/paths";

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

describe("AgentManager with the mock provider", () => {
  it("spawns agents, tracks state, progress, usage and transcript", async () => {
    const m = setup({ defaultProvider: "mock" });
    const a = await m.spawn({});

    expect(a.name).toBe("mock");
    expect(a.providerName).toBe("mock");
    a.send("build the den");
    expect(await a.waitForIdle()).toContain("build the den");

    const s = a.snapshot();

    expect(s.state).toBe("idle");
    expect(s.progress).toBe(100);
    expect(s.outputTokens).toBeGreaterThan(0);
    expect(a.transcript.some((e) => e.kind === "tool_call")).toBe(true);
    expect(a.transcript.some((e) => e.kind === "assistant" && e.text.includes("Mock agent"))).toBe(true);
  });

  it("gives unique names and enforces the concurrency limit", async () => {
    const m = setup({ defaultProvider: "mock", limits: { maxConcurrentAgents: 2 } });
    const a = await m.spawn({});
    const b = await m.spawn({});

    expect([a.name, b.name]).toEqual(["mock", "mock-2"]);
    await expect(m.spawn({})).rejects.toThrow(/limit/);
    await m.kill(b.name);
    expect(m.list()).toHaveLength(1);
  });

  it("wakes an idle agent when a bus message arrives and prepends it to the turn", async () => {
    const m = setup({ defaultProvider: "mock" });
    const a = await m.spawn({});

    m.sendFromUser(a.name, "please check the tests");
    await new Promise((r) => setTimeout(r, 20));
    await a.waitForIdle();
    expect(a.lastResult).toContain("message from user");
  });

  it("persists a status snapshot for `multifox status`", async () => {
    const m = setup({ defaultProvider: "mock" });

    await m.spawn({});
    m.writeSnapshot();

    const snap = JSON.parse(readFileSync(join(m.paths.project.state, "agents.json"), "utf8"));

    expect(snap.agents[0].name).toBe("mock");
  });
});

describe("BYOM (OpenAI-compatible) agent loop", () => {
  it("streams text, runs built-in tools with approvals, and respects file locks", async () => {
    let turn = 0;

    server = await fakeOpenAI(() => {
      turn++;

      if (turn === 1) {
        return { toolCalls: [{ name: "write_file", args: { path: "hello.txt", content: "fox" } }] };
      }

      if (turn === 2) {
        return { toolCalls: [{ name: "report_progress", args: { percent: 50, note: "wrote file" } }] };
      }

      return { text: "All done 🦊" };
    });

    const m = setup();

    saveProvider(m.paths, "fake", {
      type:         "openai-compat",
      baseURL:      server.url,
      apiKey:       "x",
      defaultModel: "fake-model",
    });

    const a = await m.spawn({ agent: "fake" });

    m.on("permission", (p: { agentId: string; toolName: string }) => {
      expect(p.toolName).toBe("write_file");
      m.resolvePermission(p.agentId, "yes");
    });

    a.send("write hello.txt");
    expect(await a.waitForIdle()).toBe("All done 🦊");
    expect(readFileSync(join(env!.project, "hello.txt"), "utf8")).toBe("fox");
    expect(a.progress).toBe(50);

    expect(server.requests[0].tools.map((t: any) => t.function.name)).toEqual(
      expect.arrayContaining(["read_file", "bash", "send_message", "lock_file"]),
    );

    expect(server.requests[0].messages[0].content).toContain("MultiFox");
  });

  it("denies writes to files locked by another agent", async () => {
    let turn = 0;

    server = await fakeOpenAI(() =>
      ++turn === 1 ? { toolCalls: [{ name: "write_file", args: { path: "a.txt", content: "x" } }] } : { text: "ok" },
    );

    const m = setup({ permissions: "yolo" });

    saveProvider(m.paths, "fake", {
      type:         "openai-compat",
      baseURL:      server.url,
      apiKey:       "x",
      defaultModel: "fake-model",
    });

    m.locks.acquire("a.txt", "someone-else", env!.project);

    const a = await m.spawn({ agent: "fake" });

    a.send("write a.txt");
    await a.waitForIdle();
    expect(lastMessage(server.requests[1])).toContain("locked");
    expect(existsSync(join(env!.project, "a.txt"))).toBe(false);
  });

  it("interrupting the turn ends a running shell command and keeps the history valid", async () => {
    let turn = 0;

    server = await fakeOpenAI(() =>
      ++turn === 1
        ? {
            toolCalls: [
              { name: "bash", args: { command: "node slow.cjs" } },
              { name: "write_file", args: { path: "after.txt", content: "x" } },
            ],
          }
        : { text: "ok" },
    );

    const m    = setup({ permissions: "yolo" });
    const file = (name: string) => join(env!.project, name);

    writeFileSync(
      file("slow.cjs"),
      'const fs = require("fs"); fs.writeFileSync("started", ""); setTimeout(() => fs.writeFileSync("finished", ""), 5000);',
    );

    saveProvider(m.paths, "fake", {
      type:         "openai-compat",
      baseURL:      server.url,
      apiKey:       "x",
      defaultModel: "fake-model",
    });

    const a = await m.spawn({ agent: "fake" });

    a.send("run it");

    for (let i = 0; i < 1000 && !existsSync(file("started")); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const at = Date.now();

    await a.interrupt();
    a.send("go on"); // waits for the interrupted turn to end
    expect(await a.waitForIdle()).toBe("ok");
    expect(Date.now() - at).toBeLessThan(4000);

    const results = server.requests[1].messages.filter((x: any) => x.role === "tool").map((x: any) => x.content);

    expect(results).toHaveLength(2);
    expect(results[0]).toContain("the user interrupted the turn");
    expect(results[1]).toContain("Not run");
    expect(existsSync(file("after.txt"))).toBe(false);

    await new Promise((r) => setTimeout(r, Math.max(0, at + 5500 - Date.now())));
    expect(existsSync(file("finished"))).toBe(false);
  }, 25_000);

  it("lead delegates to a helper on another provider and gets its result", async () => {
    let turn = 0;

    server = await fakeOpenAI((body) => {
      turn++;

      if (turn === 1) {
        return {
          toolCalls: [
            { name: "delegate_task", args: { title: "Mock work", prompt: "do the thing", provider: "mock" } },
          ],
        };
      }

      return { text: `Lead saw: ${lastMessage(body).slice(0, 200)}` };
    });

    const m     = setup();
    const paths = resolvePaths(env!.project);

    saveProvider(paths, "fake", {
      type:         "openai-compat",
      baseURL:      server.url,
      apiKey:       "x",
      defaultModel: "fake-model",
    });

    const lead = await m.spawn({ agent: "lead", provider: "fake" });

    lead.send("plan and delegate");

    const result = await lead.waitForIdle();

    expect(result).toContain("finished T1");

    const helper = m.list().find((a) => a.parentId === lead.id)!;

    expect(helper.providerName).toBe("mock");
    expect(helper.spec.role).toBe("helper");
    expect(m.board.get("T1")).toMatchObject({ status: "done", owner: helper.id });
  });
});
