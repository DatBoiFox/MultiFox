import { z } from "zod";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderAdapter, ProviderContext, ProviderSession } from "./provider";
import type { McpServerDef, ProviderDef } from "../config/schema";
import { resolveMcpCommands } from "../mcp/client";
import { expandSecret } from "../config/secrets";
import { runPortable, toJsonSchema } from "./portable";
import { estimateTokens } from "../core/tokens";
import { defaultSecretStore, storedCopilotToken } from "../auth";
import { decide, denyReason, pathFromInput, HARNESS_TOOLS } from "./policy";
import { guardAccess } from "./access";
import { copilotKeeps, envOptions, scrubbedEnv, type BashSettings } from "../core/env";
import type { PortableTool } from "../core/types";
import type { McpContext, SessionContext } from "../core/context-report";
import type { SandboxAgentHost } from "../sandbox/claude";
import { copilotHostView, copilotRuntimeCommand, guestCopilotMcp, killRuntimeArgv } from "../sandbox/copilot";

type SDK = typeof import("@github/copilot-sdk");
type CopilotClient = import("@github/copilot-sdk").CopilotClient;
type CopilotSession = import("@github/copilot-sdk").CopilotSession;

interface SharedClient {
  sdk: SDK;
  client: CopilotClient;

  /** Sandbox mode: the guest the runtime was started in, and its pid file there. */
  sandbox?: { host: SandboxAgentHost; guest: object; pidFile: string };
}

/**
 * One Copilot runtime per place it runs: one on the host for the MultiFox process, and one per
 * project sandbox. Each agent gets its own session on it.
 */
const clients = new Map<string, Promise<SharedClient>>();

/**
 * Which runtime a caller gets: one per place it runs and per set of credentials. A new /login
 * token, a provider with its own key or different secret settings start a runtime of their own
 * instead of reusing the first caller's.
 */
function clientKey(
  token: string | undefined,
  def: ProviderDef,
  bash?: Pick<BashSettings, "passSecrets" | "env">,
  sandbox?: SandboxAgentHost,
): string {
  const where = sandbox ? `sandbox:${sandbox.name}` : "host";

  const who = createHash("sha256")
    .update(
      JSON.stringify([
        token ?? "",
        !!bash?.passSecrets,
        [...(bash?.env?.allow ?? [])].sort(),
        sandbox ? "" : String(def.options?.cliPath ?? ""),
      ]),
    )
    .digest("hex")
    .slice(0, 16);

  return `${where}:${who}`;
}

/** Explicit key > /login token > env tokens. Undefined: the runtime's own logged-in user (host only). */
async function copilotToken(def: ProviderDef): Promise<string | undefined> {
  return (
    expandSecret(def.apiKey) ||
    (await storedCopilotToken(defaultSecretStore())) ||
    process.env.COPILOT_GITHUB_TOKEN ||
    process.env.GH_TOKEN ||
    process.env.GITHUB_TOKEN ||
    undefined
  );
}

/**
 * The runtime is shared, so it is started with the environment of whoever needs it first: credentials
 * are scrubbed unless that caller has bash.passSecrets on. The GitHub token goes in separately.
 *
 * In sandbox mode the runtime runs in the project's sandbox: the SDK spawns `sbx exec -i … <guest
 * runtime>`, and only the token and allowed names cross into the guest.
 */
