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

type SDK = typeof import("@github/copilot-sdk");
type CopilotClient = import("@github/copilot-sdk").CopilotClient;
type CopilotSession = import("@github/copilot-sdk").CopilotSession;

/** One shared Copilot runtime per MultiFox process; each agent gets its own session. */
let shared: Promise<{ sdk: SDK; client: CopilotClient }> | undefined;

/**
 * The runtime is shared, so it is started with the environment of whoever needs it first: credentials
 * are scrubbed unless that caller has bash.passSecrets on. The GitHub token goes in separately.
 */
function getClient(
  def: ProviderDef,
  bash?: Pick<BashSettings, "passSecrets" | "env">,
): Promise<{ sdk: SDK; client: CopilotClient }> {
  shared ??= (async () => {
    const sdk = await import("@github/copilot-sdk");

    // Explicit key > /login token > env tokens > the Copilot CLI's logged-in user.
    const token =
      expandSecret(def.apiKey) ||
      (await storedCopilotToken(defaultSecretStore())) ||
      process.env.COPILOT_GITHUB_TOKEN ||
      process.env.GH_TOKEN ||
      process.env.GITHUB_TOKEN;

    const client = new sdk.CopilotClient({
      ...(token ? { gitHubToken: token } : {}),
      env: scrubbedEnv({ ...envOptions(bash), keep: copilotKeeps }),
      ...(def.options?.cliPath ? { cliPath: String(def.options.cliPath) } : {}),
    } as ConstructorParameters<SDK["CopilotClient"]>[0]);

    await client.start().catch((e) => {
      throw withHint(e);
    });

    return { sdk, client };
  })();

  shared.catch(() => (shared = undefined));

  return shared;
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
  private unsubscribe?: () => void;
  private turnDone?: { resolve: () => void; reject: (e: Error) => void };
  private lastText = "";
  private toolNames = new Map<string, string>();

  constructor(
    private ctx: ProviderContext,
    private def: ProviderDef,
  ) {}

  private async ensure(): Promise<CopilotSession> {
    if (this.session) {
      return this.session;
    }

    const { ctx }         = this;
    const { sdk, client } = await getClient(this.def, ctx.bash);

    const session = await client.createSession({
      model:            ctx.model ?? this.def.defaultModel,
      workingDirectory: ctx.cwd,
      ...(ctx.protectedRoots?.extra?.length ? { additionalDirectories: [...ctx.protectedRoots.extra] } : {}),
      systemMessage: { mode: "append", content: ctx.systemPrompt },
      mcpServers:    toCopilotMcp(ctx.mcpServers) as never,
      ...copilotRepoOptions(ctx.projectTrusted),
      tools: ctx.tools.map((t) =>
        sdk.defineTool(t.name, {
          description: t.description,
          parameters:  z.object(t.shape),

          // The SDK's own permission prompt is skipped for all of them; custom tools (YAML shell,
          // scripts) go through MultiFox's policy in gatedHandler instead.
          skipPermission: true,
          handler:        gatedHandler(ctx, t),
        }),
      ),
      onPermissionRequest: async (request) => {
        const req  = request as unknown as Record<string, unknown>;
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
    });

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
          ctx.emit({ type: "text", text: d.deltaContent, delta: true });
        }

        break;
      case "assistant.reasoning_delta":
        if (d.deltaContent) {
          ctx.emit({ type: "thinking", text: d.deltaContent });
        }

        break;
      case "assistant.message":
        if (!d.parentToolCallId && d.content) {
          this.lastText = d.content;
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

    this.lastText = "";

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

export async function shutdownCopilot(): Promise<void> {
  if (!shared) {
    return;
  }

  const s = shared;

  shared = undefined;

  try {
    await (await s).client.stop();
  } catch {
    // runtime already gone
  }
}
