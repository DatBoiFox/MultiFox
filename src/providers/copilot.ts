import { z } from "zod";
import type { ProviderAdapter, ProviderContext, ProviderSession } from "./provider";
import type { McpServerDef, ProviderDef } from "../config/schema";
import { expandSecret } from "../config/secrets";
import { runPortable } from "./portable";
import { defaultSecretStore, storedCopilotToken } from "../auth";
import { decide, denyReason, pathFromInput, HARNESS_TOOLS } from "./policy";
import { guardAccess } from "./access";
import { copilotKeeps, envOptions, scrubbedEnv, type BashSettings } from "../core/env";
import type { PortableTool } from "../core/types";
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
function getClient(
  def: ProviderDef,
  bash?: Pick<BashSettings, "passSecrets" | "env">,
  sandbox?: SandboxAgentHost,
): Promise<SharedClient> {
  const key      = sandbox ? `sandbox:${sandbox.name}` : "host";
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
    const sdk   = await import("@github/copilot-sdk");
    const token = await copilotToken(def);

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
 * A custom tool's handler with MultiFox's policy in front of it. Harness tools (messaging, tasks)
 * are always allowed; every other portable tool runs code, so it follows the permission level and
 * the mode's restrictions like any other tool call.
 */
export function gatedHandler(ctx: ProviderContext, t: PortableTool): (args: unknown) => Promise<string> {
  return async (args: unknown) => {
    if (!HARNESS_TOOLS.has(t.name)) {
      const verdict = decide(t.name, ctx.permissions, ctx.toolPolicy, args);

      if (verdict === "deny") {
        return `${denyReason(t.name, ctx.toolPolicy, ctx.modeName)}. Try a different approach.`;
      }

      if (verdict === "ask" && !(await ctx.requestPermission(t.name, args))) {
        return "The user denied this tool call. Try a different approach or ask the user.";
      }
    }

    return (await runPortable(t, args)).output;
  };
}

/**
 * GitHub Copilot adapter on top of @github/copilot-sdk. Copilot brings its own tools
 * (shell, file edits, MCP); harness tools are added as custom tools.
 */
/**
 * What the Copilot CLI may pick up from the repository on its own. Repo hooks (`.github/hooks/`)
 * run commands and discovered config can add MCP servers. Neither is covered by the trust hash,
 * so both stay off even in trusted projects. Repo instructions (AGENTS.md, `.github/copilot-instructions.md`) load only
 * for trusted projects too, as with Claude's project settings.
 */
export function copilotRepoOptions(trusted: boolean | undefined) {
  return {
    enableFileHooks:                    false,
    enableConfigDiscovery:              false,
    skipCustomInstructions:             !trusted,
    enableOnDemandInstructionDiscovery: !!trusted,
  };
}

class CopilotAgentSession implements ProviderSession {
  private session?: CopilotSession;

  /** The runtime the session lives on; a different one means the session is gone. */
  private client?: CopilotClient;
  private unsubscribe?: () => void;
  private turnDone?: { resolve: () => void; reject: (e: Error) => void };
  private lastText = "";

  /** Deltas arrived for the current message, so its final text is already on screen. */
  private streamed = false;

  /**
   * Reasoning shown this turn. Copilot repeats a block up to three times (deltas, inside the
   * finished message, then whole), in no fixed order, so a whole block already shown is skipped.
   */
  private shownReasoning = "";
  private toolNames = new Map<string, string>();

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
          handler:              gatedHandler(ctx, t),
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

  private async ensure(): Promise<CopilotSession> {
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
    this.unsubscribe = session.on((event) => this.handle(event as { type: string; data: Record<string, any> }));
    this.session     = session;

    return session;
  }

  private handle(event: { type: string; data: Record<string, any> }): void {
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

    const done = new Promise<void>((resolve, reject) => (this.turnDone = { resolve, reject }));

    await session.send({ prompt });
    await done;
  }

  async setModel(model: string): Promise<void> {
    this.ctx.model = model;

    await this.session?.setModel(model);
  }

  async interrupt(): Promise<void> {
    await this.session?.abort().catch(() => undefined);
  }

  async close(): Promise<void> {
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
    const { sdk, client } = await getClient(def);

    const session = await client
      .createSession({ model: model ?? def.defaultModel, onPermissionRequest: sdk.approveAll })
      .catch((e) => {
        throw withHint(e);
      });

    try {
      const reply = await session.sendAndWait({ prompt: "Reply with exactly: fox ok" }, 60_000);

      return `GitHub Copilot SDK OK: ${(reply?.data as { content?: string } | undefined)?.content?.trim() ?? "(no reply)"}`;
    } catch (e) {
      throw withHint(e);
    } finally {
      await session.disconnect().catch(() => undefined);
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