async function getClient(
  def: ProviderDef,
  bash?: Pick<BashSettings, "passSecrets" | "env">,
  sandbox?: SandboxAgentHost,
): Promise<SharedClient> {
  const token = await copilotToken(def);

  // Nothing is awaited from here until the entry is set, so two callers never start two runtimes.
  const key      = clientKey(token, def, bash, sandbox);
  const existing = clients.get(key);

  if (existing) {
    return existing.then((c) => {
      // A sandbox that was restarted or rebuilt has a new guest: the old runtime went with it.
      if (c.sandbox && sandbox && c.sandbox.guest !== sandbox.guest()) {
        if (clients.get(key) === existing) {
          clients.delete(key);
          void stopClient(c, false);
        }

        return getClient(def, bash, sandbox);
      }

      return c;
    });
  }

  const p = (async (): Promise<SharedClient> => {
    const sdk = await import("@github/copilot-sdk");

    if (sandbox) {
      if (!token) {
        throw new Error(
          "Copilot in the sandbox needs a GitHub token: run /login copilot and pick “Paste a fine-grained token” (or set COPILOT_GITHUB_TOKEN), then start the agent again. A Copilot CLI or GitHub CLI login stays on this machine and cannot be passed into the sandbox.",
        );
      }

      const guest = sandbox.guest();
      const cmd   = copilotRuntimeCommand(sandbox, bash?.env?.allow);

      const client = new sdk.CopilotClient({
        gitHubToken: token,

        // The environment of the host-side `sbx`/`docker` process: only names given with `-e` enter the guest.
        env: Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined)) as Record<
          string,
          string
        >,
        connection: sdk.RuntimeConnection.forStdio({ path: cmd.path, args: cmd.args }),
      } as ConstructorParameters<SDK["CopilotClient"]>[0]);

      await client.start().catch(async (e) => {
        await killGuestRuntime(sandbox, cmd.pidFile);

        throw withHint(e);
      });

      return { sdk, client, sandbox: { host: sandbox, guest: guest!, pidFile: cmd.pidFile } };
    }

    const cliPath = def.options?.cliPath ? String(def.options.cliPath) : undefined;

    const client = new sdk.CopilotClient({
      ...(token ? { gitHubToken: token } : {}),
      env: scrubbedEnv({ ...envOptions(bash), keep: copilotKeeps }),
      ...(cliPath ? { connection: sdk.RuntimeConnection.forStdio({ path: cliPath }) } : {}),
    } as ConstructorParameters<SDK["CopilotClient"]>[0]);

    await client.start().catch((e) => {
      throw withHint(e);
    });

    return { sdk, client };
  })();

  clients.set(key, p);

  p.catch(() => {
    if (clients.get(key) === p) {
      clients.delete(key);
    }
  });

  return p;
}

/** End a runtime inside the sandbox through its pid file (killing the host-side `sbx exec` does not). */
async function killGuestRuntime(host: SandboxAgentHost, pidFile: string): Promise<void> {
  await host.exec(killRuntimeArgv(pidFile), { timeoutMs: 15_000 }).catch(() => undefined);
}

/** Stop a runtime. `guestAlive` false: its sandbox was restarted, so its pid means nothing now. */
async function stopClient(c: SharedClient, guestAlive = true): Promise<void> {
  try {
    await c.client.stop();
  } catch {
    // runtime already gone
  }

  if (c.sandbox && guestAlive) {
    await killGuestRuntime(c.sandbox.host, c.sandbox.pidFile);
  }
}

/** Add a next step to the SDK's terse auth errors. */
function withHint(err: unknown): Error {
  const msg = (err as Error)?.message ?? String(err);

  if (/OAuth token|HMAC|auth|401|403/i.test(msg)) {
    return new Error(
      `${msg}
Copilot needs a GitHub sign-in: run /login copilot (Copilot CLI or GitHub CLI login, or a fine-grained token with the Copilot Requests permission), or set COPILOT_GITHUB_TOKEN.`,
    );
  }

  return err instanceof Error ? err : new Error(msg);
}

function toCopilotMcp(servers: Record<string, McpServerDef>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(servers).map(([name, def]) => [
      name,
      "command" in def
        ? { type: "local", command: def.command, args: def.args ?? [], env: def.env, tools: ["*"] }
        : { type: def.type, url: def.url, headers: def.headers, tools: ["*"] },
    ]),
  );
}

/** Map a Copilot permission request onto a tool name our policy understands. */
function permissionToolName(req: Record<string, unknown>): string {
  const kind = String(req.kind ?? "");

  if (kind === "shell") {
    return "bash";
  }

  if (kind === "write") {
    return "write";
  }

  if (kind === "read") {
    return "read";
  }

  if (kind === "mcp") {
    return `mcp__${String(req.serverName ?? "mcp")}__${String(req.toolName ?? "tool")}`;
  }

  if (kind === "url") {
    return "webfetch";
  }

  return String(req.toolName ?? kind ?? "tool");
}

/**
 * A custom tool's handler with MultiFox's policy in front of it, the same checks every provider
 * applies: the agent's and mode's deny lists (harness tools included), the permission level, and
 * where the call reaches (working folders, protected and read-only folders). Harness tools
 * (messaging, tasks) are otherwise always allowed. `turnSignal` gives the signal of the current turn,
 * which stops the tool when the user interrupts.
 */
