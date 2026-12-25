import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ProviderAdapter, ProviderContext, ProviderSession } from "./provider";
import type { McpServerDef } from "../config/schema";
import type { SessionContext } from "../core/context-report";
import { resolveMcpCommands } from "../mcp/client";
import { runPortable } from "./portable";
import { decide, denyReason, categorize, pathFromInput } from "./policy";
import { guardAccess } from "./access";
import { claudeKeeps, envOptions, scrubbedEnv } from "../core/env";
import type { ProviderDef } from "../config/schema";
import { expandSecret } from "../config/secrets";
import { defaultSecretStore } from "../auth";
import { CLAUDE_TOKEN_REF, isClaudeOauthToken } from "../auth/claude";
import { claudeLogin, hostView, sandboxClaudeSpawner, type ClaudeLogin } from "../sandbox/claude";

type SDK = typeof import("@anthropic-ai/claude-agent-sdk");
type SDKUserMessage = import("@anthropic-ai/claude-agent-sdk").SDKUserMessage;
type SDKMessage = import("@anthropic-ai/claude-agent-sdk").SDKMessage;
type Query = import("@anthropic-ai/claude-agent-sdk").Query;

/**
 * The sign-in a Claude agent uses: the provider's own apiKey, else a token or key saved with
 * /login claude, else (nothing here) Claude Code's own login or the environment. A setup-token
 * token goes in as CLAUDE_CODE_OAUTH_TOKEN, an API key as ANTHROPIC_API_KEY.
 */
export async function claudeCredentials(def: ProviderDef): Promise<Record<string, string>> {
  const value =
    expandSecret(def.apiKey) ||
    (await defaultSecretStore()
      .get(CLAUDE_TOKEN_REF)
      .catch(() => undefined));

  if (!value) {
    return {};
  }

  return isClaudeOauthToken(value) ? { CLAUDE_CODE_OAUTH_TOKEN: value } : { ANTHROPIC_API_KEY: value };
}

/** `env` with the chosen sign-in applied, so an API key from the environment can't shadow a token. */
export function withClaudeCredentials(
  env: Record<string, string>,
  creds: Record<string, string>,
): Record<string, string> {
  const out = { ...env, ...creds };

  if (creds.CLAUDE_CODE_OAUTH_TOKEN) {
    delete out.ANTHROPIC_API_KEY;
    delete out.ANTHROPIC_AUTH_TOKEN;
  }

  return out;
}

