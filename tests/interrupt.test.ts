import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fakeOpenAI, tempEnv } from "./helpers";
import { loadConfig } from "../src/config/loader";
import { AgentManager } from "../src/core/agent-manager";
import { createCollabTools } from "../src/core/collab-tools";
import type { PortableTool } from "../src/core/types";
import { McpPool } from "../src/mcp/client";
import { NOT_RUN, runPortable } from "../src/providers/portable";
import type { ProviderContext, ProviderSession } from "../src/providers/provider";
import { saveProvider } from "../src/registry/providers";
import { buildCustomTools } from "../src/registry/tools";
import type { SandboxProcess } from "../src/sandbox/backend";
import { localToolHost, SandboxToolHost, type ToolHost } from "../src/sandbox/tool-host";

// What the adapters hand to the SDKs: the tests call the tool handlers as the SDK would.
const claudeQueries: Array<{ options: any }> = [];

/** What the fake Claude Code sends, once `ready` resolves. */
let claudeSays: { ready: Promise<void>; messages: any[] } | undefined;
const copilotSessions: any[] = [];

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

    return {
      async *[Symbol.asyncIterator]() {
        await claudeSays?.ready;
        yield* claudeSays?.messages ?? [];
      },
      close() {},
      interrupt: async () => {},
    };
  },
}));

vi.mock("@github/copilot-sdk", () => ({
  defineTool: (name: string, cfg: object) => ({ name, ...cfg }),
  approveAll: () => ({ kind: "approve-once" }),
  CopilotClient: class {
    async start() {}
    async createSession(cfg: object) {
      copilotSessions.push(cfg);

      return { on: () => () => {}, send: async () => {}, abort: async () => {}, disconnect: async () => {} };
    }
  },
}));

let env: ReturnType<typeof tempEnv> | undefined;
let manager: AgentManager | undefined;
let server: Awaited<ReturnType<typeof fakeOpenAI>> | undefined;
const speed = process.env.MULTIFOX_MOCK_SPEED;

afterEach(async () => {
  await manager?.shutdown();
  await server?.close();
  env?.cleanup();
  env                    = undefined;
  manager                = undefined;
  server                 = undefined;
  claudeSays             = undefined;
  claudeQueries.length   = 0;
  copilotSessions.length = 0;

  if (speed === undefined) {
    delete process.env.MULTIFOX_MOCK_SPEED;
  } else {
    process.env.MULTIFOX_MOCK_SPEED = speed;
  }
});

function setup() {
  env = tempEnv();
  mkdirSync(join(env.project, ".multifox"), { recursive: true });

  return { ...loadConfig(env.project, { defaultProvider: "mock" }), dir: env.project };
}

async function until(ok: () => boolean) {
  for (let i = 0; i < 1000 && !ok(); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }

  expect(ok()).toBe(true);
}

/** A YAML shell tool whose command would write `finished` after 4 s. */
async function slowShellTool(paths: ReturnType<typeof setup>["paths"], dir: string): Promise<PortableTool> {
  writeFileSync(
    join(dir, "slow.mjs"),
    'import { writeFileSync as w } from "node:fs"; w("started", ""); setTimeout(() => w("finished", ""), 4000);',
  );

  mkdirSync(paths.global.tools, { recursive: true });
  writeFileSync(join(paths.global.tools, "slow.yaml"), "description: slow\ncommand: node slow.mjs\n");

  const { tools, problems } = await buildCustomTools(paths, { cwd: dir, agentName: "a", bash: { timeoutMs: 20_000 } });

  expect(problems).toEqual([]);

  return tools[0]!;
}

function providerCtx(dir: string, tools: PortableTool[], type: string): ProviderContext {
  return {
    agentId:        "a1",
    agentName:      "coder",
    providerName:   "p",
    def:            { type },
    cwd:            dir,
    projectTrusted: false,
    systemPrompt:   "",
    mcpServers:     {},
    tools,
    permissions:       "yolo",
    toolPolicy:        { customTools: tools.map((t) => t.name) },
    maxTurns:          5,
    bash:              { timeoutMs: 20_000 },
    requestPermission: async () => true,
    checkWrite:        () => ({ ok: true }),
    emit:              () => {},
  } as unknown as ProviderContext;
}