export function gatedHandler(
  ctx: ProviderContext,
  t: PortableTool,
  turnSignal?: () => AbortSignal,
): (args: unknown) => Promise<string> {
  return async (args: unknown) => {
    // Taken now: after a long approval the session may already be in its next turn.
    const signal  = turnSignal?.();
    const verdict = decide(t.name, ctx.permissions, ctx.toolPolicy, args);

    const guarded = HARNESS_TOOLS.has(t.name)
      ? { verdict, message: undefined }
      : guardAccess(t.name, args, verdict, {
          cwd:            ctx.cwd,
          permissions:    ctx.permissions,
          protectedRoots: ctx.protectedRoots,
          customTools:    ctx.toolPolicy.customTools,
        });

    if (guarded.verdict === "deny") {
      return `${guarded.message ?? denyReason(t.name, ctx.toolPolicy, ctx.modeName)}. Try a different approach.`;
    }

    if (guarded.verdict === "ask" && !(await ctx.requestPermission(t.name, args))) {
      return "The user denied this tool call. Try a different approach or ask the user.";
    }

    return (await runPortable(t, args, signal)).output;
  };
}

/**
 * GitHub Copilot adapter on top of @github/copilot-sdk. Copilot brings its own tools
 * (shell, file edits, MCP); harness tools are added as custom tools.
 */
/**
 * What the Copilot CLI may pick up from the repository on its own. Repo hooks (`.github/hooks/`)
 * run commands and discovered config can add MCP servers. Neither is covered by the trust hash,
 * so both stay off even in trusted projects. The repository's instruction files (AGENTS.md,
 * `.github/copilot-instructions.md` and the like) load only for trusted projects too, as with
 * Claude's project settings.
 */
export function copilotRepoOptions(trusted: boolean | undefined) {
  return {
    enableFileHooks:                    false,
    enableConfigDiscovery:              false,
    skipCustomInstructions:             !trusted,
    enableOnDemandInstructionDiscovery: !!trusted,
  };
}

