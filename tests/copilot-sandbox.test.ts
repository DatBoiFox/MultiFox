import { describe, it, expect, afterEach, vi } from "vitest";
import {
  COPILOT_TOKEN_VAR,
  copilotHostView,
  copilotRuntimeCommand,
  guestCopilotMcp,
  guestRuntimeArgv,
  killRuntimeArgv,
} from "../src/sandbox/copilot";
import type { SandboxAgentHost } from "../src/sandbox/claude";
import type { GuestLayout } from "../src/sandbox/manager";
import { execArgs } from "../src/sandbox/sbx";
import { toGuest, toHost } from "../src/sandbox/paths";
import type { ExecOptions, SandboxProcess } from "../src/sandbox/backend";
import type { ProviderContext } from "../src/providers/provider";

const clientOptions: any[] = [];

/** The runtime's own context breakdown; null until it has one. */
let attribution: object | null = null;

/** Whether the runtime has built its prompt and tools, which it does on its own only for a message. */
let ready = false;
let mcpList: object[] = [];
const sessions: Array<{ how: "create" | "resume"; id?: string; cfg: any; listener?: (e: unknown) => void }> = [];

vi.mock("@github/copilot-sdk", () => ({
  defineTool:        (name: string, cfg: object) => ({ name, ...cfg }),
  approveAll:        () => ({ kind: "approve-once" }),
  RuntimeConnection: { forStdio: (o: object) => ({ kind: "stdio", ...o }) },
  CopilotClient: class {
    constructor(opts: unknown) {
      clientOptions.push(opts);
    }

    async start() {}
    async stop() {
      return [];
    }

    async createSession(cfg: object) {
      const entry: (typeof sessions)[number] = { how: "create", cfg };

      sessions.push(entry);

      return {
        sessionId:  `s${sessions.length}`,
        on:         (fn: (e: unknown) => void) => ((entry.listener = fn), () => {}),
        send:       async () => {},
        disconnect: async () => {},
        rpc: {
          metadata: { getContextAttribution: async () => ({ contextAttribution: ready ? attribution : null }) },
          tools:    { initializeAndValidate: async () => ((ready = true), {}) },
          mcp: {
            list: async () => {
              const servers = mcpList;

              // a server that was still connecting is connected the next time
              mcpList = mcpList.map((s: any) => (s.status === "pending" ? { ...s, status: "connected" } : s));

              return { servers };
            },
            getToolTokenBreakdown: async () => ({
              servers: [{ serverName: "docs", totalTokens: 1000, tools: [{ deferred: false }, { deferred: true }] }],
            }),
          },
        },
      };
    }

    async resumeSession(id: string, cfg: object) {
      sessions.push({ how: "resume", id, cfg });

      return { sessionId: id, on: () => () => {}, send: async () => {}, disconnect: async () => {} };
    }
  },
}));

// Never the real user's stored /login token.
vi.mock("../src/auth", async (orig) => ({
  ...(await orig<typeof import("../src/auth")>()),
  storedCopilotToken: async () => undefined,
}));

afterEach(async () => {
  const { shutdownCopilot } = await import("../src/providers/copilot");

  await shutdownCopilot();
  clientOptions.length = 0;
  sessions.length      = 0;
  attribution          = null;
  ready                = false;
  mcpList              = [];
  vi.unstubAllEnvs();
});

const win  = process.platform === "win32";
const ROOT = win ? "C:\\Work\\App" : "/home/me/app";
const G    = win ? "/c/Work/App" : "/home/me/app";

const RUNTIME =
  "/home/agent/.local/mfox/copilot/node_modules/@github/copilot-sdk-linux-x64/prebuilds/linux-x64/copilot-runtime";

/** A fake sandbox whose only folder is `root`. */
function fakeHost(root: string, execs: string[][] = []) {
  const inside = (p: string) => p.toLowerCase().startsWith(root.toLowerCase());

  let guest: GuestLayout = {
    home:           "/home/agent",
    node:           "/home/agent/.local/mfox/node/bin/node",
    copilotRuntime: RUNTIME,
  };

  const host: SandboxAgentHost & { restart(): void } = {
    name:    "mfox-test",
    guest:   () => guest,
    toGuest: (p) => (inside(p) ? toGuest(p) : undefined),
    hostPath: (g) => {
      const h = toHost(g);

      return h && inside(h) ? h : g;
    },
    spawn: (_argv: string[], _opts?: ExecOptions): SandboxProcess => {
      throw new Error("unused");
    },
    command: (argv, opts) => ({
      command: "C:/sbx.exe",
      args:    execArgs("mfox-test", argv, { ...opts, interactive: true }),
    }),
    exec: async (argv) => {
      execs.push(argv);

      return { code: 0, stdout: "", stderr: "" };
    },
    restart: () => {
      guest = { ...guest };
    },
  };

  return host;
}

