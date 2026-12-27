import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { tempEnv } from "./helpers";
import {
  claudeLogin,
  guestClaudeArgs,
  guestClaudeEnv,
  guestMcpConfig,
  hostView,
  sandboxClaudeSpawner,
  type SandboxAgentHost,
} from "../src/sandbox/claude";
import { execArgs } from "../src/sandbox/sbx";
import { toGuest, toHost } from "../src/sandbox/paths";
import type { ExecOptions, SandboxProcess } from "../src/sandbox/backend";
import type { ProviderContext } from "../src/providers/provider";
import { claudeAdapter } from "../src/providers/claude";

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

    return {
      async *[Symbol.asyncIterator]() {
        yield* replay;
      },
      close() {},
      interrupt:       async () => {},
      supportedModels: async () => supportedModels(),
      getContextUsage: async () => contextUsage,
      mcpServerStatus: async () => mcpServers,
    };
  },
}));

/** What the mocked Claude Code answers to getContextUsage() and mcpServerStatus(). */
let contextUsage: object = {};
let mcpServers: object[] = [];

/** Messages the mocked Claude Code sends for a turn. */
let replay: unknown[] = [];

/** What the mocked Claude Code answers to supportedModels(). */
let supportedModels: () => Promise<Array<{ value: string; resolvedModel?: string }>> = async () => [];

let env: ReturnType<typeof tempEnv> | undefined;

afterEach(() => {
  env?.cleanup();
  env                  = undefined;
  claudeQueries.length = 0;
  vi.unstubAllEnvs();
});

const win  = process.platform === "win32";
const ROOT = win ? "C:\\Work\\App" : "/home/me/app";
const G    = win ? "/c/Work/App" : "/home/me/app";

/** A fake sandbox whose only folder is `root`. */
function fakeHost(root: string, spawned: Array<{ argv: string[]; opts?: ExecOptions; proc: SandboxProcess }> = []) {
  const inside = (p: string) => p.toLowerCase().startsWith(root.toLowerCase());

  const host: SandboxAgentHost = {
    name:    "mfox-test",
    guest:   () => ({ home: "/home/agent", node: "/home/agent/.local/mfox/node/bin/node", copilotRuntime: "" }),
    toGuest: (p) => (inside(p) ? toGuest(p) : undefined),
    hostPath: (g) => {
      const h = toHost(g);

      return h && inside(h) ? h : g;
    },
    spawn: (argv, opts) => {
      let end: (c: number | null) => void = () => undefined;
      const exited                        = new Promise<number | null>((r) => (end = r));

      const proc: SandboxProcess = {
        stdin:    new PassThrough(),
        stdout:   new PassThrough(),
        stderr:   new PassThrough(),
        guestPid: Promise.resolve(7),
        exited,
        kill: async () => end(143),
      };

      spawned.push({ argv, opts, proc });

      return proc;
    },
    command: (argv, opts) => ({
      command: "C:/sbx.exe",
      args:    execArgs("mfox-test", argv, { ...opts, interactive: true }),
    }),
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  };

  return host;
}

describe("Claude in the sandbox: CLI arguments", () => {
  it("drops the host executable and maps folder flags to guest paths", () => {
    const { args, dropped } = guestClaudeArgs(
      [
        "C:\\x\\cli.js",
        "--output-format",
        "stream-json",
        `--project-config-root=${ROOT}`,
        `--add-dir=${join(ROOT, "lib")}`,
        "--add-dir",
        win ? "E:\\elsewhere" : "/elsewhere",
        "--permission-mode=default",
      ],
      (p) => (p.startsWith(ROOT) ? toGuest(p) : undefined),
    );

    expect(args).toEqual([
      "--output-format",
      "stream-json",
      `--project-config-root=${G}`,
      `--add-dir=${G}/lib`,
      "--permission-mode=default",
    ]);

    expect(dropped).toEqual([`--add-dir ${win ? "E:\\elsewhere" : "/elsewhere"}`]);
  });

  it("gives stdio MCP servers guest paths inside the folders", () => {
    const script = join(ROOT, "tools", "srv.js");

    const out = JSON.parse(
      guestMcpConfig(
        JSON.stringify({
          mcpServers: {
            a: { type: "stdio", command: "node", args: [script, "--flag"] },
            b: { type: "http", url: "https://x" },
          },
        }),
        (p) => (p.startsWith(ROOT) ? toGuest(p) : undefined),
      ),
    );

    expect(out.mcpServers.a.args).toEqual([`${G}/tools/srv.js`, "--flag"]);
    expect(out.mcpServers.b).toEqual({ type: "http", url: "https://x" });
  });
});