/** A runtime event; its `data` differs per type and the SDK does not type most of them. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type CopilotEvent = { type: string; agentId?: string; data: Record<string, any> };

class CopilotAgentSession implements ProviderSession {
  private session?: CopilotSession;

  /** The runtime the session lives on; a different one means the session is gone. */
  private client?: CopilotClient;
  private unsubscribe?: () => void;
  private turnDone?: { resolve: () => void; reject: (e: Error) => void };

  /** Stops MultiFox's own tools (shell, scripts, waiting for a helper) when the turn is interrupted. */
  private abort = new AbortController();
  private lastText = "";

  /** Deltas arrived for the current message, so its final text is already on screen. */
  private streamed = false;

  /**
   * Reasoning shown this turn. Copilot repeats a block up to three times (deltas, inside the
   * finished message, then whole), in no fixed order, so a whole block already shown is skipped.
   */
  private shownReasoning = "";
  private toolNames = new Map<string, string>();

  /** The runtime's latest context figures and MCP server states, for /context. */
  private usage?: Record<string, number | undefined>;
  private mcpStates = new Map<string, McpContext>();
  private opening?: Promise<CopilotSession>;

  constructor(
    private ctx: ProviderContext,
    private def: ProviderDef,
  ) {}

  /** Session options; in sandbox mode with guest paths for the folders and local MCP servers. */
  private sessionConfig(sdk: SDK): import("@github/copilot-sdk").SessionConfig {
    const { ctx } = this;
    const box     = ctx.sandbox;
    let cwd       = ctx.cwd;
    let extra     = [...(ctx.protectedRoots?.extra ?? [])];
    let mcp       = toCopilotMcp(ctx.mcpServers);

    if (!box) {
      // On the host each stdio command is resolved on PATH first (see resolveMcpCommands).
      const resolved = resolveMcpCommands(ctx.mcpServers, ctx.cwd);

      if (resolved.missing.length) {
        ctx.notice?.(`⚠ MCP servers left out: ${resolved.missing.join("; ")}`);
      }

      mcp = toCopilotMcp(resolved.servers);
    }

    if (box) {
      const g = box.toGuest(ctx.cwd);

      if (!g) {
        throw new Error(`${ctx.cwd} is not a folder of the sandbox ${box.name}`);
      }

      const missing = extra.filter((d) => !box.toGuest(d));

      if (missing.length) {
        ctx.notice?.(`⚠ Not available inside the sandbox ${box.name}, left out: ${missing.join(", ")}`);
      }

      cwd   = g;
      extra = extra.map((d) => box.toGuest(d)).filter((d): d is string => !!d);
      mcp   = guestCopilotMcp(mcp, (p) => box.toGuest(p));
    }

    return {
      model:            ctx.model ?? this.def.defaultModel,
      workingDirectory: cwd,
      ...(extra.length ? { additionalDirectories: extra } : {}),
      systemMessage: { mode: "append", content: ctx.systemPrompt },

      // Without it the runtime sends only the finished message, no deltas.
      streaming:  true,
      mcpServers: mcp as never,
      ...copilotRepoOptions(ctx.projectTrusted),
      tools: ctx.tools.map((t) =>
        sdk.defineTool(t.name, {
          description: t.description,
          parameters:  z.object(t.shape),

          // The SDK's own permission prompt is skipped for all of them; custom tools (YAML shell,
          // scripts) go through MultiFox's policy in gatedHandler instead.
          skipPermission: true,

          // Newer Copilot runtimes have built-ins with the same names and fail the whole turn on a clash, so this replaces them.
          overridesBuiltInTool: true,
          handler:              gatedHandler(ctx, t, () => this.abort.signal),
        }),
      ),
      onPermissionRequest: async (request) => {
        const raw = request as unknown as Record<string, unknown>;

        // In the sandbox Copilot names guest paths; every check here works on host paths.
        const req  = box ? copilotHostView(raw, (p) => box.hostPath(p)) : raw;
        const name = permissionToolName(req);

        const guarded = guardAccess(name, req, decide(name, ctx.permissions, ctx.toolPolicy, req), {
          cwd:            ctx.cwd,
          permissions:    ctx.permissions,
          protectedRoots: ctx.protectedRoots,
          customTools:    ctx.toolPolicy.customTools,
        });

        const verdict = guarded.verdict;

        if (verdict === "deny") {
          return {
            kind:     "reject",
            feedback: guarded.message ?? denyReason(name, ctx.toolPolicy, ctx.modeName),
          } as never;
        }

        if (name === "write") {
          const p    = pathFromInput(req) ?? (typeof req.fileName === "string" ? req.fileName : undefined);
          const lock = p ? ctx.checkWrite(p) : { ok: true };

          if (!lock.ok) {
            return { kind: "reject", feedback: `File is locked by agent '${lock.holder}'` } as never;
          }
        }

        if (verdict === "ask" && !(await ctx.requestPermission(name, req))) {
          return { kind: "reject", feedback: "The user denied this tool call." } as never;
        }

        return { kind: "approve-once" } as never;
      },
    } as import("@github/copilot-sdk").SessionConfig;
  }

  /** The session, opened when there is none. Callers at the same moment share one attempt. */
  private ensure(): Promise<CopilotSession> {
    this.opening ??= this.open().finally(() => (this.opening = undefined));

    return this.opening;
  }

  private async open(): Promise<CopilotSession> {
    const { ctx } = this;
    const shared  = await getClient(this.def, ctx.bash, ctx.sandbox);

    if (this.session && this.client === shared.client) {
      return this.session;
    }

    // The runtime was replaced (the sandbox restarted or was rebuilt): pick the conversation up
    // again from the runtime's session store when it is still there.
    const previous = this.session?.sessionId;

    if (this.session) {
      this.unsubscribe?.();
      this.unsubscribe = undefined;
      this.session     = undefined;
    }

    const { sdk, client } = shared;
    const config          = this.sessionConfig(sdk);

    const session = previous
      ? await client.resumeSession(previous, config).catch(() => client.createSession(config))
      : await client.createSession(config);

    this.client      = client;
    this.unsubscribe = session.on((event) => this.handle(event as CopilotEvent));
    this.session     = session;

    return session;
  }

  private handle(event: CopilotEvent): void {
    const { ctx } = this;
    const d       = event.data ?? {};

    switch (event.type) {
      case "assistant.turn_start":
        ctx.emit({ type: "status", state: "thinking" });
        break;
      case "assistant.message_delta":
        if (!d.parentToolCallId && d.deltaContent) {
          this.streamed = true;
          ctx.emit({ type: "text", text: d.deltaContent, delta: true });
        }

        break;
      case "assistant.reasoning_delta":
        if (!d.parentToolCallId && d.deltaContent) {
          this.shownReasoning += d.deltaContent;
          ctx.emit({ type: "thinking", text: d.deltaContent });
        }

        break;
      case "assistant.reasoning":
        if (!d.parentToolCallId) {
          this.showReasoning(d.content);
        }

        break;
      case "assistant.intent":
        if (d.intent) {
          ctx.emit({ type: "status", state: "thinking", detail: d.intent });
        }

        break;
      case "tool.execution_progress":
        if (d.progressMessage) {
          ctx.emit({ type: "status", state: "tool", detail: d.progressMessage });
        }

        break;
      case "session.warning":
        if (d.message) {
          ctx.notice?.(`⚠ ${d.message}`);
        }

        break;
      case "session.info":
        // model_unavailable comes with session.model_change, which says it more plainly.
        if (d.message && d.infoType !== "model_unavailable") {
          ctx.emit({ type: "progress", text: d.message });
        }

        break;
      case "session.compaction_start":
        ctx.emit({ type: "status", state: "thinking", detail: "compacting context" });
        break;
      case "session.compaction_complete":
        if (d.error || d.failureReason) {
          ctx.notice?.(`⚠ Compacting the context failed: ${d.error ?? d.failureReason}`);
        } else {
          ctx.emit({ type: "progress", text: "Context compacted" });
        }

        break;
      case "subagent.started":
        ctx.emit({
          type: "progress",
          text: `⤷ Subagent ${d.agentDisplayName ?? d.agentName} started${d.agentDescription ? `: ${d.agentDescription}` : ""}`,
        });

        break;
      case "subagent.completed":
        ctx.emit({
          type: "progress",
          text: `⤶ Subagent ${d.agentDisplayName ?? d.agentName} ${d.cancelled ? "cancelled" : "finished"}`,
        });

        break;
      case "subagent.failed":
        ctx.notice?.(`⚠ Subagent ${d.agentDisplayName ?? d.agentName} failed: ${d.error}`);
        break;
      case "model.call_failure":
        // Otherwise a failed call that the runtime retries looks like a silent pause.
        ctx.notice?.(`⚠ Model call failed${d.errorMessage ? `: ${d.errorMessage}` : ""}`);
        break;
      case "assistant.message":
        if (!d.parentToolCallId && d.content) {
          this.lastText = d.content;

          this.showReasoning(d.reasoningText);

          // A runtime that did not stream this message: show it whole.
          if (!this.streamed) {
            ctx.emit({ type: "text", text: d.content });
          }
        }

        if (!d.parentToolCallId) {
          this.streamed = false;
        }

        break;
      case "session.model_change":
        // The runtime swaps an unavailable model for its default without failing the turn.
        if (d.cause === "model_unavailable" && d.newModel) {
          ctx.notice?.(
            `⚠ Copilot cannot use ${d.previousModel ?? "the chosen model"} with this sign-in; it is answering with ${d.newModel} instead. Pick another model with /model.`,
          );
        }

        break;
      case "tool.execution_start":
        this.toolNames.set(d.toolCallId, d.toolName);
        ctx.emit({ type: "tool_call", id: d.toolCallId, name: d.toolName, input: d.arguments });
        ctx.emit({ type: "status", state: "tool", detail: d.toolTitle ?? d.toolName });
        break;
      case "tool.execution_complete": {
        const r   = d.result as { content?: string; detailedContent?: string } | undefined;
        const out = d.error ? String(d.error.message ?? d.error) : (r?.content ?? r?.detailedContent ?? "");

        ctx.emit({
          type:    "tool_result",
          id:      d.toolCallId,
          name:    this.toolNames.get(d.toolCallId),
          output:  String(out),
          isError: Boolean(d.error),
        });

        break;
      }
      case "session.usage_info":
        // A subagent has a context of its own.
        if (!event.agentId && typeof d.currentTokens === "number") {
          this.usage = d;
          ctx.emit({ type: "context", tokens: d.currentTokens, window: d.tokenLimit || undefined });
        }

        break;
      case "session.mcp_servers_loaded":
        for (const s of (d.servers ?? []) as McpContext[]) {
          this.mcpStates.set(s.name, { name: s.name, status: s.status, error: s.error });
        }

        break;
      case "session.mcp_server_status_changed":
        this.mcpStates.set(d.serverName, { name: d.serverName, status: d.status, error: d.error });
        break;
      case "assistant.usage":
        ctx.emit({
          type:         "usage",
          inputTokens:  d.inputTokens ?? 0,
          outputTokens: d.outputTokens ?? 0,
          costUsd:      undefined,
        });

        break;
      case "session.error": {
        const err = withHint(new Error(d.message ?? "Copilot session error"));

        ctx.emit({ type: "error", message: err.message });
        this.finish(err);
        break;
      }
      case "session.idle":
        ctx.emit({ type: "turn_done", result: this.lastText });
        this.finish();
        break;
      default:
        break;
    }
  }

  /**
   * Copilot's own breakdown, also before the first message (see attribution). An older runtime
   * without it gives its latest totals, or before the first message only MultiFox's own share.
   */
  async contextInfo(): Promise<SessionContext> {
    const session = await this.ensure();
    const own     = await this.attribution(session);
    const u       = this.usage;

    const parts = own
      ? [
          { label: "System prompt", tokens: own.categories.systemPrompt },
          { label: "Custom instructions", tokens: own.categories.customInstructions },
          { label: "System tools", tokens: own.categories.systemTools },
          { label: "MCP tools", tokens: own.categories.mcpTools },
          { label: "Messages", tokens: own.categories.messages },
        ]
      : u
        ? [
            { label: "System prompt", tokens: u.systemTokens ?? 0 },
            { label: "Tools (built in, MultiFox and MCP)", tokens: u.toolDefinitionsTokens ?? 0 },
            { label: "Messages", tokens: u.conversationTokens ?? 0 },
          ]
        : [
            { label: "MultiFox system prompt", tokens: estimateTokens(this.ctx.systemPrompt) },
            {
              label: "MultiFox tools",
              tokens: this.ctx.tools.reduce(
                (n, t) => n + estimateTokens(t.name + t.description + JSON.stringify(toJsonSchema(t))),
                0,
              ),
            },
          ];

    // MultiFox's tools are part of Copilot's tool list; shown as a server of their own, as with Claude.
    const mine = (own?.entries ?? []).filter(
      (e) => e.kind === "toolDefinition" && this.ctx.tools.some((t) => e.id === `toolDefinition:${t.name}`),
    );

    const mcp = await this.mcpInfo(session);

    if (mine.length) {
      mcp.push({
        name:   "multifox (built in)",
        status: "connected",
        tools:  this.ctx.tools.length,
        loaded: mine.length,
        tokens: mine.reduce((n, e) => n + e.tokens, 0),
      });
    }

    const list = (title: string, kind: string) => ({
      title,
      items: (own?.entries ?? []).filter((e) => e.kind === kind).map((e) => ({ name: e.label, tokens: e.tokens })),
    });

    return {
      total:     own?.totalTokens ?? u?.currentTokens ?? parts.reduce((n, p) => n + p.tokens, 0),
      window:    own?.limit ?? u?.tokenLimit,
      estimated: !own && !u,
      parts:     parts.filter((p) => p.tokens > 0),

      // Its own "buffer" is room for the reply; what compaction keeps free follows from the threshold.
      compactsAt: own?.compactionThreshold,
      mcp,
      lists: [list("Copilot skills", "skill"), list("Copilot agents", "subagent"), list("Tools", "toolDefinition")],
      note:
        own || u
          ? undefined
          : "Only MultiFox's part so far: Copilot reports its own prompt and tools after the first message",
    };
  }

  /**
   * The runtime's per-source breakdown; undefined when it is too old to know the call. Before the
   * first message the runtime has not built its prompt and tool list yet, so it is asked to: that
   * sends nothing to the model.
   */
  private async attribution(session: CopilotSession) {
    try {
      const { metadata, tools } = session.rpc;
      const known               = (await metadata.getContextAttribution()).contextAttribution;

      if (known || this.turnDone) {
        return known ?? undefined;
      }

      await tools.initializeAndValidate();

      // Give the MCP servers a moment to connect, then count again with the tools they brought.
      const pending = async () => (await session.rpc.mcp.list()).servers.some((s) => s.status === "pending");
      let waited    = false;

      for (let i = 0; i < 10 && (await pending()); i++) {
        waited = true;

        await new Promise((r) => setTimeout(r, 300));
      }

      if (waited && !this.turnDone) {
        await tools.initializeAndValidate();
      }

      return (await metadata.getContextAttribution()).contextAttribution ?? undefined;
    } catch {
      return undefined;
    }
  }

  /** The session's MCP servers with what their tools cost; from the runtime's events when it cannot be asked. */
  private async mcpInfo(session: CopilotSession): Promise<McpContext[]> {
    const states = new Map(this.mcpStates);
    const plain = (name: string) => name.replace(/[^a-zA-Z0-9_-]/g, "_");
    let costs: Array<{ serverName: string; totalTokens: number; tools: Array<{ deferred: boolean }> }> = [];

    try {
      const { mcp } = session.rpc;

      for (const s of (await mcp.list()).servers) {
        states.set(s.name, { name: s.name, status: s.status, error: s.error });
      }

      costs = (await mcp.getToolTokenBreakdown()).servers;
    } catch {
      // an older runtime: the states from its events have to do
    }

    for (const name of Object.keys(this.ctx.mcpServers)) {
      if (!states.has(name)) {
        states.set(name, { name, status: "unknown" });
      }
    }

    return [...states.values()].map((s) => {
      const cost = costs.find((c) => plain(c.serverName) === plain(s.name));

      return cost
        ? {
            ...s,
            tools:  cost.tools.length,
            loaded: cost.tools.filter((t) => !t.deferred).length,
            tokens: cost.totalTokens,
          }
        : s;
    });
  }

  private showReasoning(text: unknown): void {
    if (typeof text !== "string" || !text.trim() || this.shownReasoning.includes(text)) {
      return;
    }

    this.shownReasoning += text;
    this.ctx.emit({ type: "thinking", text });
  }

  private finish(err?: Error): void {
    const t = this.turnDone;

    this.turnDone = undefined;

    if (!t) {
      return;
    }

    if (err) {
      t.reject(err);
    } else {
      t.resolve();
    }
  }

  async send(prompt: string): Promise<void> {
    const session = await this.ensure().catch((e) => {
      throw withHint(e);
    });

    this.lastText       = "";
    this.streamed       = false;
    this.shownReasoning = "";
    this.abort          = new AbortController();

    const done = new Promise<void>((resolve, reject) => (this.turnDone = { resolve, reject }));

    await session.send({ prompt });
    await done;
  }

  async setModel(model: string): Promise<void> {
    this.ctx.model = model;

    await this.session?.setModel(model);
  }

  async interrupt(): Promise<void> {
    this.abort.abort();

    await this.session?.abort().catch(() => undefined);
  }

  async close(): Promise<void> {
    this.abort.abort();
    this.unsubscribe?.();

    await this.session?.disconnect().catch(() => undefined);

    this.finish();
  }
}

