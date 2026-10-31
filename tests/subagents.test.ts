import { describe, it, expect, afterEach, beforeAll } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempEnv, fakeOpenAI, type ScriptedReply } from "./helpers";
import { loadConfig } from "../src/config/loader";
import { AgentManager } from "../src/core/agent-manager";
import { saveProvider } from "../src/registry/providers";
import { trustProject } from "../src/config/trust";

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

const isChild    = (body: any) => JSON.stringify(body.messages).includes("You are subagent");
const lastIsTool = (body: any) => body.messages.at(-1).role === "tool";

/** A parent that calls spawn_agent once and then answers; `child` scripts the subagent. */
async function setup(agentFile: string, child: (body: any) => ScriptedReply, config: Record<string, unknown> = {}) {
  let called = false;

  server = await fakeOpenAI((body) => {
    if (isChild(body)) {
      return child(body);
    }

    if (!called && !lastIsTool(body)) {
      called = true;

      return { toolCalls: [{ name: "spawn_agent", args: { agent: "researcher", task: "find the answer" } }] };
    }

    return { text: "parent done" };
  });

  env = tempEnv();
  mkdirSync(join(env.project, ".multifox", "agents"), { recursive: true });
  writeFileSync(join(env.project, ".multifox", "agents", "researcher.md"), agentFile);

  const { config: cfg, paths } = loadConfig(env.project, config);

  manager = new AgentManager(cfg, paths, env.project);
  saveProvider(paths, "fake", { type: "openai-compat", baseURL: server.url, apiKey: "x", defaultModel: "fake-model" });
  trustProject(paths);

  return manager;
}

describe("spawn_agent", () => {
  it("runs the agent in a clean context and returns only its summary", async () => {
    const m = await setup("---\nprovider: fake\ncontext: isolated\n---\nYou research.\n", () => ({
      text: "the answer is 42",
    }));

    const parent = await m.spawn({ agent: "fake" });

    parent.send("SECRET-PARENT-CONTEXT please research");
    await parent.waitForIdle();

    const childRequest = server!.requests.find(isChild)!;

    expect(JSON.stringify(childRequest.messages)).not.toContain("SECRET-PARENT-CONTEXT");
    expect(JSON.stringify(childRequest.messages)).toContain("find the answer");

    const toolResult = server!.requests.find((b) => !isChild(b) && lastIsTool(b))!.messages.at(-1).content;

    expect(toolResult).toContain("researcher finished");
    expect(toolResult).toContain("the answer is 42");

    const child = m.list().find((a) => a.name === "researcher")!;

    expect(child.parentId).toBe(parent.id);
  });

  it("carries the parent's conversation in when the agent is context: shared", async () => {
    const m      = await setup("---\nprovider: fake\ncontext: shared\n---\nYou research.\n", () => ({ text: "ok" }));
    const parent = await m.spawn({ agent: "fake" });

    parent.send("SECRET-PARENT-CONTEXT please research");
    await parent.waitForIdle();
    expect(JSON.stringify(server!.requests.find(isChild)!.messages)).toContain("SECRET-PARENT-CONTEXT");
  });

  it("never gives the child more freedom than the parent", async () => {
    const m = await setup("---\nprovider: fake\npermissions: yolo\nmode: build\n---\nYou research.\n", () => ({
      text: "ok",
    }));

    const parent = await m.spawn({ agent: "fake", mode: "plan" });

    parent.send("go");
    await parent.waitForIdle();

    const child = m.list().find((a) => a.name === "researcher")!;

    expect(child.mode?.name).toBe("plan");
    expect(child.permissions).toBe("ask");
  });

  it("stops the child after maxTurns", async () => {
    let childTurns = 0;

    const m = await setup("---\nprovider: fake\nmaxTurns: 2\n---\nYou research.\n", () => {
      childTurns++;

      return { toolCalls: [{ name: "list_dir", args: {} }] };
    });

    const parent = await m.spawn({ agent: "fake" });

    parent.send("go");
    await parent.waitForIdle();
    expect(childTurns).toBe(2);
  });

  it("respects the depth limit", async () => {
    const m = await setup("---\nprovider: fake\n---\nYou research.\n", () => ({ text: "ok" }), {
      limits: { maxDelegationDepth: 0 },
    });

    const parent = await m.spawn({ agent: "fake" });

    parent.send("go");
    await parent.waitForIdle();

    const toolResult = server!.requests.find((b) => !isChild(b) && lastIsTool(b))!.messages.at(-1).content;

    expect(toolResult).toMatch(/depth limit/i);
    expect(m.list().some((a) => a.name === "researcher")).toBe(false);
  });
});
