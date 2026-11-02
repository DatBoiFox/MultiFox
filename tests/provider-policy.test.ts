import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdirSync } from "node:fs";
import { tempEnv } from "./helpers";
import { claudeDisallowed } from "../src/providers/claude";
import { copilotRepoOptions } from "../src/providers/copilot";
import type { ProviderContext } from "../src/providers/provider";

const claudeQueries: Array<{ options: any }> = [];

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  createSdkMcpServer: (cfg: unknown) => cfg,
  tool: (name: string, description: string, shape: unknown, handler: unknown) => ({
    name,
    description,
    shape,
    handler,
  }),
  query: (args: { options: any }) => {
    claudeQueries.push(args);

    return { async *[Symbol.asyncIterator]() {}, close() {}, interrupt: async () => {} };
  },
}));

const copilotSessions: any[] = [];

vi.mock("@github/copilot-sdk", () => ({
  defineTool: (name: string, cfg: object) => ({ name, ...cfg }),
  approveAll: () => ({ kind: "approve-once" }),
  CopilotClient: class {
    async start() {}
    async createSession(cfg: object) {
      copilotSessions.push(cfg);

      return { on: () => () => {}, send: async () => {}, disconnect: async () => {} };
    }
  },
}));

let env: ReturnType<typeof tempEnv> | undefined;

afterEach(() => {
  env?.cleanup();
  env                    = undefined;
  claudeQueries.length   = 0;
  copilotSessions.length = 0;
});

function providerCtx(over: Partial<ProviderContext>): ProviderContext {
  env = tempEnv();
  mkdirSync(env.home, { recursive: true });

  return {
    agentId:           "a1",
    agentName:         "coder",
    providerName:      "p",
    def:               { type: "mock" } as ProviderContext["def"],
    cwd:               env.project,
    protectedRoots:    { projectRoot: env.project, globalRoot: env.home, cwd: env.project, home: env.home },
    projectTrusted:    false,
    systemPrompt:      "",
    mcpServers:        {},
    tools:             [],
    permissions:       "ask",
    toolPolicy:        {},
    maxTurns:          5,
    bash:              { timeoutMs: 5000 },
    requestPermission: async () => false,
    checkWrite:        () => ({ ok: true }),
    emit:              () => {},
    ...over,
  };
}

describe("Claude: settings allow rules cannot skip MultiFox's checks", () => {
  it("registers a PreToolUse hook that sends every call to canUseTool", async () => {
    const { claudeAdapter } = await import("../src/providers/claude");
    const session           = await claudeAdapter.createSession(providerCtx({}));

    void session.send("hi").catch(() => undefined);

    const hooks   = claudeQueries.at(-1)!.options.hooks;
    const matcher = hooks.PreToolUse[0];

    expect(matcher.matcher).toBeUndefined(); // every tool

    const out = await matcher.hooks[0]({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: {} });

    expect(out.hookSpecificOutput).toEqual({ hookEventName: "PreToolUse", permissionDecision: "ask" });
    await session.close();
  });

  it("sends tools.deny with the SDK's casing", () => {
    expect(claudeDisallowed(["webfetch", "READ", "bash", "Edit", "mcp__github__create_issue"])).toEqual([
      "WebFetch",
      "mcp__github__create_issue",
    ]);

    expect(claudeDisallowed(["web", "grep"])).toEqual(["WebFetch", "WebSearch", "Grep"]);
    expect(claudeDisallowed(["read", "edit"])).toBeUndefined();
    expect(claudeDisallowed(undefined)).toBeUndefined();
    expect(claudeDisallowed(["notebookedit"], ["NotebookEdit"])).toEqual(["NotebookEdit"]);
  });
});

describe("Copilot: repository files the CLI loads on its own", () => {
  it("keeps repo hooks and config discovery off, instructions only when trusted", () => {
    expect(copilotRepoOptions(false)).toEqual({
      enableFileHooks:                    false,
      enableConfigDiscovery:              false,
      skipCustomInstructions:             true,
      enableOnDemandInstructionDiscovery: false,
    });

    expect(copilotRepoOptions(true)).toEqual({
      enableFileHooks:                    false,
      enableConfigDiscovery:              false,
      skipCustomInstructions:             false,
      enableOnDemandInstructionDiscovery: true,
    });
  });

  it("passes them to createSession", async () => {
    const { copilotAdapter } = await import("../src/providers/copilot");

    const session = await copilotAdapter.createSession(
      providerCtx({ def: { type: "copilot" } as ProviderContext["def"] }),
    );

    void session.send("hi").catch(() => undefined);
    await vi.waitFor(() => expect(copilotSessions).toHaveLength(1));
    expect(copilotSessions[0]).toMatchObject({ enableFileHooks: false, skipCustomInstructions: true });
    await session.close();
  });
});
