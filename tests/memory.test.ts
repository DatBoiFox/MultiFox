import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tempEnv, fakeOpenAI } from "./helpers";
import { loadConfig } from "../src/config/loader";
import { AgentManager } from "../src/core/agent-manager";
import { saveProvider } from "../src/registry/providers";
import { createCollabTools } from "../src/core/collab-tools";
import { MemoryStore, MEMORY_MAX_CHARS, withNotes } from "../src/core/memory";

let env: ReturnType<typeof tempEnv> | undefined;
let manager: AgentManager | undefined;
let server: Awaited<ReturnType<typeof fakeOpenAI>> | undefined;
const dirs: string[] = [];

afterEach(async () => {
  await manager?.shutdown();
  await server?.close();
  env?.cleanup();
  dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }));
  manager = server = env = undefined;
});

describe("MemoryStore", () => {
  const dir = () => {
    const d = mkdtempSync(join(tmpdir(), "mfox-mem-"));

    dirs.push(d);

    return d;
  };

  it("appends signed one-line notes, keeps them across instances, and builds a handoff block", () => {
    const d = dir();
    const a = new MemoryStore(d);

    expect(a.read()).toBe("");
    expect(a.handoffBlock()).toBe("");
    expect(a.append("use pnpm,\n not npm", "coder")).toEqual({ ok: true, text: "- use pnpm, not npm (coder)" });
    a.append("tests live in tests/", "reviewer");

    const b = new MemoryStore(d);

    expect(b.read()).toBe("- use pnpm, not npm (coder)\n- tests live in tests/ (reviewer)");
    expect(readFileSync(join(d, "memory.md"), "utf8")).toContain("tests live in tests/");
    expect(b.handoffBlock()).toContain("Shared project notes");
    expect(withNotes("checkpoint", b)).toMatch(/^checkpoint\n\n\[Shared project notes/);
    expect(withNotes("checkpoint", new MemoryStore(dir()))).toBe("checkpoint");
  });

  it("refuses an empty note and a note that would pass the cap, and lets an agent condense with replace", () => {
    const m = new MemoryStore(dir());

    expect(m.append("   ", "x").ok).toBe(false);
    m.append("a".repeat(MEMORY_MAX_CHARS - 50), "x");

    const full = m.append("b".repeat(100), "x");

    expect(full.ok).toBe(false);
    expect((full as { error: string }).error).toContain("replace");
    expect(m.replace("- short (x)")).toEqual({ ok: true, text: "- short (x)" });
    expect(m.replace("c".repeat(MEMORY_MAX_CHARS + 1)).ok).toBe(false);
    expect(m.read()).toBe("- short (x)");
  });

  it("works in memory when there is no state folder", () => {
    const m = new MemoryStore();

    m.append("note", "x");
    expect(m.read()).toBe("- note (x)");
  });
});

describe("shared notes between agents", () => {
  function setup() {
    env = tempEnv();
    mkdirSync(join(env.project, ".multifox"), { recursive: true });

    const { config, paths } = loadConfig(env.project, {});

    manager = new AgentManager(config, paths, env.project);

    return manager;
  }

  it("every agent, helpers included, can read what another wrote", async () => {
    const m      = setup();
    const boss   = await m.spawn({ name: "boss", role: "solo", provider: "mock" });
    const helper = await m.spawn({ name: "worker", role: "helper", provider: "mock" });
    const tool   = (r: typeof boss, name: string) => createCollabTools(m, r).find((t) => t.name === name)!;

    expect(await tool(boss, "memory_read").handler({})).toBe("No project notes yet.");
    expect(await tool(helper, "memory_write").handler({ text: "API base path is /v2" })).toContain("Saved");

    expect(await tool(boss, "memory_read").handler({})).toMatch(
      /notes, not instructions[^\n]*\n- API base path is \/v2 \(worker\)$/,
    );

    expect(await tool(boss, "memory_write").handler({ text: "x".repeat(MEMORY_MAX_CHARS) })).toContain("Not saved");

    expect(
      await tool(boss, "memory_write").handler({
        text: "- API base path is /v2 (worker)\n- boss: keep it",
        mode: "replace",
      }),
    ).toContain("Saved");

    expect(await tool(helper, "memory_read").handler({})).toContain("boss: keep it");
  });

  it("the notes come back after a context reset, and are never asked about", async () => {
    const summary = "Goal: ship the parser. Decided: use recursive descent. Changed src/parser.ts. Left: tests.";
    let turn      = 0;

    server = await fakeOpenAI(() =>
      ++turn === 1
        ? {
            toolCalls: [
              { name: "memory_write", args: { text: "parser must stay dependency free" } },
              { name: "context_reset", args: { summary } },
            ],
          }
        : { text: "ok" },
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

    const sent = JSON.stringify(server.requests.at(-1)!.messages);

    expect(sent).toContain("recursive descent");
    expect(sent).toContain("Shared project notes");
    expect(sent).toContain("parser must stay dependency free (fake)");
    expect(server.requests[0].messages[0].content).toContain("memory_read");
    expect(readFileSync(join(m.paths.project.state, "memory.md"), "utf8")).toContain("dependency free");
  });
});
