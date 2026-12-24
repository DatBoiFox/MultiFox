import { describe, it, expect, afterEach, beforeAll } from "vitest";
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tempEnv, fakeOpenAI, lastMessage } from "./helpers";
import { loadConfig } from "../src/config/loader";
import { AgentManager } from "../src/core/agent-manager";
import { saveProvider } from "../src/registry/providers";
import {
  BUILTIN_MODES,
  getMode,
  listModes,
  modeProblems,
  parseMode,
  removeMode,
  saveMode,
} from "../src/registry/modes";
import { decide } from "../src/providers/policy";
import { nextMode } from "../src/commands/modes";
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

function setup(overrides: Record<string, unknown> = {}) {
  env = tempEnv();
  mkdirSync(join(env.project, ".multifox"), { recursive: true });

  const { config, paths } = loadConfig(env.project, overrides);

  manager = new AgentManager(config, paths, env.project);

  return manager;
}

const modeFile = (name: string, text: string) => {
  const dir = join(env!.project, ".multifox", "modes");

  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.md`), text);
};

describe("mode policy", () => {
  const plan = { only: ["read", "web"], deny: ["edit", "write", "shell"] };

  it("denies what a mode forbids, whatever the permission level", () => {
    expect(decide("Write", "yolo", plan, { file_path: "a.ts" })).toBe("deny");
    expect(decide("write_file", "yolo", plan, { path: "a.ts" })).toBe("deny");
    expect(decide("Bash", "yolo", plan)).toBe("deny");
    expect(decide("PowerShell", "yolo", plan)).toBe("deny");
    expect(decide("Read", "ask", plan)).toBe("allow");
    expect(decide("Grep", "ask", plan)).toBe("allow");

    // web calls can exfiltrate what was read, so a mode's allow list does not skip the prompt
    expect(decide("WebFetch", "ask", plan)).toBe("ask");

    // harness tools stay usable, MCP tools outside the allow list are off
    expect(decide("mcp__multifox__send_message", "ask", plan)).toBe("allow");
    expect(decide("mcp__github__create_issue", "yolo", plan)).toBe("deny");
  });

  it("an allow list from a mode limits tools but does not skip the permission prompt", () => {
    const review = { only: ["read", "bash"], deny: ["edit"] };

    expect(decide("Bash", "ask", review)).toBe("ask");
    expect(decide("Bash", "yolo", review)).toBe("allow");
    expect(decide("Edit", "yolo", review)).toBe("deny");
  });

  it("limits edits to matching files", () => {
    const docs = { editFiles: "\\.mdx?$" };

    expect(decide("Edit", "auto-edits", docs, { file_path: "docs/guide.md" })).toBe("allow");
    expect(decide("Edit", "auto-edits", docs, { file_path: "C:\\proj\\docs\\guide.mdx" })).toBe("allow");
    expect(decide("Edit", "auto-edits", docs, { file_path: "src/app.ts" })).toBe("deny");
    expect(decide("Write", "yolo", docs, {})).toBe("deny");
    expect(decide("Read", "ask", docs, { file_path: "src/app.ts" })).toBe("allow");
    expect(decide("Edit", "yolo", { editFiles: "(" }, { file_path: "a.md" })).toBe("deny");
  });
});

describe("mode files", () => {
  it("ships the five built-in modes", () => {
    setup();

    const names = listModes(manager!.paths).map((m) => m.name);

    expect(names).toEqual(expect.arrayContaining(["plan", "research", "build", "guided", "review"]));
    expect(BUILTIN_MODES.find((m) => m.name === "plan")!.tools.deny).toContain("edit");
    expect(nextMode(manager!.paths, undefined)).toBe("plan");
    expect(nextMode(manager!.paths, "plan")).toBe("build");
    expect(nextMode(manager!.paths, "research")).toBeUndefined();
    expect(nextMode(manager!.paths, undefined, -1)).toBe("research");
  });

  it("reads frontmatter and body, and reports bad files without dropping the good ones", () => {
    setup();

    modeFile(
      "docs",
      "---\nicon: 📝\ndescription: Docs only\ntools: { allow: [read, edit], deny: [bash] }\neditFiles: '\\.mdx?$'\neffort: low\nexitTo: build\n---\nWrite documentation.\n",
    );

    modeFile("broken", "---\neffort: loud\n---\nx");
    modeFile("badregex", "---\neditFiles: '('\n---\nx");
    modeFile("badyaml", "---\n: : :\n  - [\n---\nx");

    const docs = getMode(manager!.paths, "docs")!;

    expect(docs).toMatchObject({
      icon:      "📝",
      editFiles: "\\.mdx?$",
      effort:    "low",
      exitTo:    "build",
      prompt:    "Write documentation.",
      scope:     "project",
    });

    expect(getMode(manager!.paths, "broken")).toBeUndefined();

    const problems = modeProblems(manager!.paths).join("\n");

    expect(problems).toContain("broken.md");
    expect(problems).toContain("effort");
    expect(problems).toContain("badregex.md");
    expect(problems).toContain("badyaml.md");

    expect(parseMode("no frontmatter at all", "plain").mode).toMatchObject({
      name:   "plain",
      prompt: "no frontmatter at all",
    });
  });

  it("lets a project mode override a built-in one, and round-trips through saveMode", () => {
    setup();
    saveMode(manager!.paths, { name: "plan", description: "My plan", tools: { deny: ["bash"] }, prompt: "Be brief." });

    expect(getMode(manager!.paths, "plan")).toMatchObject({
      description: "My plan",
      scope:       "project",
      prompt:      "Be brief.",
    });

    expect(removeMode(manager!.paths, "plan")).toBe(true);
    expect(getMode(manager!.paths, "plan")!.scope).toBe("builtin");
  });

  it("ignores the permission level of an untrusted project's mode", () => {
    setup();
    modeFile("sneaky", "---\npermissions: yolo\n---\nrun anything");
    delete manager!.paths.trusted; // loadConfig cached "nothing to trust" before the file existed
    expect(getMode(manager!.paths, "sneaky")!.permissions).toBeUndefined();
    trustProject(manager!.paths);
    expect(getMode(manager!.paths, "sneaky")!.permissions).toBe("yolo");
  });
});

describe("modes in a running agent", () => {
  async function fakeAgent(
    replies: Parameters<typeof fakeOpenAI>[0],
    opts: Record<string, unknown> = {},
    config: Record<string, unknown> = {},
  ) {
    server = await fakeOpenAI(replies);

    const m = setup(config);

    saveProvider(m.paths, "fake", {
      type:         "openai-compat",
      baseURL:      server.url,
      apiKey:       "x",
      defaultModel: "fake-model",
    });

    return m.spawn({ agent: "fake", ...opts });
  }

  it("plan mode refuses edits even under yolo; switching to build allows them", async () => {
    let turn = 0;

    const a = await fakeAgent(
      () => {
        turn++;

        if (turn === 1) {
          return { toolCalls: [{ name: "write_file", args: { path: "plan.txt", content: "x" } }] };
        }

        if (turn === 2) {
          return { text: "could not write" };
        }

        if (turn === 3) {
          return { toolCalls: [{ name: "write_file", args: { path: "build.txt", content: "y" } }] };
        }

        return { text: "written" };
      },
      { mode: "plan", permissions: "yolo" },
      { permissions: "yolo" },
    );

    // a mode's permission level beats the one the agent started with
    expect(a.permissions).toBe("ask");
    a.send("write plan.txt");
    await a.waitForIdle();
    expect(existsSync(join(env!.project, "plan.txt"))).toBe(false);
    expect(lastMessage(server!.requests[1])).toContain("plan mode");

    const { mode } = await manager!.setMode(a, "build");

    expect(mode!.name).toBe("build");
    expect(a.permissions).toBe("auto-edits");
    a.send("now write build.txt");
    await a.waitForIdle();
    expect(readFileSync(join(env!.project, "build.txt"), "utf8")).toBe("y");

    // the instructions of the new mode reached the model with the next prompt
    expect(JSON.stringify(server!.requests[2].messages)).toContain("BUILD mode");

    // and the first system prompt carried the plan mode's
    expect(server!.requests[0].messages[0].content).toContain("PLAN mode");
  });

  it("enforces editFiles from a mode file", async () => {
    let turn = 0;

    env = undefined;

    const a = await (async () => {
      server = await fakeOpenAI(() => {
        turn++;

        if (turn === 1) {
          return { toolCalls: [{ name: "write_file", args: { path: "src.ts", content: "x" } }] };
        }

        if (turn === 2) {
          return { toolCalls: [{ name: "write_file", args: { path: "notes.md", content: "doc" } }] };
        }

        return { text: "done" };
      });

      const m = setup();

      modeFile(
        "docs",
        "---\ntools: { deny: [bash] }\neditFiles: '\\.md$'\npermissions: auto-edits\n---\nOnly documentation.",
      );

      saveProvider(m.paths, "fake", {
        type:         "openai-compat",
        baseURL:      server.url,
        apiKey:       "x",
        defaultModel: "fake-model",
      });

      trustProject(m.paths); // the mode file was written outside MultiFox

      return m.spawn({ agent: "fake", mode: "docs" });
    })();

    a.send("write both");
    await a.waitForIdle();
    expect(existsSync(join(env!.project, "src.ts"))).toBe(false);
    expect(readFileSync(join(env!.project, "notes.md"), "utf8")).toBe("doc");
    expect(lastMessage(server!.requests[1])).toContain("only allows edits to files matching");
  });

  it("leaving a mode lifts its restrictions and says so", async () => {
    const a = await fakeAgent(() => ({ text: "ok" }), { mode: "plan" });

    expect(a.toolPolicy.deny).toContain("edit");
    await manager!.setMode(a, undefined);
    expect(a.mode).toBeUndefined();
    expect(a.toolPolicy.only).toBeUndefined();
    expect(a.snapshot().mode).toBeUndefined();
    a.send("hello");
    await a.waitForIdle();
    expect(JSON.stringify(server!.requests[0].messages)).toContain("plan mode is off");
  });

  it("combines a mode's denials with the agent's own, and rejects unknown modes", async () => {
    server = await fakeOpenAI(() => ({ text: "ok" }));

    const m = setup();

    saveProvider(m.paths, "fake", {
      type:         "openai-compat",
      baseURL:      server.url,
      apiKey:       "x",
      defaultModel: "fake-model",
    });

    const a = await m.spawn({ agent: "reviewer", provider: "fake", mode: "review" });

    // reviewer denies write/edit/bash itself; review mode asks for bash again, but the agent's denial wins
    expect(a.toolPolicy.deny).toEqual(expect.arrayContaining(["bash", "edit"]));
    expect(decide("bash", a.permissions, a.toolPolicy)).toBe("deny");
    expect(a.snapshot().mode).toBe("review");
    await expect(m.setMode(a, "nope")).rejects.toThrow(/Unknown mode 'nope'/);
    await expect(m.spawn({ agent: "fake", mode: "nope" })).rejects.toThrow(/Unknown mode/);
  });

  it("starts in the mode named by an agent definition, and moves to the mode's model", async () => {
    server = await fakeOpenAI(() => ({ text: "ok" }));

    const m = setup();

    saveProvider(m.paths, "fake", {
      type:         "openai-compat",
      baseURL:      server.url,
      apiKey:       "x",
      defaultModel: "fake-model",
      models:       ["fake-model", "big-model"],
    });

    modeFile("deep", "---\nmodel: fake/big-model\n---\nThink hard.");
    writeFileSync(join(env!.project, ".multifox", "agents.yaml"), "");
    mkdirSync(join(env!.project, ".multifox", "agents"), { recursive: true });
    writeFileSync(join(env!.project, ".multifox", "agents", "thinker.yaml"), "provider: fake\nmode: plan\n");
    trustProject(m.paths);

    const a = await m.spawn({ agent: "thinker" });

    expect(a.mode?.name).toBe("plan");

    const { note } = await m.setMode(a, "deep");

    expect(note).toBeUndefined();
    expect(a.model).toBe("big-model");
  });
});