describe("Claude in the sandbox: environment", () => {
  it("passes only the allowlist, never host session variables or the login", () => {
    const out = guestClaudeEnv(
      {
        CLAUDE_CODE_ENTRYPOINT:      "sdk-ts",
        CLAUDE_AGENT_SDK_VERSION:    "0.3.316",
        CLAUDE_AGENT_SDK_CLIENT_APP: "multifox",
        CLAUDE_CODE_SESSION_ID:      "host-session",
        CLAUDE_CODE_MESSAGING_TOKEN: "secret",
        CLAUDECODE:                  "1",
        CLAUDE_CONFIG_DIR:           "C:\\Users\\me\\.claude",
        ANTHROPIC_API_KEY:           "sk-ant-x",
        PATH:                        "C:\\Windows",
        MY_VAR:                      "y",
        ANTHROPIC_MODEL:             "claude-opus-5-5",
      },
      ["MY_VAR"],
    );

    expect(out.sort()).toEqual(
      [
        "ANTHROPIC_MODEL=claude-opus-5-5",
        "CLAUDE_AGENT_SDK_CLIENT_APP=multifox",
        "CLAUDE_AGENT_SDK_VERSION=0.3.316",
        "CLAUDE_CODE_ENTRYPOINT=sdk-ts",
        "MY_VAR=y",
      ].sort(),
    );
  });

  it("names secrets in -e without their value", () => {
    const args = execArgs("box", ["claude"], {
      env:         ["A=1"],
      hostEnv:     { CLAUDE_CODE_OAUTH_TOKEN: "tok" },
      interactive: true,
    });

    expect(args).toEqual([
      "exec",
      "-i",
      "--no-progress",
      "-e",
      "A=1",
      "-e",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "box",
      "claude",
    ]);

    expect(args.join(" ")).not.toContain("tok");
  });
});

describe("Claude in the sandbox: login", () => {
  function home(cred?: object): string {
    env = tempEnv();
    mkdirSync(join(env.home, ".claude"), { recursive: true });

    if (cred) {
      writeFileSync(join(env.home, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: cred }));
    }

    return env.home;
  }

  it("prefers a token or key from the environment", () => {
    expect(claudeLogin({ ANTHROPIC_API_KEY: "sk-1" }, home()).env).toEqual({ ANTHROPIC_API_KEY: "sk-1" });

    expect(claudeLogin({ CLAUDE_CODE_OAUTH_TOKEN: "o", ANTHROPIC_API_KEY: "k" }, home()).env).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: "o",
    });
  });

  it("uses the Claude Code login's access token", () => {
    const l = claudeLogin({}, home({ accessToken: "acc-123456789012345", expiresAt: 2_000 }), 1_000);

    expect(l.env).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "acc-123456789012345" });
    expect(l.expiresAt).toBe(2_000);
  });

  it("refuses an expired login, no login, and Bedrock/Vertex", () => {
    expect(() => claudeLogin({}, home({ accessToken: "a", expiresAt: 1 }), 5)).toThrow(/expired/);
    expect(() => claudeLogin({}, home())).toThrow(/not logged in/);
    expect(() => claudeLogin({ CLAUDE_CODE_USE_BEDROCK: "1" }, home())).toThrow(/Bedrock/);
  });

  it("changes its key when the token changes", () => {
    const a = claudeLogin({ CLAUDE_CODE_OAUTH_TOKEN: "token-aaaaaaaaaaaa" }, home());
    const b = claudeLogin({ CLAUDE_CODE_OAUTH_TOKEN: "token-bbbbbbbbbbbb" }, home());

    expect(a.key).not.toBe(b.key);
  });
});