export const copilotAdapter: ProviderAdapter = {
  type: "copilot",
  async createSession(ctx) {
    return new CopilotAgentSession(ctx, ctx.def);
  },
  async listModels(def) {
    const { client } = await getClient(def);
    const models     = await client.listModels();

    return (models as Array<{ id: string }>).map((m) => m.id);
  },
  async test(def, model) {
    const { client } = await getClient(def);

    // A connection check, not an agent: no tools, no repository instructions, an empty folder.
    const empty = mkdtempSync(join(tmpdir(), "multifox-copilot-test-"));

    const session = await client
      .createSession({
        model:            model ?? def.defaultModel,
        workingDirectory: empty,
        ...copilotRepoOptions(false),
        onPermissionRequest: async () => ({ kind: "reject", feedback: "This is only a connection test." }) as never,
      } as never)
      .catch((e) => {
        rmSync(empty, { recursive: true, force: true });

        throw withHint(e);
      });

    try {
      const reply = await session.sendAndWait({ prompt: "Reply with exactly: fox ok" }, 60_000);

      return `GitHub Copilot SDK OK: ${(reply?.data as { content?: string } | undefined)?.content?.trim() ?? "(no reply)"}`;
    } catch (e) {
      throw withHint(e);
    } finally {
      await session.disconnect().catch(() => undefined);

      rmSync(empty, { recursive: true, force: true });
    }
  },
};

/** Stop every Copilot runtime this process started (on the host and in sandboxes). */
export async function shutdownCopilot(): Promise<void> {
  const all = [...clients.values()];

  clients.clear();

  await Promise.all(
    all.map((p) =>
      p.then(
        (c) => stopClient(c),
        () => undefined,
      ),
    ),
  );
}
