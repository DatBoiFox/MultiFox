import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { render, cleanup } from "ink-testing-library";
import { tempEnv } from "./helpers";
import { loadConfig } from "../src/config/loader";
import { AgentManager } from "../src/core/agent-manager";
import { App } from "../src/tui/App";
import { runCommand } from "../src/commands";
import { saveProvider } from "../src/registry/providers";
import type { CommandContext } from "../src/commands/types";

const wait  = (ms: number) => new Promise((r) => setTimeout(r, ms));
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
let env: ReturnType<typeof tempEnv> | undefined;
let manager: AgentManager | undefined;

afterEach(async () => {
  cleanup();
  await manager?.shutdown();
  manager = undefined;
  env?.cleanup();
  env = undefined;
});

function setup(over: Record<string, unknown> = {}) {
  env = tempEnv();
  mkdirSync(join(env.project, ".multifox"), { recursive: true });

  const { config, paths } = loadConfig(env.project, { icons: "ascii", ...over } as never);

  saveProvider(paths, "lab", { type: "openai-compat", baseURL: "http://127.0.0.1:9/v1", apiKey: "${env:LAB_KEY}" });
  manager = new AgentManager(config, paths, env.project);

  return manager;
}

function headless(m: AgentManager) {
  const notes: string[] = [];

  const ctx = {
    manager: m,
    reload() {},
    ui: { notify: (t: string) => notes.push(t), setView() {}, startWizard() {}, pick() {} },
  } as unknown as CommandContext;

  return { ctx, notes };
}

describe("/den commands", () => {
  it("refuses a live quota probe for a provider that has none, and unknown providers", async () => {
    const { ctx } = headless(setup());

    await expect(runCommand("/den live lab on", ctx)).rejects.toThrow(/no live quota probe/);
    await expect(runCommand("/den live nope on", ctx)).rejects.toThrow(/Unknown provider 'nope'/);
    await expect(runCommand("/den show nope", ctx)).rejects.toThrow(/Unknown provider 'nope'/);
    expect(ctx.manager.config.den.liveQuota).not.toContain("lab");
  });

  it("says built-ins cannot be removed, and names the scope it looked in", async () => {
    const { ctx, notes } = headless(setup());

    await expect(runCommand("/den rm claude", ctx)).rejects.toThrow(/built in/);
    await runCommand("/den rm lab", ctx);
    await runCommand("/den rm lab", ctx);
    expect(notes).toEqual(["Removed lab", "lab not found in global scope"]);
  });

  it("connect on mock says there is nothing to connect", async () => {
    const { ctx, notes } = headless(setup({ defaultProvider: "mock" }));

    await runCommand("/den connect mock", ctx);
    expect(notes[0]).toMatch(/runs offline/);
  });
});

describe("Den keys", () => {
  it("keeps the selected provider after its details page is closed", async () => {
    const m = setup({ defaultProvider: "mock" });

    const r = render(
      <App manager={m} version="0.1.0" iconMode="ascii" reload={() => undefined} onExit={() => undefined} />,
    );

    const selectedDetail = () => strip(r.lastFrame()!).match(/[*?x!~.-] (\w+) · [\w-]+ · /)?.[1];

    await wait(50);
    r.stdin.write("\u0004"); // Ctrl+D: the Den
    await wait(200);
    r.stdin.write("\u001b[B");
    await wait(60);

    const before = selectedDetail();

    expect(before).not.toBe("claude");
    r.stdin.write("\r"); // details
    await wait(100);
    expect(strip(r.lastFrame()!)).toContain(`Den · ${before}`);
    r.stdin.write("\u001b");
    await wait(100);
    expect(selectedDetail()).toBe(before);
  });
});
