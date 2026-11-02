import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tempEnv, fakeOpenAI } from "./helpers";
import { loadConfig } from "../src/config/loader";
import { AgentManager } from "../src/core/agent-manager";
import { saveProvider } from "../src/registry/providers";
import { capResult, HELPER_RESULT_CHARS } from "../src/core/orchestrator";

let env: ReturnType<typeof tempEnv> | undefined;
let manager: AgentManager | undefined;
let server: Awaited<ReturnType<typeof fakeOpenAI>> | undefined;

afterEach(async () => {
  await manager?.shutdown();
  await server?.close();
  env?.cleanup();
  manager = server = env = undefined;
});

const isHelper = (body: any) => String(body.messages[0]?.content).includes("HELPER agent");

function setup(persist = true) {
  env = tempEnv();
  mkdirSync(join(env.project, ".multifox"), { recursive: true });

  const { config, paths } = loadConfig(env.project, {});

  manager = new AgentManager(config, paths, env.project, { persist });

  return manager;
}

/** A lead that delegates once, and a helper that answers with `answer`. Both run on the fake endpoint. */
async function leadAndHelper(args: Record<string, unknown>, answer: string, persist = true) {
  let delegated = false;

  server = await fakeOpenAI((body) => {
    if (isHelper(body)) {
      return { text: answer };
    }

    if (!delegated) {
      delegated = true;

      return {
        toolCalls: [
          { name: "delegate_task", args: { title: "Check parser", prompt: "find the bug", provider: "fake", ...args } },
        ],
      };
    }

    return { text: "lead done" };
  });

  const m = setup(persist);

  saveProvider(m.paths, "fake", {
    type:         "openai-compat",
    baseURL:      server.url,
    apiKey:       "x",
    defaultModel: "fake-model",
  });

  const lead = await m.spawn({ agent: "lead", provider: "fake" });

  return { m, lead, server };
}

describe("delegation briefs", () => {
  it("gives the helper its task, the files to start with and the shared notes, but not the lead's conversation", async () => {
    const { m, lead, server } = await leadAndHelper({ files: ["src/parser.ts", "tests/parser.test.ts"] }, "found it");

    m.memory.append("parser must stay dependency free", "boss");
    lead.send("secret plan: the user's private ask");
    await lead.waitForIdle();

    const helperReq = server.requests.find(isHelper)!;
    const brief     = String(helperReq.messages.at(-1).content);

    expect(brief).toContain("Task T1: Check parser");
    expect(brief).toContain("find the bug");
    expect(brief).toContain("Start with these files: src/parser.ts, tests/parser.test.ts");
    expect(brief).toContain("Shared project notes");
    expect(brief).toContain("parser must stay dependency free (boss)");
    expect(brief).toContain("under 300 words");
    expect(JSON.stringify(helperReq.messages)).not.toContain("secret plan");
  });

  it("leaves out the files and notes sections when there are none", async () => {
    const { lead, server } = await leadAndHelper({}, "ok");

    lead.send("go");
    await lead.waitForIdle();

    const brief = String(server.requests.find(isHelper)!.messages.at(-1).content);

    expect(brief).not.toContain("Start with these files");
    expect(brief).not.toContain("Shared project notes");
    expect(brief).not.toMatch(/\n\n\n/);
  });

  it("cuts a very long helper answer for the lead and keeps the whole of it in a file", async () => {
    const answer              = `START ${"x".repeat(HELPER_RESULT_CHARS + 3000)} END`;
    const { m, lead, server } = await leadAndHelper({}, answer);

    lead.send("go");
    await lead.waitForIdle();

    const toolMsg = server.requests
      .at(-1)!
      .messages.filter((x: any) => x.role === "tool")
      .at(-1).content as string;

    expect(toolMsg).toContain("START");
    expect(toolMsg).not.toContain("END");
    expect(toolMsg).toContain(`answer cut at ${HELPER_RESULT_CHARS} of ${answer.length} characters`);

    const rel = /the whole answer is in (\S+)\]/.exec(toolMsg)![1]!;

    expect(rel).toBe(".multifox/state/results/T1.md");
    expect(readFileSync(join(m.paths.projectRoot, rel), "utf8")).toContain(" END");
  });
});

describe("capResult", () => {
  it("passes short answers through and says so when there is nothing", () => {
    const m = setup();

    expect(capResult(m, "k", "  fine  ")).toBe("fine");
    expect(capResult(m, "k", undefined)).toBe("(no result)");
  });

  it("only clips, without a file reference, when nothing is persisted", () => {
    const m   = setup(false);
    const out = capResult(m, "k", "y".repeat(HELPER_RESULT_CHARS + 10));

    expect(out).toContain("answer cut at");
    expect(out).not.toContain("whole answer is in");
    expect(existsSync(join(m.paths.project.state, "results"))).toBe(false);
  });

  it("sanitizes the key so a name cannot escape the results folder", () => {
    const m   = setup();
    const out = capResult(m, "../../evil name", "z".repeat(HELPER_RESULT_CHARS + 10));

    expect(out).toContain(".multifox/state/results/.._.._evil_name.md");
    expect(existsSync(join(m.paths.project.state, "results", ".._.._evil_name.md"))).toBe(true);
  });
});