/** Minimal push-based async iterable used as the SDK's streaming input. */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiters: Array<(r: IteratorResult<SDKUserMessage>) => void> = [];
  private closed = false;

  push(item: SDKUserMessage): void {
    const w = this.waiters.shift();

    if (w) {
      w({ value: item, done: false });
    } else {
      this.items.push(item);
    }
  }

  close(): void {
    this.closed = true;

    for (const w of this.waiters.splice(0)) {
      w({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const item = this.items.shift();

        if (item) {
          return Promise.resolve({ value: item, done: false });
        }

        if (this.closed) {
          return Promise.resolve({ value: undefined, done: true });
        }

        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

function toClaudeMcp(servers: Record<string, McpServerDef>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(servers).map(([name, def]) => [
      name,
      "command" in def
        ? { type: "stdio", command: def.command, args: def.args ?? [], env: def.env }
        : { type: def.type, url: def.url, headers: def.headers },
    ]),
  );
}

/** Claude Code tool names as `disallowedTools` spells them (the SDK matches case-sensitively). */
const CLAUDE_TOOLS = [
  "Agent",
  "AskUserQuestion",
  "Bash",
  "CronCreate",
  "CronDelete",
  "CronList",
  "Edit",
  "EnterPlanMode",
  "EnterWorktree",
  "ExitPlanMode",
  "ExitWorktree",
  "Glob",
  "Grep",
  "ListMcpResourcesTool",
  "LSP",
  "Monitor",
  "NotebookEdit",
  "PowerShell",
  "Read",
  "ReadMcpResourceTool",
  "RemoteTrigger",
  "ScheduleWakeup",
  "SendMessage",
  "Skill",
  "TaskCreate",
  "TaskGet",
  "TaskList",
  "TaskStop",
  "TaskUpdate",
  "TodoWrite",
  "ToolSearch",
  "WebFetch",
  "WebSearch",
  "Workflow",
  "Write",
];

/**
 * Claude Code tools that are always off: they schedule work that outlives the session or starts
 * remote agents (CronCreate writes `.claude/scheduled_tasks.json`), and MultiFox's checks cannot
 * follow what they run later.
 */
export const CLAUDE_ALWAYS_OFF = ["CronCreate", "CronDelete", "CronList", "RemoteTrigger", "ScheduleWakeup"];

/**
 * An agent's `tools.deny` as Claude tool names. Known names get the SDK's casing, `web` expands to
 * the web tools, and the other categories (read, edit, bash, other) are left to the policy in
 * `canUseTool`. Unknown names (MCP tools and the like) pass through unchanged.
 */
export function claudeDisallowed(
  deny: string[] | undefined,
  known: readonly string[] = CLAUDE_TOOLS,
): string[] | undefined {
  if (!deny?.length) {
    return undefined;
  }

  const out = new Set<string>();

  for (const d of deny) {
    const lower = d.toLowerCase();

    if (["read", "edit", "bash", "other"].includes(lower)) {
      continue;
    }

    if (lower === "web") {
      out.add("WebFetch");
      out.add("WebSearch");

      continue;
    }

    out.add(known.find((k) => k.toLowerCase() === lower) ?? d);
  }

  return out.size ? [...out] : undefined;
}

/**
 * Claude Code's own `permissions.allow` rules (from `~/.claude/settings.json` and, when trusted,
 * the project's) approve a call before `canUseTool` runs, which would skip MultiFox's mode,
 * workspace and protected-path checks. A PreToolUse hook that answers "ask" sends every call
 * through `canUseTool`. Deny rules still win.
 */
export const routeThroughCanUseTool = {
  PreToolUse: [
    {
      hooks: [
        async () => ({
          hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "ask" as const },
        }),
      ],
    },
  ],
};

/**
 * Claude adapter on top of the Claude Agent SDK. One long-lived query() per agent in
 * streaming-input mode, so the conversation and Claude Code's own tools stay warm.
 * Harness tools are exposed as an in-process MCP server named "multifox".
 */
class ClaudeSession implements ProviderSession {
  private input = new InputQueue();
  private q?: Query;

  /** The MCP config file for a host session (see writeMcpFile). */
  private mcpFile?: string;
  private turnDone?: { resolve: () => void; reject: (e: Error) => void };

  /** Stops MultiFox's own tools (shell, scripts, waiting for a helper) when the turn is interrupted. */
  private abort = new AbortController();
  private sessionId = "";
  private toolNames = new Map<string, string>();

  /** Sandbox mode: the login the running CLI got, and its last stderr lines (for errors). */
  private login?: ClaudeLogin;
  private stderrTail: string[] = [];

  constructor(
    private ctx: ProviderContext,
    private sdk: SDK,
    private creds: Record<string, string> = {},
  ) {}

  /** The login passed into the sandbox: a token or key saved in MultiFox first, else the host's login. */
  private sandboxLogin(): ClaudeLogin {
    return Object.keys(this.creds).length ? claudeLogin(this.creds) : claudeLogin();
  }

  /**
   * MCP servers for the CLI. On the host each stdio command is resolved on PATH first (see
   * resolveMcpCommands); in the sandbox the guest's own PATH applies.
   */
  private hostMcp(): Record<string, McpServerDef> {
    if (this.ctx.sandbox) {
      return this.ctx.mcpServers;
    }

    const { servers, missing } = resolveMcpCommands(this.ctx.mcpServers, this.ctx.cwd);

    if (missing.length) {
      this.ctx.notice?.(`⚠ MCP servers left out: ${missing.join("; ")}`);
    }

    return servers;
  }

  /** Options that run the CLI inside the sandbox (sandbox mode only). */
  private sandboxOptions(): Partial<import("@anthropic-ai/claude-agent-sdk").Options> {
    const { ctx } = this;

    if (!ctx.sandbox) {
      return {};
    }

    const login = this.sandboxLogin();

    this.login      = login;
    this.stderrTail = [];

    return {
      spawnClaudeCodeProcess: sandboxClaudeSpawner({
        host: ctx.sandbox,
        login,
        allow: ctx.bash.env?.allow,
        onDropped: (what) =>
          ctx.notice?.(`⚠ Not available inside the sandbox ${ctx.sandbox!.name}, left out: ${what.join(", ")}`),
        onStderr: (line) => {
          if (line.trim()) {
            this.stderrTail = [...this.stderrTail.slice(-4), line.trim()];
          }
        },
      }),

      // Resume the conversation when the CLI is restarted (a refreshed login).
      ...(this.sessionId ? { resume: this.sessionId } : {}),
    };
  }

  /**
   * Sandbox mode: the guest CLI cannot refresh the Claude login it was started with. When the host
   * has a different one now (refreshed, or a new login), start the CLI again with it, keeping the
   * conversation. Between turns only.
   */
  private refreshLogin(): void {
    if (!this.ctx.sandbox || !this.q || !this.login) {
      return;
    }

    const now = this.sandboxLogin();

    if (now.key === this.login.key) {
      return;
    }

    this.input.close();

    try {
      this.q.close?.();
    } catch {
      // already closed
    }

    this.input = new InputQueue();
    this.q     = undefined;
    this.start();
  }

  start(): void {
    const { ctx, sdk } = this;
    const sandboxed    = this.sandboxOptions();

    const harness = sdk.createSdkMcpServer({
      name:    "multifox",
      version: "0.1.0",
      tools: ctx.tools.map((t) =>
        sdk.tool(t.name, t.description, t.shape, async (args) => {
          const res = await runPortable(t, args, this.abort.signal);

          return { content: [{ type: "text", text: res.output }], isError: res.isError };
        }),
      ),
    });

    this.writeMcpFile();

    this.q = sdk.query({
      prompt: this.input,
      options: {
        cwd:          ctx.cwd,
        model:        ctx.model ?? ctx.def.defaultModel,
        systemPrompt: { type: "preset", preset: "claude_code", append: ctx.systemPrompt },
        mcpServers: {
          ...(this.mcpFile ? {} : (toClaudeMcp(this.hostMcp()) as Record<string, never>)),
          multifox: harness,
        },
        includePartialMessages: true,
        maxTurns:               ctx.maxTurns,

        // Project .claude/ settings can define hooks that run commands; load them only for trusted projects.
        settingSources: ctx.projectTrusted ? ["user", "project", "local"] : ["user"],

        // Project settings and .mcp.json come from the trusted project root, never from a worktree
        // or path:<dir> an agent can write to. Untrusted projects get only MultiFox's MCP servers.
        ...(ctx.protectedRoots ? { projectConfigRoot: ctx.protectedRoots.projectRoot } : {}),
        strictMcpConfig: !ctx.projectTrusted,

        // Folders the user added (/add-dir); MultiFox's own checks still decide every call.
        ...(ctx.protectedRoots?.extra?.length ? { additionalDirectories: [...ctx.protectedRoots.extra] } : {}),
        permissionMode:  "default",
        disallowedTools: [...CLAUDE_ALWAYS_OFF, ...(claudeDisallowed(ctx.agentDeny) ?? [])],
        hooks:           routeThroughCanUseTool,
        ...(ctx.effort ? { effort: ctx.effort } : {}),

        // Newer models send empty thinking unless asked for a summary. Only the display changes:
        // whether and how much Claude thinks stays its own (and the model's) default.
        extraArgs: { "thinking-display": "summarized", ...(this.mcpFile ? { "mcp-config": this.mcpFile } : {}) },

        // In the sandbox the guest's own `claude` runs; a host executable path means nothing there.
        pathToClaudeCodeExecutable: ctx.sandbox
          ? undefined
          : ((ctx.def.options?.executable as string | undefined) ?? undefined),
        ...sandboxed,

        // Started again after Claude Code ended: carry on with the same conversation.
        ...(this.sessionId && !ctx.sandbox ? { resume: this.sessionId } : {}),

        // Replaces the inherited environment: Claude's own login stays, other credentials do not
        // reach its Bash tool or MCP servers unless bash.passSecrets is on.
        env: withClaudeCredentials(
          scrubbedEnv({
            ...envOptions(ctx.bash),
            keep:  claudeKeeps(),
            extra: { CLAUDE_AGENT_SDK_CLIENT_APP: "multifox" },
          }),
          this.creds,
        ),
        canUseTool: async (toolName, guestInput) => {
          // In the sandbox Claude names guest paths; every check here works on host paths. The call
          // itself goes back unchanged.
          const input = ctx.sandbox ? hostView(guestInput, (p) => ctx.sandbox!.hostPath(p)) : guestInput;

          const guarded = guardAccess(toolName, input, decide(toolName, ctx.permissions, ctx.toolPolicy, input), {
            cwd:            ctx.cwd,
            permissions:    ctx.permissions,
            protectedRoots: ctx.protectedRoots,
            customTools:    ctx.toolPolicy.customTools,
          });

          const verdict = guarded.verdict;

          if (verdict === "deny") {
            return { behavior: "deny", message: guarded.message ?? denyReason(toolName, ctx.toolPolicy, ctx.modeName) };
          }

          if (categorize(toolName) === "edit") {
            const p    = pathFromInput(input);
            const lock = p ? ctx.checkWrite(p) : { ok: true };

            if (!lock.ok) {
              return {
                behavior: "deny",
                message:  `File is locked by agent '${lock.holder}'. Message them or pick another file.`,
              };
            }
          }

          if (verdict === "ask" && !(await ctx.requestPermission(toolName, input))) {
            return { behavior: "deny", message: "The user denied this tool call." };
          }

          return { behavior: "allow", updatedInput: guestInput };
        },
      },
    });

    void this.pump(this.q);
  }

  private async pump(q: Query): Promise<void> {
    try {
      for await (const msg of q) {
        if (q === this.q) {
          this.handle(msg);
        }
      }

      if (q === this.q) {
        // Claude Code ended without finishing the turn (it crashed or was killed).
        this.ended(this.turnDone ? "Claude Code stopped before the turn finished" : undefined);
      }
    } catch (err) {
      // A query replaced by refreshLogin() ends quietly.
      if (q !== this.q) {
        return;
      }

      const tail = this.ctx.sandbox && this.stderrTail.length ? ` (sandbox: ${this.stderrTail.join(" | ")})` : "";

      this.ended(`${(err as Error).message}${tail}`);
    }
  }

  /**
   * The query is gone: the waiting turn fails with `message`, and the next prompt starts Claude
   * Code again (resuming the conversation) instead of writing to a process that no longer reads.
   */
  private ended(message: string | undefined): void {
    const done = this.turnDone;

    this.turnDone = undefined;
    this.q        = undefined;
    this.input.close();
    this.input = new InputQueue();

    if (message) {
      this.ctx.emit({ type: "error", message });
      done?.reject(new Error(message));
    } else {
      done?.resolve();
    }
  }

  /** Claude Code's own progress notes: retries, compaction, warnings, model fallbacks, subagents. */
  private progress(msg: SDKMessage): void {
    const { ctx } = this;

    // System messages of many subtypes, most of them not in the SDK's types.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const m = msg as { subtype?: string } & Record<string, any>;

    const progress = (text: string) => ctx.emit({ type: "progress", text });

    // Claude Code keeps these out of its own transcript too.
    if (m.skip_transcript) {
      return;
    }

    switch (m.subtype) {
      case "api_retry":
        progress(
          `↻ Claude API ${m.error_status ? `error ${m.error_status}` : "error"}, retrying in ${Math.round((m.retry_delay_ms ?? 0) / 1000)}s (attempt ${m.attempt}/${m.max_retries})`,
        );

        break;
      case "status":
        if (m.status === "compacting") {
          ctx.emit({ type: "status", state: "thinking", detail: "compacting context" });
        }

        if (m.compact_result === "failed") {
          ctx.notice?.(`⚠ Compacting the context failed${m.compact_error ? `: ${m.compact_error}` : ""}`);
        }

        break;
      case "compact_boundary": {
        const c = m.compact_metadata ?? {};

        progress(
          `Context compacted (${c.trigger ?? "auto"}): ${c.pre_tokens ?? "?"}${c.post_tokens ? ` → ${c.post_tokens}` : ""} tokens`,
        );

        break;
      }
      case "informational":
        if (m.level === "warning") {
          ctx.notice?.(`⚠ ${m.content}`);
        } else if (m.level === "notice") {
          progress(m.content);
        }

        break;
      case "model_refusal_fallback":
        ctx.notice?.(m.content || `⚠ ${m.original_model} declined; answering with ${m.fallback_model}`);
        break;
      case "notification":
        if (m.priority === "high" || m.priority === "immediate") {
          ctx.notice?.(m.text);
        }

        break;
      case "task_started":
        progress(`⤷ Subagent started: ${m.description ?? m.task_type ?? m.task_id}`);
        break;
      case "task_progress":
        ctx.emit({
          type:   "status",
          state:  "tool",
          detail: `subagent: ${m.summary ?? m.description}${m.last_tool_name ? ` · ${m.last_tool_name}` : ""}`,
        });

        break;
      case "task_notification":
        progress(`⤶ Subagent ${m.status ?? "finished"}${m.summary ? `: ${m.summary}` : ""}`);
        break;
      default:
        break;
    }
  }

  private handle(msg: SDKMessage): void {
    const { ctx } = this;

    switch (msg.type) {
      case "system":
        if ("session_id" in msg) {
          this.sessionId = msg.session_id;
        }

        this.progress(msg);
        break;
      case "tool_progress":
        if (!msg.parent_tool_use_id && !msg.heartbeat && msg.elapsed_time_seconds >= 5) {
          ctx.emit({
            type:   "status",
            state:  "tool",
            detail: `${msg.tool_name.replace(/^mcp__\w+?__/, "")} · ${Math.round(msg.elapsed_time_seconds)}s`,
          });
        }

        break;
      case "stream_event": {
        if (msg.parent_tool_use_id) {
          break;
        } // subagent chatter: shown via tool results

        const ev = msg.event;

        if (ev.type === "content_block_delta") {
          if (ev.delta.type === "text_delta") {
            ctx.emit({ type: "text", text: ev.delta.text, delta: true });
          } else if (ev.delta.type === "thinking_delta" && ev.delta.thinking) {
            ctx.emit({ type: "thinking", text: ev.delta.thinking });
          }
        } else if (ev.type === "message_start") {
          ctx.emit({ type: "status", state: "thinking" });
        }

        break;
      }
      case "assistant": {
        if (!msg.parent_tool_use_id) {
          const u = msg.message.usage;

          const tokens =
            (u?.input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0);

          if (tokens) {
            ctx.emit({ type: "context", tokens });
          }
        }

        for (const block of msg.message.content) {
          if (block.type === "tool_use") {
            this.toolNames.set(block.id, block.name);

            ctx.emit({
              type:  "tool_call",
              id:    block.id,
              name:  block.name.replace(/^mcp__multifox__/, ""),
              input: block.input,
            });

            ctx.emit({ type: "status", state: "tool", detail: block.name.replace(/^mcp__\w+?__/, "") });
          }
        }

        break;
      }
      case "user": {
        const content = msg.message.content;

        if (typeof content === "string") {
          break;
        }

        for (const block of content) {
          if (block.type !== "tool_result") {
            continue;
          }

          const out =
            typeof block.content === "string"
              ? block.content
              : (block.content ?? []).map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n");

          ctx.emit({
            type:    "tool_result",
            id:      block.tool_use_id,
            name:    this.toolNames.get(block.tool_use_id),
            output:  out,
            isError: Boolean(block.is_error),
          });
        }

        ctx.emit({ type: "status", state: "thinking" });
        break;
      }
      case "result": {
        const u = msg.usage;

        ctx.emit({
          type: "usage",
          inputTokens:
            (u?.input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0),
          outputTokens:     u?.output_tokens ?? 0,
          cacheReadTokens:  u?.cache_read_input_tokens ?? 0,
          cacheWriteTokens: u?.cache_creation_input_tokens ?? 0,
          costUsd:          msg.total_cost_usd,
        });

        // An interrupted turn ends as error_during_execution: the user's doing, not a failure.
        if (msg.subtype !== "success" && !this.abort.signal.aborted) {
          ctx.emit({ type: "error", message: `Claude stopped: ${msg.subtype}` });
        }

        ctx.emit({ type: "turn_done", result: msg.subtype === "success" ? msg.result : undefined });

        const done = this.turnDone;

        this.turnDone = undefined;
        done?.resolve();
        break;
      }
      default:
        break;
    }
  }

  send(prompt: string): Promise<void> {
    try {
      if (!this.q) {
        // First prompt, or Claude Code ended: start it (again), resuming the conversation.
        this.start();
      } else {
        this.refreshLogin();
      }
    } catch (err) {
      return Promise.reject(err as Error);
    }

    this.abort = new AbortController();

    return new Promise((resolve, reject) => {
      this.turnDone = { resolve, reject };

      this.input.push({
        type:               "user",
        message:            { role: "user", content: prompt },
        parent_tool_use_id: null,
        session_id:         this.sessionId,
      } as SDKUserMessage);
    });
  }

  async setModel(model: string): Promise<void> {
    this.ctx.model = model;

    await this.q?.setModel(model);
  }

  async setEffort(effort: ProviderContext["effort"]): Promise<void> {
    await this.q?.applyFlagSettings({ effortLevel: effort ?? null });
  }

  /**
   * Claude Code's own /context figures. It answers only while it runs, so it is started here when
   * no message was sent yet; that costs no tokens, and the first message then uses the same process.
   */
  async contextInfo(): Promise<SessionContext> {
    const fresh = !this.q;

    if (fresh) {
      this.start();
    }

    const q     = this.q!;
    let servers = await q.mcpServerStatus();

    // Just started: give the MCP servers a moment to connect, so their tools are counted.
    for (let i = 0; fresh && i < 10 && servers.some((s) => s.status === "pending"); i++) {
      await new Promise((r) => setTimeout(r, 300));

      servers = await q.mcpServerStatus();
    }

    // "summary" works from the last reply and local estimates: no extra API calls.
    const use = await q.getContextUsage({ detail: "summary" });

    // Tools carry the server's name in the form used in tool names.
    const plain = (name: string) => name.replace(/[^a-zA-Z0-9_-]/g, "_");

    const rows = (kind: string) =>
      use.categories.filter((c) => c.kind === kind && c.tokens > 0).map((c) => ({ label: c.name, tokens: c.tokens }));

    const off = use.isAutoCompactEnabled === false;

    return {
      total:      use.totalTokens,
      window:     use.maxTokens,
      parts:      rows("used"),
      deferred:   rows("deferred"),
      buffer:     rows("buffer").reduce((n, b) => n + b.tokens, 0),
      compactsAt: off ? 0 : use.autoCompactThreshold,
      mcp: servers.map((s) => {
        const tools = use.mcpTools.filter((t) => plain(t.serverName) === plain(s.name));
        const known = tools.length > 0;
        const inUse = tools.filter((t) => t.isLoaded !== false);

        return {
          name:   s.name === "multifox" ? "multifox (built in)" : s.name,
          status: s.status,
          tools:  s.tools?.length ?? (known ? tools.length : undefined),
          loaded: known ? inUse.length : undefined,
          tokens: known ? inUse.reduce((n, t) => n + t.tokens, 0) : undefined,
          error:  s.error,
        };
      }),
      lists: [
        { title: "Memory files", items: use.memoryFiles.map((f) => ({ name: f.path, tokens: f.tokens })) },
        {
          title: "Claude Code skills",
          items: (use.skills?.skillFrontmatter ?? []).map((s) => ({ name: s.name, tokens: s.tokens })),
        },
        { title: "Claude Code agents", items: use.agents.map((a) => ({ name: a.agentType, tokens: a.tokens })) },
      ],
    };
  }

  async interrupt(): Promise<void> {
    this.abort.abort();

    await this.q?.interrupt().catch(() => undefined);
  }

  async close(): Promise<void> {
    this.abort.abort();
    this.input.close();

    try {
      this.q?.close?.();
    } catch {
      // already closed
    }

    this.removeMcpFile();
  }

  /**
   * On the host the configured MCP servers go to Claude Code in an owner-only file, not as JSON on
   * its command line: their env and headers carry expanded secrets, and a command line is visible
   * to every process on the machine. Inside the sandbox the guest needs the JSON (see
   * guestClaudeArgs), so there they stay on the `sbx exec` command line.
   */
  private writeMcpFile(): void {
    this.removeMcpFile();

    const servers = this.ctx.sandbox ? {} : toClaudeMcp(this.hostMcp());

    if (!Object.keys(servers).length) {
      return;
    }

    const dir  = mkdtempSync(join(tmpdir(), "multifox-mcp-"));
    const file = join(dir, "mcp.json");

    writeFileSync(file, JSON.stringify({ mcpServers: servers }), { mode: 0o600 });
    this.mcpFile = file;
  }

  private removeMcpFile(): void {
    if (this.mcpFile) {
      rmSync(dirname(this.mcpFile), { recursive: true, force: true });
      this.mcpFile = undefined;
    }
  }
}

/** Claude Code's model list is asked again after this long (each ask starts Claude Code). */
const MODEL_CACHE_MS = 10 * 60_000;
const modelCache     = new Map<string, { at: number; models: string[] }>();

/**
 * The models this account can use, as Claude Code lists them (`supportedModels()`). Aliases such
 * as `sonnet` are shown as the model they stand for; `default` is left out.
 */
async function claudeCodeModels(def: ProviderDef): Promise<string[]> {
  const sdk   = await import("@anthropic-ai/claude-agent-sdk");
  let release = () => {};
  const held  = new Promise<void>((r) => (release = r));

  // No prompt is ever sent: the session only starts so it can be asked for its models.
  const idle = (async function* () {
    await held;
  })() as AsyncIterable<never>;

  const q = sdk.query({
    prompt: idle,
    options: {
      maxTurns:       1,
      allowedTools:   [],
      settingSources: [],
      env:            withClaudeCredentials(scrubbedEnv({ keep: claudeKeeps() }), await claudeCredentials(def)),
    },
  });

  try {
    const listed = await q.supportedModels();

    const ids = listed
      .map((m) => (m.value.startsWith("claude-") ? m.value : m.resolvedModel))
      .filter((id): id is string => !!id && id.startsWith("claude-"));

    if (!ids.length) {
      throw new Error("Claude Code listed no models");
    }

    return [...new Set([...(def.models ?? []), ...ids])];
  } finally {
    release();
    q.close();
  }
}

export const claudeAdapter: ProviderAdapter = {
  type: "claude",
  async createSession(ctx) {
    const sdk = await import("@anthropic-ai/claude-agent-sdk");

    return new ClaudeSession(ctx, sdk, await claudeCredentials(ctx.def));
  },
  async listModels(def) {
    const key    = JSON.stringify([def.apiKey ?? "", def.models ?? []]);
    const cached = modelCache.get(key);

    if (cached && Date.now() - cached.at < MODEL_CACHE_MS) {
      return cached.models;
    }

    try {
      const models = await claudeCodeModels(def);

      modelCache.set(key, { at: Date.now(), models });

      return models;
    } catch {
      return def.models ?? ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"];
    }
  },
  async test(def, model) {
    const sdk = await import("@anthropic-ai/claude-agent-sdk");
    let text  = "";

    for await (const msg of sdk.query({
      prompt: "Reply with exactly: fox ok",
      options: {
        model:          model ?? def.defaultModel,
        maxTurns:       1,
        allowedTools:   [],
        settingSources: [],
        env:            withClaudeCredentials(scrubbedEnv({ keep: claudeKeeps() }), await claudeCredentials(def)),
      },
    })) {
      if (msg.type === "result") {
        // A failed test is an error (exit code 1 for `multifox provider test`), not "OK: error".
        if (msg.subtype !== "success") {
          throw new Error(`Claude test failed: ${msg.subtype}`);
        }

        text = msg.result;
      }
    }

    if (!text.trim()) {
      throw new Error("Claude test failed: no reply");
    }

    return `Claude Agent SDK OK: ${text.trim()}`;
  },
};