describe("Claude in the sandbox: spawner", () => {
  it("runs the guest claude in the guest folder with the login passed by name", async () => {
    const spawned: Array<{ argv: string[]; opts?: ExecOptions; proc: SandboxProcess }> = [];

    const spawn = sandboxClaudeSpawner({
      host:  fakeHost(ROOT, spawned),
      login: { env: { CLAUDE_CODE_OAUTH_TOKEN: "tok" }, source: "x", key: "k" },
    });

    const child = spawn({
      command: "C:\\sdk\\claude.exe",
      args:    ["--output-format", "stream-json", `--add-dir=${join(ROOT, "lib")}`],
      cwd:     ROOT,
      env:     { CLAUDE_CODE_ENTRYPOINT: "sdk-ts", CLAUDE_CODE_SESSION_ID: "host", PATH: "x" },
      signal:  new AbortController().signal,
    });

    const { argv, opts } = spawned[0]!;

    expect(argv.slice(-4)).toEqual(["claude", "--output-format", "stream-json", `--add-dir=${G}/lib`]);
    expect(argv).toContain("/home/agent/.local/mfox/node/bin");
    expect(opts?.cwd).toBe(G);

    // Every value goes by name (never on the sbx command line); the login is among them.
    expect(opts?.hostEnv).toEqual({
      CLAUDE_CODE_ENTRYPOINT:           "sdk-ts",
      CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
      CLAUDE_CODE_OAUTH_TOKEN:          "tok",
    });

    expect(opts?.env ?? []).toEqual([]);

    const exit = new Promise<number | null>((r) => child.once("exit", (code) => r(code)));

    expect(child.kill("SIGTERM")).toBe(true);
    expect(await exit).toBe(143);
    expect(child.exitCode).toBe(143);
  });

  it("refuses a working folder the sandbox does not have", () => {
    const spawn = sandboxClaudeSpawner({ host: fakeHost(ROOT), login: { env: {}, source: "x", key: "k" } });

    expect(() =>
      spawn({
        command: "c",
        args:    [],
        cwd:     win ? "E:\\other" : "/other",
        env:     {},
        signal:  new AbortController().signal,
      }),
    ).toThrow(/not a folder of the sandbox/);
  });
});

describe("Claude in the sandbox: host-side checks", () => {
  it("reads guest paths in tool inputs as host paths", () => {
    const h = fakeHost(ROOT);

    expect(hostView({ file_path: `${G}/src/a.ts`, content: "x" }, h.hostPath)).toEqual({
      file_path: join(ROOT, "src", "a.ts"),
      content:   "x",
    });

    // Guest-only folders stay as they are (and count as outside the working folders).
    expect(hostView({ file_path: "/tmp/x" }, h.hostPath)).toEqual({ file_path: "/tmp/x" });
    expect(hostView({ command: `cat ${G}/a` }, h.hostPath)).toEqual({ command: `cat ${G}/a` });
  });

  function ctx(over: Partial<ProviderContext>): ProviderContext {
    env = tempEnv();

    const root = join(env.project);

    mkdirSync(join(root, ".claude"), { recursive: true });

    return {
      agentName:         "coder",
      providerName:      "p",
      def:               { type: "claude", options: { executable: "C:\\host\\claude.exe" } } as ProviderContext["def"],
      cwd:               root,
      protectedRoots:    { projectRoot: root, globalRoot: env.home, cwd: root, home: env.home },
      projectTrusted:    false,
      systemPrompt:      "",
      mcpServers:        {},
      tools:             [],
      permissions:       "yolo",
      toolPolicy:        {},
      maxTurns:          5,
      bash:              { timeoutMs: 5000 },
      requestPermission: async () => true,
      checkWrite:        () => ({ ok: true }),
      emit:              () => {},
      sandbox:           fakeHost(root),
      ...over,
    };
  }

  it("guards writes by their host path and hands Claude its guest input back", async () => {
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "token-for-tests-0001");

    const c                 = ctx({});
    const g                 = toGuest(c.cwd)!;
    const { claudeAdapter } = await import("../src/providers/claude");
    const session           = await claudeAdapter.createSession(c);

    void session.send("hi").catch(() => undefined);

    const options = claudeQueries.at(-1)!.options;

    expect(typeof options.spawnClaudeCodeProcess).toBe("function");
    expect(options.pathToClaudeCodeExecutable).toBeUndefined();

    // A protected folder, named by its guest path, is still refused.
    const denied = await options.canUseTool("Write", { file_path: `${g}/.claude/settings.json`, content: "{}" }, {});

    expect(denied.behavior).toBe("deny");

    const ok = await options.canUseTool("Write", { file_path: `${g}/src/a.ts`, content: "x" }, {});

    expect(ok).toEqual({ behavior: "allow", updatedInput: { file_path: `${g}/src/a.ts`, content: "x" } });
    await session.close();
  });

  it("restarts the CLI with the new login between turns, resuming the conversation", async () => {
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "token-first-00000001");

    const { claudeAdapter } = await import("../src/providers/claude");
    const session           = await claudeAdapter.createSession(ctx({}));

    void session.send("one").catch(() => undefined);
    expect(claudeQueries).toHaveLength(1);
    (session as any).sessionId = "sess-1";

    void session.send("two").catch(() => undefined);
    expect(claudeQueries).toHaveLength(1);

    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "token-second-0000002");
    void session.send("three").catch(() => undefined);
    expect(claudeQueries).toHaveLength(2);
    expect(claudeQueries[1]!.options.resume).toBe("sess-1");
    await session.close();
  });

  it("fails the turn with a clear message when there is no login", async () => {
    for (const k of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) {
      vi.stubEnv(k, "");
    }

    const c = ctx({});

    vi.stubEnv("USERPROFILE", env!.home);
    vi.stubEnv("HOME", env!.home);
    vi.stubEnv("CLAUDE_CONFIG_DIR", "");

    const { claudeAdapter } = await import("../src/providers/claude");
    const session           = await claudeAdapter.createSession(c);

    await expect(session.send("hi")).rejects.toThrow(/not logged in/);
  });
});