describe("interrupting a turn stops MultiFox's own tools", () => {
  const cases: Array<[string, (ctx: ProviderContext) => Promise<[ProviderSession, () => Promise<unknown>]>]> = [
    [
      "claude",
      async (ctx) => {
        const { claudeAdapter } = await import("../src/providers/claude");
        const session           = await claudeAdapter.createSession(ctx);

        void session.send("hi").catch(() => undefined);

        return [session, () => claudeQueries.at(-1)!.options.mcpServers.multifox.tools[0].handler({})];
      },
    ],
    [
      "copilot",
      async (ctx) => {
        const { copilotAdapter } = await import("../src/providers/copilot");
        const session            = await copilotAdapter.createSession(ctx);

        void session.send("hi").catch(() => undefined);
        await until(() => copilotSessions.length > 0);

        return [session, () => copilotSessions.at(-1).tools[0].handler({})];
      },
    ],
  ];

  it.each(cases)("a YAML shell tool under %s is killed, and the next turn's tools run", async (type, open) => {
    const { paths, dir }  = setup();
    const slow            = await slowShellTool(paths, dir);
    const [session, call] = await open(providerCtx(dir, [slow], type));
    const running         = call();

    await until(() => existsSync(join(dir, "started")));

    const at = Date.now();

    await session.interrupt();
    await running;
    expect(Date.now() - at).toBeLessThan(3500);

    // A call that still arrives for the interrupted turn does not start.
    expect(JSON.stringify(await call())).toContain(NOT_RUN);
    await new Promise((r) => setTimeout(r, Math.max(0, 4500 - (Date.now() - at))));
    expect(existsSync(join(dir, "finished"))).toBe(false);

    writeFileSync(join(dir, "slow.mjs"), 'console.log("ran again")');
    void session.send("more").catch(() => undefined);
    await new Promise((r) => setTimeout(r, 50));
    expect(JSON.stringify(await call())).toContain("ran again");
    await session.close();
  });

  it.each([true, false])(
    "a Claude turn that ends early is an error only when nobody interrupted it (%s)",
    async (stop) => {
      const { dir } = setup();
      let ready     = () => {};

      claudeSays = {
        ready:    new Promise((r) => (ready = r)),
        messages: [{ type: "result", subtype: "error_during_execution", usage: {}, total_cost_usd: 0 }],
      };

      const { claudeAdapter } = await import("../src/providers/claude");
      const events: string[]  = [];
      const ctx               = { ...providerCtx(dir, [], "claude"), emit: (e: { type: string }) => events.push(e.type) };
      const session           = await claudeAdapter.createSession(ctx as unknown as ProviderContext);
      const turn              = session.send("hi");

      if (stop) {
        await session.interrupt();
      }

      ready();
      await turn;
      expect(events.includes("error")).toBe(!stop);
      expect(events).toContain("turn_done");
      await session.close();
    },
  );

  it("an MCP call ends and its server is told to cancel", async () => {
    const { dir }   = setup();
    const file      = resolve(__dirname, "fixtures/slow-mcp-server.mjs");
    const pool      = await McpPool.connect({ s: { command: process.execPath, args: [file] } }, process.cwd());
    const abort     = new AbortController();
    const started   = join(dir, "started");
    const cancelled = join(dir, "cancelled");

    try {
      expect(pool.errors).toEqual([]);

      const call = pool.call("mcp__s__slow", { started, cancelled }, abort.signal);

      await until(() => existsSync(started));
      abort.abort();
      expect(await call).toMatchObject({ isError: true, output: expect.stringMatching(/^Stopped/) });
      await until(() => existsSync(cancelled));
    } finally {
      await pool.close();
    }
  });
});