function ctx(over: Partial<ProviderContext>): ProviderContext {
  return {
    agentId:      "a1",
    agentName:    "coder",
    providerName: "copilot",
    def:          { type: "copilot", apiKey: "ghp_secret_token" } as ProviderContext["def"],
    cwd:          ROOT,
    protectedRoots: {
      projectRoot: ROOT,
      globalRoot:  win ? "C:\\Users\\me\\.multifox" : "/home/me/.multifox",
      cwd:         ROOT,
      home:        win ? "C:\\Users\\me" : "/home/me",
    },
    projectTrusted:    true,
    systemPrompt:      "",
    mcpServers:        {},
    tools:             [],
    permissions:       "ask",
    toolPolicy:        {},
    maxTurns:          5,
    bash:              { timeoutMs: 5000 },
    requestPermission: async () => true,
    checkWrite:        () => ({ ok: true }),
    emit:              () => {},
    ...over,
  };
}

/** Open a session and wait until the runtime has it. */
async function open(c: ProviderContext) {
  const { copilotAdapter } = await import("../src/providers/copilot");
  const session            = await copilotAdapter.createSession(c);

  void session.send("hi").catch(() => undefined);
  await vi.waitFor(() => expect(sessions.length).toBeGreaterThan(0));

  return session;
}