describe("Claude's sandbox placeholders", () => {
  it("removes only new, empty placeholder files and folders after the process ended", async () => {
    const { mkdtempSync, existsSync, readFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { placeholderSnapshot, removePlaceholders } = await import("../src/sandbox/claude");
    const dir = mkdtempSync(join(tmpdir(), "mfox-ph-"));

    try {
      writeFileSync(join(dir, "package.json"), '{"name":"x"}');
      writeFileSync(join(dir, ".env"), "");

      const before = placeholderSnapshot([dir]);

      // what Claude's Bash sandbox leaves, plus what an agent really wrote
      writeFileSync(join(dir, ".npmrc"), "");
      writeFileSync(join(dir, "yarn.lock"), "# real lock file\n");
      writeFileSync(join(dir, "notes.txt"), "");
      mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
      mkdirSync(join(dir, ".gitmodules"));
      writeFileSync(join(dir, ".gitmodules", "x"), "content");

      const removed = removePlaceholders([dir], before).map((p) => p.slice(dir.length + 1));

      expect(removed.sort()).toEqual([".npmrc", "node_modules"]);
      expect(readFileSync(join(dir, "package.json"), "utf8")).toBe('{"name":"x"}');
      expect(existsSync(join(dir, ".env"))).toBe(true); // empty, but it was there before
      expect(existsSync(join(dir, "yarn.lock"))).toBe(true);
      expect(existsSync(join(dir, "notes.txt"))).toBe(true); // not a placeholder name
      expect(existsSync(join(dir, ".gitmodules", "x"))).toBe(true); // a folder with a file in it
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("removes the ones in the git folder too, and leaves real git data", async () => {
    const { mkdtempSync, existsSync, readFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { placeholderSnapshot, removePlaceholders } = await import("../src/sandbox/claude");
    const dir = mkdtempSync(join(tmpdir(), "mfox-ph-"));
    const git = join(dir, ".git");

    try {
      mkdirSync(join(git, "remotes"), { recursive: true });

      const before = placeholderSnapshot([dir]);

      // what Claude Code 2.1.354 leaves in a repository's git folder
      writeFileSync(join(git, "commondir"), ".");
      writeFileSync(join(git, "config.worktree"), "");

      for (const d of ["branches", "glab-cli", "lfs", "NOTES_MERGE_WORKTREE", "worktrees"]) {
        mkdirSync(join(git, d));
      }

      mkdirSync(join(git, "modules", "sub"), { recursive: true });
      writeFileSync(join(git, "modules", "sub", "HEAD"), "ref: refs/heads/main\n");

      const removed = removePlaceholders([dir], before).map((p) => p.slice(dir.length + 1).replace(/\\/g, "/"));

      expect(removed.sort()).toEqual(
        [
          ".git/NOTES_MERGE_WORKTREE",
          ".git/branches",
          ".git/commondir",
          ".git/config.worktree",
          ".git/glab-cli",
          ".git/lfs",
          ".git/worktrees",
        ].sort(),
      );

      expect(existsSync(join(git, "remotes"))).toBe(true); // empty, but it was there before
      expect(readFileSync(join(git, "modules", "sub", "HEAD"), "utf8")).toMatch(/main/); // a submodule
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves a commondir that points somewhere else (the git guard deals with that)", async () => {
    const { mkdtempSync, existsSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { removePlaceholders } = await import("../src/sandbox/claude");
    const dir = mkdtempSync(join(tmpdir(), "mfox-ph-"));

    try {
      mkdirSync(join(dir, ".git"));
      writeFileSync(join(dir, ".git", "commondir"), "..");
      expect(removePlaceholders([dir], new Set())).toEqual([]);
      expect(existsSync(join(dir, ".git", "commondir"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Claude model list", () => {
  it("lists the models Claude Code offers this account, aliases as the model they stand for", async () => {
    supportedModels = async () => [
      { value: "default" },
      { value: "sonnet", resolvedModel: "claude-sonnet-5-5" },
      { value: "claude-fable-5-2" },
      { value: "opus", resolvedModel: "claude-opus-5-5" },
      { value: "claude-opus-5-5" },
    ];

    expect(await claudeAdapter.listModels!({ type: "claude", apiKey: "sk-ant-api-list-1" })).toEqual([
      "claude-sonnet-5-5",
      "claude-fable-5-2",
      "claude-opus-5-5",
    ]);
  });

  it("keeps the configured list first and falls back to it when Claude Code cannot answer", async () => {
    supportedModels = async () => [{ value: "claude-haiku-5-5" }];

    expect(
      await claudeAdapter.listModels!({ type: "claude", apiKey: "sk-ant-api-list-2", models: ["claude-x"] }),
    ).toEqual(["claude-x", "claude-haiku-5-5"]);

    supportedModels = async () => {
      throw new Error("not signed in");
    };

    expect(
      await claudeAdapter.listModels!({ type: "claude", apiKey: "sk-ant-api-list-3", models: ["claude-x"] }),
    ).toEqual(["claude-x"]);
  });
});

describe("Claude progress in the transcript", () => {
  afterEach(() => {
    replay = [];
  });

  async function play(messages: unknown[]) {
    const events: any[]     = [];
    const notices: string[] = [];

    env = tempEnv();

    // Claude Code ends every turn with a result; a stream that just stops is a crash.
    replay = [...messages, { type: "result", subtype: "success", result: "", usage: {} }];
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "token-for-tests-0001");

    const session = await claudeAdapter.createSession({
      agentName:         "coder",
      providerName:      "claude",
      def:               { type: "claude" } as ProviderContext["def"],
      cwd:               env.project,
      projectTrusted:    false,
      systemPrompt:      "",
      mcpServers:        {},
      tools:             [],
      permissions:       "yolo",
      toolPolicy:        {},
      maxTurns:          5,
      bash:              { timeoutMs: 5000 },
      requestPermission: async () => true,
      checkWrite:        () => ({ ok: true }),
      emit:              (e) => events.push(e),
      notice:            (m) => notices.push(m),
    });

    await session.send("hi");
    await session.close();

    return { events, notices, options: claudeQueries.at(-1)!.options };
  }

  const delta = (d: object) => ({
    type:               "stream_event",
    parent_tool_use_id: null,
    event:              { type: "content_block_delta", delta: d },
  });

  it("asks Claude Code for thinking summaries and shows them, skipping empty thinking", async () => {
    const { events, options } = await play([
      delta({ type: "thinking_delta", thinking: "" }),
      delta({ type: "thinking_delta", thinking: "Check divisors." }),
      delta({ type: "text_delta", text: "Prime." }),
    ]);

    expect(options.extraArgs).toEqual({ "thinking-display": "summarized" });
    expect(events.filter((e) => e.type === "thinking").map((e) => e.text)).toEqual(["Check divisors."]);
    expect(events.filter((e) => e.type === "text").map((e) => e.text)).toEqual(["Prime."]);
  });

  it("answers /context with Claude Code's own figures and MCP server states", async () => {
    env = tempEnv();
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "token-for-tests-0001");

    // Answers once there is a message, and stays open after the turn, as the real one does.
    replay = (async function* () {
      await new Promise((r) => setTimeout(r, 50));
      yield { type: "result", subtype: "success", result: "", usage: {} };
      await new Promise(() => undefined);
    })() as never;

    contextUsage = {
      categories: [
        { name: "System prompt", tokens: 3000, kind: "used" },
        { name: "MCP tools", tokens: 700, kind: "used" },
        { name: "MCP tools (deferred)", tokens: 9000, kind: "deferred" },
        { name: "Free space", tokens: 150_000, kind: "free" },
        { name: "Autocompact buffer", tokens: 33_000, kind: "buffer" },
      ],
      totalTokens:          3700,
      maxTokens:            200_000,
      isAutoCompactEnabled: true,
      autoCompactThreshold: 160_000,
      memoryFiles:          [{ path: "AGENTS.md", type: "Project", tokens: 400 }],
      agents:               [],
      mcpTools: [
        { name: "a", serverName: "my_docs", tokens: 700, isLoaded: true },
        { name: "b", serverName: "my_docs", tokens: 9000, isLoaded: false },
      ],
    };

    mcpServers = [
      { name: "my docs", status: "connected", tools: [{ name: "a" }, { name: "b" }] },
      { name: "gh", status: "failed", error: "no token" },
    ];

    const session = await claudeAdapter.createSession({
      agentName:         "coder",
      providerName:      "claude",
      def:               { type: "claude" } as ProviderContext["def"],
      cwd:               env.project,
      projectTrusted:    false,
      systemPrompt:      "",
      mcpServers:        { "my docs": { command: "node" } } as ProviderContext["mcpServers"],
      tools:             [],
      permissions:       "yolo",
      toolPolicy:        {},
      maxTurns:          5,
      bash:              { timeoutMs: 5000 },
      requestPermission: async () => true,
      checkWrite:        () => ({ ok: true }),
      emit:              () => undefined,
    });

    // No message yet: Claude Code is started for it, and the first message uses that same process.
    const info = await session.contextInfo!();

    expect(claudeQueries).toHaveLength(1);
    await session.send("hi");
    expect(claudeQueries).toHaveLength(1);
    expect(await session.contextInfo!()).toEqual(info);

    await session.close();
    expect(info).toMatchObject({ total: 3700, window: 200_000, compactsAt: 160_000, buffer: 33_000 });
    expect(info.parts.map((p) => p.label)).toEqual(["System prompt", "MCP tools"]);
    expect(info.deferred).toEqual([{ label: "MCP tools (deferred)", tokens: 9000 }]);

    expect(info.mcp).toEqual([
      { name: "my docs", status: "connected", tools: 2, loaded: 1, tokens: 700, error: undefined },
      { name: "gh", status: "failed", tools: undefined, loaded: undefined, tokens: undefined, error: "no token" },
    ]);

    expect(info.lists![0]).toEqual({ title: "Memory files", items: [{ name: "AGENTS.md", tokens: 400 }] });
  });

  it("shows retries, compaction, warnings, fallbacks and subagents", async () => {
    const sys = (o: object) => ({ type: "system", session_id: "s1", ...o });

    const { notices, events } = await play([
      sys({ subtype: "api_retry", attempt: 1, max_retries: 10, retry_delay_ms: 2000, error_status: 529 }),
      sys({ subtype: "status", status: "compacting" }),
      sys({
        subtype:          "compact_boundary",
        compact_metadata: { trigger: "auto", pre_tokens: 150000, post_tokens: 20000 },
      }),
      sys({ subtype: "informational", level: "warning", content: "Usage limit at 90%" }),
      sys({ subtype: "informational", level: "info", content: "quiet" }),
      sys({ subtype: "model_refusal_fallback", original_model: "a", fallback_model: "b", content: "Switched to b" }),
      sys({ subtype: "task_started", task_id: "t1", description: "Explore the repo" }),
      sys({ subtype: "task_progress", task_id: "t1", description: "Explore the repo", summary: "Reading src" }),
      sys({ subtype: "task_notification", task_id: "t1", status: "completed", summary: "Found it" }),
      sys({ subtype: "task_started", task_id: "t2", description: "hidden", skip_transcript: true }),
      {
        type:                 "tool_progress",
        tool_use_id:          "x",
        tool_name:            "Bash",
        parent_tool_use_id:   null,
        elapsed_time_seconds: 12,
      },
    ]);

    // Warnings always show; the rest are progress notes the user can hide.
    expect(notices).toEqual(["⚠ Usage limit at 90%", "Switched to b"]);

    expect(events.filter((e) => e.type === "progress").map((e) => e.text)).toEqual([
      "↻ Claude API error 529, retrying in 2s (attempt 1/10)",
      "Context compacted (auto): 150000 → 20000 tokens",
      "⤷ Subagent started: Explore the repo",
      "⤶ Subagent completed: Found it",
    ]);

    const details = events.filter((e) => e.type === "status").map((e) => e.detail);

    expect(details).toContain("compacting context");
    expect(details).toContain("subagent: Reading src");
    expect(details).toContain("Bash · 12s");
  });
});