describe("interrupting a script tool", () => {
  /** The real runner, as a plain process on this machine. */
  function sandboxHost(dir: string): SandboxToolHost {
    return new SandboxToolHost({
      start: async () => ({ home: dir, node: process.execPath, copilotRuntime: "" }),
      spawn: (argv, opts) => {
        const child  = spawn(argv[0]!, argv.slice(1), { cwd: opts?.cwd, stdio: ["pipe", "pipe", "pipe"] });
        const exited = new Promise<number | null>((r) => child.on("close", (code) => r(code)));

        return {
          stdin:    child.stdin,
          stdout:   child.stdout,
          stderr:   child.stderr,
          guestPid: Promise.resolve(child.pid),
          exited,
          kill: async () => void child.kill(),
        } satisfies SandboxProcess;
      },
      mounts:       () => [{ host: dir, readOnly: false }],
      toGuest:      (p) => p,
      toHost:       (p) => p,
      withNodePath: (_bin, argv) => argv,
    });
  }

  it.each(["local", "sandbox"])("(%s) ends the call at once and tells the script", async (kind) => {
    const { dir } = setup();
    const file    = join(dir, "wait.mjs");

    writeFileSync(
      file,
      `import { writeFileSync as w } from "node:fs";
export const description = "waits";
export const run = (a, ctx) => {
  if (a.quick) return "quick";
  w(${JSON.stringify(join(dir, "started"))}, "");
  ctx.signal.addEventListener("abort", () => w(${JSON.stringify(join(dir, "told"))}, ""));
  return new Promise(() => {});
};
`,
    );

    const box            = kind === "sandbox" ? sandboxHost(dir) : undefined;
    const host: ToolHost = box ?? localToolHost;

    try {
      const script = await host.loadScript(file);
      const abort  = new AbortController();
      const ctx    = { cwd: dir, agent: "a" };
      const call   = script.run({}, ctx, abort.signal);
      const failed = expect(call).rejects.toThrow(/user interrupted/);

      await until(() => existsSync(join(dir, "started")));

      const at = Date.now();

      abort.abort();
      await failed;
      expect(Date.now() - at).toBeLessThan(1500);
      await until(() => existsSync(join(dir, "told")));

      // The host still works, and a call for the interrupted turn never starts.
      expect(await script.run({ quick: true }, ctx, new AbortController().signal)).toBe("quick");
      await expect(script.run({ quick: true }, ctx, abort.signal)).rejects.toThrow(/user interrupted/);
    } finally {
      await box?.close();
    }
  });
});

describe("interrupting an agent that waits for another", () => {
  it.each(["delegate_task", "spawn_agent", "wait_for_agent"])("ends %s; the helper keeps working", async (name) => {
    process.env.MULTIFOX_MOCK_SPEED = "60000"; // the helper never finishes by itself

    const { config, paths, dir } = setup();

    manager = new AgentManager(config, paths, dir, { persist: false });

    const lead = await manager.spawn({ name: "lead", role: "lead" });

    if (name === "wait_for_agent") {
      (await manager.spawn({ name: "helper" })).send("work");
    }

    const args = {
      delegate_task:  { title: "t", prompt: "work" },
      spawn_agent:    { agent: "coder", task: "work" },
      wait_for_agent: { agent: "helper" },
    }[name];

    const abort = new AbortController();
    const tool  = createCollabTools(manager, lead).find((t) => t.name === name)!;
    const call  = runPortable(tool, args, abort.signal);

    await until(() => Boolean(lead.waitingOn));

    const helper = manager.get(lead.waitingOn!)!;

    await until(() => helper.busy);
    abort.abort();
    expect((await call).output).toMatch(/interrupted the wait.*keeps working/);
    expect(helper.busy).toBe(true);
    expect(lead.waitingOn).toBeUndefined();

    if (name === "delegate_task") {
      expect(manager.board.list()[0]!.status).not.toBe("done");
    }
  });

  it("Esc on the lead ends its turn and leaves it idle", async () => {
    process.env.MULTIFOX_MOCK_SPEED = "60000";

    const { config, paths, dir } = setup();

    server = await fakeOpenAI(() => ({
      toolCalls: [{ name: "delegate_task", args: { title: "t", prompt: "work", provider: "mock" } }],
    }));

    manager = new AgentManager(config, paths, dir, { persist: false });
    saveProvider(paths, "fake", { type: "openai-compat", baseURL: server.url, apiKey: "x", defaultModel: "m" });

    const lead = await manager.spawn({ agent: "lead", provider: "fake" });

    lead.send("go");
    await until(() => Boolean(lead.waitingOn));
    await manager.interrupt(lead.id);
    await until(() => !lead.busy);
    expect(lead.state).toBe("idle");
    expect(server.requests).toHaveLength(1);
  });
});