describe("Copilot in the sandbox: runtime command", () => {
  it("runs the guest runtime through sbx exec -i, passing the token by name", () => {
    const cmd = copilotRuntimeCommand(fakeHost(ROOT), ["MY_VAR"]);

    expect(cmd.path).toBe("C:/sbx.exe");
    expect(cmd.args.slice(0, 2)).toEqual(["exec", "-i"]);
    expect(cmd.args).toContain("--no-progress");
    expect(cmd.args.join(" ")).toContain(`-e MY_VAR -e ${COPILOT_TOKEN_VAR} mfox-test sh -c`);

    // the SDK appends its flags after the runtime path; "$@" passes them on
    expect(cmd.args.at(-1)).toBe(RUNTIME);
    expect(cmd.args).toContain(cmd.pidFile);
    expect(cmd.pidFile).toMatch(/^\/home\/agent\/\.local\/mfox\/run\/copilot-[0-9a-f]{12}\.pid$/);
    expect(cmd.args.join(" ")).not.toContain("ghp_");
  });

  it("puts the provisioned Node first on PATH and records the pid", () => {
    const argv = guestRuntimeArgv("/p/x.pid", "/n/bin", "/r/runtime");

    expect(argv.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(argv[2]).toContain('echo $$ > "$1"');
    expect(argv[2]).toContain('PATH="$2:$PATH"');
    expect(argv[2]).toMatch(/exec "\$@"$/);
    expect(argv.slice(3)).toEqual(["sh", "/p/x.pid", "/n/bin", "/r/runtime"]);
    expect(killRuntimeArgv("/p/x.pid")).toEqual(["sh", "-c", expect.stringContaining("kill -TERM"), "sh", "/p/x.pid"]);
  });

  it("refuses when the runtime was not provisioned", () => {
    const host = fakeHost(ROOT);

    host.guest = () => ({ home: "/home/agent", node: "/n/bin/node", copilotRuntime: "" });
    expect(() => copilotRuntimeCommand(host)).toThrow(/not installed in the sandbox/);
  });
});

describe("Copilot in the sandbox: paths", () => {
  it("maps local MCP servers to guest paths and leaves remote ones alone", () => {
    const tool = win ? "C:\\Work\\App\\tools\\mcp.js" : "/home/me/app/tools/mcp.js";

    const out = guestCopilotMcp(
      {
        local:  { type: "local", command: "node", args: [tool, "--flag"], tools: ["*"] },
        remote: { type: "http", url: "https://x.test/mcp" },
      },
      (p) => fakeHost(ROOT).toGuest(p),
    );

    expect((out.local as any).args).toEqual([`${G}/tools/mcp.js`, "--flag"]);
    expect((out.local as any).command).toBe("node");
    expect(out.remote).toEqual({ type: "http", url: "https://x.test/mcp" });
  });

  it("shows permission requests to the host checks with host paths", () => {
    const host = fakeHost(ROOT);

    const view = copilotHostView(
      {
        kind:          "write",
        fileName:      `${G}/a.txt`,
        resolvedPath:  `${G}/a.txt`,
        possiblePaths: [`${G}/b`, "/etc/hosts"],
        fileEdits:     [{ before: { path: `${G}/a.txt`, content: "" }, after: { path: `${G}/a.txt`, content: "x" } }],
      },
      (p) => host.hostPath(p),
    );

    const sep = win ? "\\" : "/";

    expect(view.fileName).toBe(`${ROOT}${sep}a.txt`);
    expect(view.resolvedPath).toBe(`${ROOT}${sep}a.txt`);
    expect(view.possiblePaths).toEqual([`${ROOT}${sep}b`, "/etc/hosts"]);
    expect((view.fileEdits as any)[0].after.path).toBe(`${ROOT}${sep}a.txt`);
  });
});

describe("Copilot in the sandbox: provider", () => {
  it("starts the runtime in the sandbox with the token and opens the session on guest paths", async () => {
    const notices: string[] = [];
    const other             = win ? "E:\\elsewhere" : "/srv/elsewhere";

    await open(
      ctx({
        sandbox:        fakeHost(ROOT),
        notice:         (m) => notices.push(m),
        protectedRoots: { projectRoot: ROOT, cwd: ROOT, extra: [`${ROOT}${win ? "\\" : "/"}lib`, other] } as never,
      }),
    );

    expect(clientOptions).toHaveLength(1);
    expect(clientOptions[0].gitHubToken).toBe("ghp_secret_token");
    expect(clientOptions[0].connection).toMatchObject({ kind: "stdio", path: "C:/sbx.exe" });
    expect(clientOptions[0].connection.args.at(-1)).toBe(RUNTIME);
    expect(sessions[0]!.cfg.workingDirectory).toBe(G);
    expect(sessions[0]!.cfg.additionalDirectories).toEqual([`${G}/lib`]);
    expect(notices.join("\n")).toContain(other);
  });

  it("refuses without a GitHub token instead of using the host's Copilot CLI login", async () => {
    vi.stubEnv("COPILOT_GITHUB_TOKEN", "");
    vi.stubEnv("GH_TOKEN", "");
    vi.stubEnv("GITHUB_TOKEN", "");

    const { copilotAdapter } = await import("../src/providers/copilot");

    const session = await copilotAdapter.createSession(
      ctx({ sandbox: fakeHost(ROOT), def: { type: "copilot" } as ProviderContext["def"] }),
    );

    await expect(session.send("hi")).rejects.toThrow(/needs a GitHub token/);
  });

  it("asks with host paths and denies protected paths named by guest path", async () => {
    const asked: unknown[] = [];

    await open(
      ctx({
        sandbox:           fakeHost(ROOT),
        requestPermission: async (_n, input) => (asked.push(input), true),
      }),
    );

    const handler = sessions[0]!.cfg.onPermissionRequest;
    const ok      = await handler({ kind: "write", fileName: `${G}/src/a.ts`, diff: "", intention: "" });

    expect(ok).toEqual({ kind: "approve-once" });
    expect((asked[0] as any).fileName).toBe(win ? `${ROOT}\\src\\a.ts` : `${ROOT}/src/a.ts`);

    const denied = await handler({ kind: "write", fileName: `${G}/.claude/settings.json`, diff: "", intention: "" });

    expect(denied.kind).toBe("reject");
    expect(asked).toHaveLength(1);
  });

  it("ends the guest runtime through its pid file on shutdown", async () => {
    const execs: string[][] = [];

    await open(ctx({ sandbox: fakeHost(ROOT, execs) }));

    const pidFile             = clientOptions[0].connection.args.find((a: string) => a.endsWith(".pid"));
    const { shutdownCopilot } = await import("../src/providers/copilot");

    await shutdownCopilot();
    expect(execs).toContainEqual(killRuntimeArgv(pidFile));
  });

  it("starts a new runtime after the sandbox restarted and resumes the conversation", async () => {
    const host    = fakeHost(ROOT);
    const session = await open(ctx({ sandbox: host }));

    host.restart();
    void session.send("again").catch(() => undefined);
    await vi.waitFor(() => expect(sessions).toHaveLength(2));

    expect(clientOptions).toHaveLength(2);
    expect(sessions[1]).toMatchObject({ how: "resume", id: "s1" });
  });
});

describe("Copilot on the host", () => {
  it("uses options.cliPath as the runtime (it was ignored before)", async () => {
    const { copilotAdapter } = await import("../src/providers/copilot");

    await copilotAdapter.listModels!({ type: "copilot", options: { cliPath: "C:/tools/copilot.exe" } } as never).catch(
      () => undefined,
    );

    expect(clientOptions[0].connection).toEqual({ kind: "stdio", path: "C:/tools/copilot.exe" });
  });

  it("marks MultiFox's tools as overriding Copilot built-ins of the same name", async () => {
    const tool = { name: "list_agents", description: "List agents", shape: {}, handler: async () => "fox" };

    await open(ctx({ tools: [tool] }));

    expect(sessions[0]!.cfg.tools).toHaveLength(1);
    expect(sessions[0]!.cfg.tools[0]).toMatchObject({ name: "list_agents", overridesBuiltInTool: true });
  });
});

describe("Copilot replies", () => {
  async function play(events: Array<{ type: string; data?: object }>) {
    const emitted: any[]    = [];
    const notices: string[] = [];

    await open(ctx({ emit: (e) => emitted.push(e), notice: (m) => notices.push(m) }));
    await vi.waitFor(() => expect(sessions[0]!.listener).toBeDefined());

    for (const e of events) {
      sessions[0]!.listener!({ data: {}, ...e });
    }

    return {
      texts:    emitted.filter((e) => e.type === "text").map((e) => e.text),
      thinking: emitted.filter((e) => e.type === "thinking").map((e) => e.text),
      details:  emitted.filter((e) => e.type === "status").map((e) => e.detail),
      progress: emitted.filter((e) => e.type === "progress").map((e) => e.text),
      notices,
    };
  }

  it("asks the runtime to stream", async () => {
    await open(ctx({}));

    expect(sessions[0]!.cfg.streaming).toBe(true);
  });

  it("shows a message the runtime did not stream", async () => {
    const { texts } = await play([{ type: "assistant.message", data: { content: "I am Claude." } }]);

    expect(texts).toEqual(["I am Claude."]);
  });

  it("does not repeat a streamed message", async () => {
    const { texts } = await play([
      { type: "assistant.message_delta", data: { deltaContent: "I am " } },
      { type: "assistant.message_delta", data: { deltaContent: "Claude." } },
      { type: "assistant.message", data: { content: "I am Claude." } },
      { type: "assistant.message", data: { content: "Done." } },
    ]);

    expect(texts).toEqual(["I am ", "Claude.", "Done."]);
  });

  it("warns when Copilot swaps an unavailable model", async () => {
    const { notices } = await play([
      {
        type: "session.model_change",
        data: { cause: "model_unavailable", previousModel: "gemini-3.8-flash", newModel: "claude-sonnet-5.5" },
      },
      { type: "session.model_change", data: { cause: "user", previousModel: "a", newModel: "b" } },
    ]);

    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("gemini-3.8-flash");
    expect(notices[0]).toContain("claude-sonnet-5.5");
  });

  it("shows reasoning once, streamed or whole", async () => {
    const { thinking } = await play([
      { type: "assistant.reasoning_delta", data: { deltaContent: "Try 7. " } },
      { type: "assistant.reasoning", data: { content: "Try 7. " } },
      { type: "assistant.reasoning", data: { content: "Whole block." } },
      { type: "assistant.message", data: { content: "Done.", reasoningText: "Try 7. Whole block." } },
      { type: "assistant.message", data: { content: "Next.", reasoningText: "Only in the message." } },
    ]);

    expect(thinking).toEqual(["Try 7. ", "Whole block.", "Only in the message."]);
  });

  it("gives Copilot's own breakdown before the first message, and MultiFox's share when the runtime has none", async () => {
    const session = await open(
      ctx({
        systemPrompt: "x".repeat(400),
        tools:        [{ name: "list_agents", description: "", shape: {}, handler: async () => "" }],
        mcpServers:   { docs: { command: "node" } } as never,
      }),
    );

    const early = await session.contextInfo!();

    expect(sessions).toHaveLength(1);
    expect(early).toMatchObject({ estimated: true, note: expect.stringContaining("after the first message") });
    expect(early.parts[0]).toEqual({ label: "MultiFox system prompt", tokens: 100 });
    expect(early.total).toBe(early.parts.reduce((n, p) => n + p.tokens, 0));

    // idle and without a breakdown: the runtime has to be asked to build its prompt first
    sessions[0]!.listener!({ type: "session.idle", data: {} });
    ready = false;

    mcpList = [
      { name: "docs", status: "pending" },
      { name: "gh", status: "failed", error: "no token" },
    ];

    attribution = {
      totalTokens:         9000,
      limit:               128_000,
      compactionThreshold: 100_000,
      categories: {
        systemPrompt:       2000,
        customInstructions: 0,
        systemTools:        5000,
        mcpTools:           1000,
        messages:           1000,
        freeSpace:          1,
        buffer:             6000,
      },
      entries: [
        { kind: "toolDefinition", id: "toolDefinition:view", label: "view", tokens: 300 },
        { kind: "toolDefinition", id: "toolDefinition:list_agents", label: "list_agents", tokens: 60 },
        { kind: "skill", id: "skill:tmux", label: "tmux", tokens: 70 },
      ],
    };

    const own = await session.contextInfo!();

    expect(own).toMatchObject({ total: 9000, window: 128_000, compactsAt: 100_000, estimated: false });
    expect(own.parts.map((p) => p.label)).toEqual(["System prompt", "System tools", "MCP tools", "Messages"]);

    expect(own.mcp).toEqual([
      { name: "docs", status: "connected", error: undefined, tools: 2, loaded: 1, tokens: 1000 },
      { name: "gh", status: "failed", error: "no token" },
      { name: "multifox (built in)", status: "connected", tools: 1, loaded: 1, tokens: 60 },
    ]);

    expect(own.lists![0]!.items).toEqual([{ name: "tmux", tokens: 70 }]);
  });

  it("reports its context size, window and MCP server states", async () => {
    const emitted: any[] = [];

    const session = await open(
      ctx({
        emit:       (e) => emitted.push(e),
        mcpServers: { docs: { command: "node" }, slow: { command: "node" } } as never,
      }),
    );

    await vi.waitFor(() => expect(sessions[0]!.listener).toBeDefined());

    const usage = { currentTokens: 9000, tokenLimit: 128_000, systemTokens: 2000, toolDefinitionsTokens: 6000 };

    for (const e of [
      { type: "session.mcp_servers_loaded", data: { servers: [{ name: "docs", status: "pending" }] } },
      { type: "session.mcp_server_status_changed", data: { serverName: "docs", status: "connected" } },
      { type: "session.usage_info", data: { ...usage, conversationTokens: 1000 } },

      // a subagent's own context does not count
      { type: "session.usage_info", agentId: "sub", data: { currentTokens: 5, tokenLimit: 10 } },
    ]) {
      sessions[0]!.listener!(e);
    }

    expect(emitted.filter((e) => e.type === "context")).toEqual([{ type: "context", tokens: 9000, window: 128_000 }]);

    expect(await session.contextInfo!()).toMatchObject({
      total:  9000,
      window: 128_000,
      parts:  [{ tokens: 2000 }, { tokens: 6000 }, { tokens: 1000 }],
      mcp: [
        { name: "docs", status: "connected" },
        { name: "slow", status: "unknown" },
      ],
    });
  });

  it("shows what the agent is doing, warnings, compaction and subagents", async () => {
    const { details, notices, progress } = await play([
      { type: "assistant.intent", data: { intent: "Exploring the codebase" } },
      { type: "tool.execution_progress", data: { toolCallId: "t", progressMessage: "Running npm test" } },
      { type: "session.warning", data: { warningType: "quota", message: "90% of premium requests used" } },
      { type: "session.info", data: { infoType: "model_unavailable", message: "duplicate of model_change" } },
      { type: "session.info", data: { infoType: "mcp", message: "MCP server ready" } },
      { type: "session.compaction_start", data: {} },
      { type: "session.compaction_complete", data: {} },
      {
        type: "subagent.started",
        data: { agentName: "explore", agentDisplayName: "Explore", agentDescription: "Find tests" },
      },
      { type: "subagent.failed", data: { agentName: "explore", agentDisplayName: "Explore", error: "timeout" } },
      { type: "model.call_failure", data: { errorMessage: "503 Service Unavailable" } },
    ]);

    expect(details).toEqual(["Exploring the codebase", "Running npm test", "compacting context"]);

    expect(notices).toEqual([
      "⚠ 90% of premium requests used",
      "⚠ Subagent Explore failed: timeout",
      "⚠ Model call failed: 503 Service Unavailable",
    ]);

    expect(progress).toEqual(["MCP server ready", "Context compacted", "⤷ Subagent Explore started: Find tests"]);
  });
});
