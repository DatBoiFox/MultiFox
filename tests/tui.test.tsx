import { describe, it, expect, afterEach, beforeAll } from "vitest";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { render } from "ink-testing-library";
import { tempEnv } from "./helpers";
import { loadConfig } from "../src/config/loader";
import { AgentManager } from "../src/core/agent-manager";
import { App } from "../src/tui/App";
import { Banner, FOX_BLOCKS, bannerHeight } from "../src/tui/Banner";
import { StatusBoard } from "../src/tui/StatusBoard";
import type { AgentSnapshot } from "../src/core/types";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
let env: ReturnType<typeof tempEnv> | undefined;
let manager: AgentManager | undefined;

beforeAll(() => {
  process.env.MULTIFOX_MOCK_SPEED = "5";
});

afterEach(async () => {
  await manager?.shutdown();
  env?.cleanup();
  env     = undefined;
  manager = undefined;
});

describe("Banner", () => {
  it("shows the fox, version, cwd and model", () => {
    const { lastFrame } = render(
      <Banner
        version="1.2.3"
        cwd="/work/den"
        model="claude:claude-sonnet-5-5"
        agents={2}
        working={1}
        pendingApprovals={0}
      />,
    );

    const out = lastFrame()!;

    expect(out).toContain(FOX_BLOCKS[2]);
    expect(out).toContain("MultiFox");
    expect(out).toContain("v1.2.3");
    expect(out).toContain("/work/den");
    expect(out).toContain("claude:claude-sonnet-5-5");
  });

  it("shows the plain fox in ascii mode", () => {
    const props = { version: "1", cwd: "/w", model: "m", agents: 0, working: 0, pendingApprovals: 0 };

    expect(render(<Banner {...props} ascii />).lastFrame()).toContain("/\\     /\\");
    expect(bannerHeight(true)).toBe(1);
    expect(bannerHeight(false)).toBe(FOX_BLOCKS.length);
  });

  it("scrolls rows off the top and disappears once fully scrolled", () => {
    const props  = { version: "1", cwd: "/w", model: "m", agents: 0, working: 0, pendingApprovals: 0 };
    const partly = render(<Banner {...props} scrolled={2} />).lastFrame()!;

    expect(partly.split("\n")).toHaveLength(FOX_BLOCKS.length - 2);
    expect(partly).not.toContain(FOX_BLOCKS[0]);
    expect(partly).toContain(FOX_BLOCKS[2]);
    expect(render(<Banner {...props} scrolled={FOX_BLOCKS.length} />).lastFrame()).toBe("");
  });
});

describe("StatusBoard", () => {
  it("lists agents with icon, state, progress and nests helpers", () => {
    const base: AgentSnapshot = {
      id:           "a1",
      name:         "lead",
      role:         "lead",
      provider:     "claude",
      model:        "claude-sonnet-5-5",
      state:        "thinking",
      cwd:          "/x",
      startedAt:    0,
      activeMs:     65_000,
      inputTokens:  1200,
      outputTokens: 300,
      costUsd:      0,
      unread:       0,
      progress:     40,
      task:         "plan release",
    };

    const helper: AgentSnapshot = {
      ...base,
      id:       "h1",
      name:     "coder",
      role:     "helper",
      provider: "copilot",
      parentId: "a1",
      state:    "idle",
      progress: undefined,
    };

    const { lastFrame } = render(
      <StatusBoard
        agents={[helper, base]}
        openIds={["a1"]}
        selected={0}
        iconMode="ascii"
        frame={0}
        width={96}
        nameOf={(id) => id}
      />,
    );

    const out = lastFrame()!;

    expect(out).toContain("(^.^)> lead");
    expect(out).toContain("└ (o.o) coder");
    expect(out.indexOf("lead")).toBeLessThan(out.indexOf("coder"));
    expect(out).toContain("40%");
    expect(out).toContain("01:05");
  });
});

describe("App", () => {
  it("starts a mock agent with /new, shows its window, status board and reply", async () => {
    env = tempEnv();
    mkdirSync(join(env.project, ".multifox"), { recursive: true });

    const { config, paths } = loadConfig(env.project, { icons: "ascii" });

    manager = new AgentManager(config, paths, env.project);

    const { lastFrame, stdin } = render(
      <App manager={manager} version="0.1.0" iconMode="ascii" reload={() => undefined} onExit={() => undefined} />,
    );

    await wait(50);
    expect(lastFrame()).toContain("Welcome to the den");

    stdin.write("/new mock hello there");
    await wait(30);
    stdin.write("\r");
    await wait(400);

    const agent = manager.find("mock")!;

    await agent.waitForIdle();
    await wait(250);
    expect(lastFrame()).toContain("1 (^.^)? mock");
    expect(lastFrame()).toContain("Mock agent");

    stdin.write("\u0013"); // Ctrl+S → status board
    await wait(150);
    expect(lastFrame()).toContain("PROVIDER:MODEL");
    expect(lastFrame()).toContain("mock:mock-fox-1");
  });

  it("scrolls the banner away as a session fills the screen", async () => {
    const lines = process.env.LINES;

    process.env.LINES = "40"; // tall enough for the full banner (the test stdout has no rows)

    try {
      env = tempEnv();
      mkdirSync(join(env.project, ".multifox"), { recursive: true });

      const { config, paths } = loadConfig(env.project);

      manager = new AgentManager(config, paths, env.project);

      const { lastFrame, stdin } = render(
        <App manager={manager} version="0.1.0" iconMode="ascii" reload={() => undefined} onExit={() => undefined} />,
      );

      const send = async (text: string) => {
        stdin.write(text);
        await wait(30);
        stdin.write("\r");
        await wait(200);
        await manager!.find("mock")!.waitForIdle();
        await wait(150);
      };

      await wait(50);
      await send("/new mock hello");
      expect(lastFrame()).toContain(FOX_BLOCKS[0]);

      for (let i = 0; i < 4; i++) {
        await send(`again ${i}`);
      }

      expect(lastFrame()).not.toContain(FOX_BLOCKS[0]);
      expect(lastFrame()).not.toContain("multi-agent harness");
    } finally {
      if (lines === undefined) {
        delete process.env.LINES;
      } else {
        process.env.LINES = lines;
      }
    }
  });

  it("adds a BYOM provider through the /providers add wizard", async () => {
    env = tempEnv();
    mkdirSync(join(env.project, ".multifox"), { recursive: true });

    const { config, paths } = loadConfig(env.project);

    manager = new AgentManager(config, paths, env.project);

    const { lastFrame, stdin } = render(
      <App manager={manager} version="0.1.0" iconMode="ascii" reload={() => undefined} onExit={() => undefined} />,
    );

    const answer = async (text: string) => {
      stdin.write(text);
      await wait(30);
      stdin.write("\r");
      await wait(60);
    };

    await wait(50);
    await answer("/providers add");
    expect(lastFrame()).toContain("Add provider (BYOM)");
    await answer("lmstudio"); // name
    await answer(""); // adapter: default openai-compat
    await answer("http://localhost:1234/v1"); // base URL
    await answer(""); // api key: default ${env:LMSTUDIO_API_KEY}
    await answer("qwen3"); // default model
    await answer(""); // scope: global

    const { listProviders } = await import("../src/registry/providers");

    expect(listProviders(paths).find((p) => p.name === "lmstudio")?.def).toMatchObject({
      type:         "openai-compat",
      baseURL:      "http://localhost:1234/v1",
      apiKey:       "${env:LMSTUDIO_API_KEY}",
      defaultModel: "qwen3",
    });

    expect(lastFrame()).toContain("Saved provider lmstudio");
  });
});
