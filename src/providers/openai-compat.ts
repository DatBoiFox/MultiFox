import OpenAI from "openai";
import type { ChatCompletionMessageParam, ChatCompletionTool } from "openai/resources/chat/completions";
import type { ProviderAdapter, ProviderContext, ProviderSession } from "./provider";
import type { ProviderDef } from "../config/schema";
import type { PortableTool } from "../core/types";
import { expandRecord, expandSecret } from "../config/secrets";
import { builtinTools, OUTSIDE_APPROVED } from "./builtin-tools";
import { guardAccess } from "./access";
import { NOT_RUN, runPortable, toJsonSchema } from "./portable";
import { decide, denyReason, HARNESS_TOOLS } from "./policy";
import type { SessionContext } from "../core/context-report";
import { McpPool, LAZY_SCHEMA_CHARS, mcpCatalog, matchMcpTools } from "../mcp/client";
import { z } from "zod";
import { stripUnsafeKeys } from "../registry/fs-utils";
import { estimateTokens, trimOutput, COMPACT_AT, PRUNE_AT } from "../core/tokens";
import {
  compactionCut,
  renderForSummary,
  summaryMessage,
  summaryOf,
  summaryRecallIds,
  summaryInput,
  SUMMARY_INSTRUCTIONS,
  messageTokens,
} from "../core/compact";
import { pruneToolResults } from "../core/prune";
import { ContextStore, recallTool } from "../core/context-store";
import { join } from "node:path";
import { ThinkTagSplitter } from "./think-tags";
import { insecureBaseURL } from "../registry/providers";

/**
 * The API client. Plain http to another machine only for a provider the user accepted it for
 * (`allowHttp`): the key, prompts and code would travel unencrypted. Every use goes through here:
 * sessions, model lists and `/den test`.
 */
function client(def: ProviderDef): OpenAI {
  if (insecureBaseURL(def.baseURL) && !def.allowHttp) {
    throw new Error(
      `Provider uses plain http to another machine (${def.baseURL}): its API key, prompts and code would travel unencrypted. Use https, or re-add it with --allow-http.`,
    );
  }

  return new OpenAI({
    baseURL:        def.baseURL,
    apiKey:         expandSecret(def.apiKey) || "not-needed",
    defaultHeaders: expandRecord(def.headers),
    defaultQuery:   def.options?.apiVersion ? { "api-version": String(def.options.apiVersion) } : undefined,
  });
}

/**
 * BYOM adapter: any OpenAI-compatible Chat Completions endpoint (OpenAI, Azure OpenAI,
 * Ollama, LM Studio, vLLM, OpenRouter, Groq, ...). MultiFox runs the agent loop itself:
 * built-in file/shell tools + harness collaboration tools + MCP tools.
 */
class OpenAICompatSession implements ProviderSession {
  private messages: ChatCompletionMessageParam[] = [];
  private abort = new AbortController();
  private api: OpenAI;
  private tools: PortableTool[];

  /** Prompt size the API reported on its latest call. */
  private lastPrompt = 0;

  /** With many MCP tools, only the ones the model asked for carry their full schema. */
  private lazyMcp: boolean;
  private loadedMcp = new Set<string>();

  /** Copies of what pruning and compaction removed, for the `recall` tool. */
  private store?: ContextStore;

  constructor(
    private ctx: ProviderContext,
    private mcp: McpPool,
  ) {
    this.api   = client(ctx.def);
    this.store = ctx.sessionDir ? new ContextStore(join(ctx.sessionDir, "context")) : undefined;
    this.tools = [...builtinTools(ctx), ...ctx.tools, ...(this.store ? [recallTool(this.store)] : [])];

    this.lazyMcp =
      mcp.tools.reduce((n, t) => n + JSON.stringify(t.inputSchema).length + t.description.length, 0) >
      LAZY_SCHEMA_CHARS;

    this.messages.push({ role: "system", content: ctx.systemPrompt });

    for (const e of mcp.errors) {
      ctx.emit({ type: "error", message: `MCP server failed to start: ${e}` });
    }
  }

  private toolDefs(): ChatCompletionTool[] {
    // Which tools exist at all. A mode's `editFiles` depends on the path of each call, so it is
    // checked when a call comes, not here (it would hide every edit tool).
    const listing = { ...this.ctx.toolPolicy, editFiles: undefined };

    const defs: ChatCompletionTool[] = this.tools
      .filter((t) => decide(t.name, "yolo", listing) !== "deny")
      .map((t) => ({
        type:     "function",
        function: { name: t.name, description: t.description, parameters: toJsonSchema(t) },
      }));

    const mcpTools = this.mcp.tools.filter((t) => decide(t.name, "yolo", listing) !== "deny");

    if (this.lazyMcp && mcpTools.length) {
      defs.push({
        type: "function",
        function: {
          name: "mcp_load_tools",
          description: `MCP tools are loaded on request to save context. Call this with the exact tool names (or a short search query) you need; they become callable on your next step. Available:
${mcpCatalog(mcpTools)}`,
          parameters: z.toJSONSchema(
            z.object({ names: z.array(z.string()).optional(), query: z.string().optional() }),
          ) as Record<string, unknown>,
        },
      });
    }

    for (const t of mcpTools) {
      if (this.lazyMcp && !this.loadedMcp.has(t.name)) {
        continue;
      }

      defs.push({
        type:     "function",
        function: { name: t.name, description: t.description.slice(0, 1000), parameters: t.inputSchema },
      });
    }

    return defs;
  }

  async send(prompt: string): Promise<void> {
    const ctx = this.ctx;

    this.abort = new AbortController();
    this.messages.push({ role: "user", content: prompt });

    const model = ctx.model ?? ctx.def.defaultModel;

    if (!model) {
      throw new Error(`Provider '${ctx.providerName}' has no model; set one with /model or defaultModel`);
    }

    let finalText = "";

    for (let turn = 0; turn < ctx.maxTurns; turn++) {
      await this.compactIfNeeded(model);

      const tools = this.toolDefs();

      ctx.emit({ type: "status", state: "thinking" });

      const { data: stream, response } = await this.api.chat.completions
        .create(
          {
            model,
            messages:       this.messages,
            tools:          tools.length ? tools : undefined,
            stream:         true,
            stream_options: { include_usage: true },
          },
          { signal: this.abort.signal },
        )
        .withResponse();

      ctx.recordHeaders?.(response.headers);

      let text    = "";
      const calls = new Map<number, { id: string; name: string; args: string }>();
      const think = new ThinkTagSplitter();

      const emitParts = (parts: ReturnType<ThinkTagSplitter["push"]>) => {
        for (const p of parts) {
          if (p.kind === "thinking") {
            ctx.emit({ type: "thinking", text: p.text });
          } else {
            text += p.text;
            ctx.emit({ type: "text", text: p.text, delta: true });
          }
        }
      };

      try {
        for await (const chunk of stream) {
          if (chunk.usage) {
            const prompt = chunk.usage.prompt_tokens ?? 0;

            ctx.emit({
              type:            "usage",
              inputTokens:     prompt,
              outputTokens:    chunk.usage.completion_tokens ?? 0,
              cacheReadTokens: chunk.usage.prompt_tokens_details?.cached_tokens,
            });

            this.lastPrompt = prompt;
            ctx.emit({ type: "context", tokens: prompt });
          }

          const delta = chunk.choices?.[0]?.delta;

          if (!delta) {
            continue;
          }

          const reasoning =
            (delta as { reasoning_content?: string; reasoning?: string }).reasoning_content ??
            (delta as { reasoning?: string }).reasoning;

          if (reasoning) {
            ctx.emit({ type: "thinking", text: reasoning });
          }

          if (delta.content) {
            emitParts(think.push(delta.content));
          }

          for (const tc of delta.tool_calls ?? []) {
            const cur = calls.get(tc.index) ?? { id: "", name: "", args: "" };

            if (tc.id) {
              cur.id = tc.id;
            }

            if (tc.function?.name) {
              cur.name += tc.function.name;
            }

            if (tc.function?.arguments) {
              cur.args += tc.function.arguments;
            }

            calls.set(tc.index, cur);
          }
        }

        emitParts(think.flush());
      } catch (err) {
        if (this.abort.signal.aborted) {
          ctx.emit({ type: "turn_done", result: "(interrupted)" });

          return;
        }

        throw err;
      }

      const toolCalls = [...calls.values()].map((c, i) => ({ ...c, id: c.id || `call_${Date.now()}_${i}` }));

      this.messages.push({
        role:    "assistant",
        content: text || null,
        ...(toolCalls.length
          ? {
              tool_calls: toolCalls.map((c) => ({
                id:       c.id,
                type:     "function" as const,
                function: { name: c.name, arguments: c.args || "{}" },
              })),
            }
          : {}),
      });

      if (text) {
        finalText = text;
      }

      if (!toolCalls.length) {
        break;
      }

      for (const call of toolCalls) {
        // Every tool call needs a result in the history, or each later request is refused: calls
        // that an interrupt skipped are answered as such.
        const result = this.abort.signal.aborted ? NOT_RUN : await this.runTool(call.id, call.name, call.args);

        this.messages.push({ role: "tool", tool_call_id: call.id, content: result });
      }

      if (this.abort.signal.aborted) {
        ctx.emit({ type: "turn_done", result: "(interrupted)" });

        return;
      }
    }

    ctx.emit({ type: "turn_done", result: finalText });
  }

  private async runTool(id: string, name: string, rawArgs: string): Promise<string> {
    const ctx         = this.ctx;
    let args: unknown = {};

    try {
      args = rawArgs ? stripUnsafeKeys(JSON.parse(rawArgs)) : {};
    } catch {
      ctx.emit({ type: "tool_result", id, name, output: "Invalid JSON arguments", isError: true });

      return "Error: arguments were not valid JSON";
    }

    ctx.emit({ type: "tool_call", id, name, input: args });

    const guarded = guardAccess(name, args, decide(name, ctx.permissions, ctx.toolPolicy, args), {
      cwd:            ctx.cwd,
      permissions:    ctx.permissions,
      protectedRoots: ctx.protectedRoots,
      customTools:    ctx.toolPolicy.customTools,
    });

    const verdict = guarded.verdict;

    if (verdict === "deny" || (verdict === "ask" && !(await ctx.requestPermission(name, args)))) {
      ctx.emit({ type: "tool_result", id, name, output: "Denied by user/policy", isError: true });

      if (verdict === "deny") {
        return `${guarded.message ?? denyReason(name, ctx.toolPolicy, ctx.modeName)}. Try a different approach.`;
      }

      return "The user denied this tool call. Try a different approach or ask the user.";
    }

    // The user approved a call that reaches outside the working folders: let the file tools do it.
    if (guarded.outside !== undefined && args && typeof args === "object") {
      (args as Record<symbol, unknown>)[OUTSIDE_APPROVED] = true;
    }

    if (name === "mcp_load_tools") {
      const a     = args as { names?: string[]; query?: string };
      const found = matchMcpTools(this.mcp.tools, a.names, a.query).slice(0, 12);

      for (const t of found) {
        this.loadedMcp.add(t.name);
      }

      const out = found.length
        ? `Loaded: ${found.map((t) => t.name).join(", ")}. Call them now.`
        : "No MCP tool matched. Check the names in this tool's description.";

      ctx.emit({ type: "tool_result", id, name, output: out });

      return out;
    }

    ctx.emit({ type: "status", state: "tool", detail: name });

    const portable = this.tools.find((t) => t.name === name);

    const res = portable
      ? await runPortable(portable, args, this.abort.signal)
      : name.startsWith("mcp__")
        ? await this.mcp
            .call(name, args, this.abort.signal)
            .then((r) => ({ ...r, output: trimOutput(r.output, { max: 20_000 }) }))
        : { output: `Unknown tool ${name}`, isError: true };

    // The model reads this in the next turn: the output may stop halfway.
    const output = this.abort.signal.aborted ? `${res.output}\n[the user interrupted the turn]` : res.output;

    ctx.emit({ type: "tool_result", id, name, output, isError: res.isError });

    return output;
  }

  /** Keep the context under the window: clear old tool output first, summarize older turns if that is not enough. */
  private async compactIfNeeded(model: string): Promise<void> {
    const window = this.ctx.contextWindow?.();

    if (!window) {
      return;
    }

    const estimate = () => this.messages.reduce((n, m) => n + messageTokens(m), 0);
    let size       = Math.max(this.lastPrompt, estimate());
    const pruneAt  = this.ctx.pruneAt ?? PRUNE_AT;

    if (pruneAt && size >= window * pruneAt) {
      const res = pruneToolResults(
        this.messages,
        Math.floor(window * 0.25),
        this.store && ((label, content) => this.store!.save("tool", label, content)),
      );

      if (res.cleared) {
        this.messages   = res.messages;
        this.lastPrompt = Math.max(0, this.lastPrompt - res.saved);
        size            = Math.max(this.lastPrompt, estimate());

        this.ctx.notice?.(
          `✂ Cleared ${res.cleared} old tool result${res.cleared > 1 ? "s" : ""} (~${res.saved} tokens); the agent can run them again`,
        );

        this.ctx.emit({ type: "context", tokens: size });
      }
    }

    const at = this.ctx.compactAt ?? COMPACT_AT;

    if (!at || size < window * at) {
      return;
    }

    try {
      await this.compact(model, Math.floor(window * 0.2));
    } catch (err) {
      this.ctx.notice?.(`⚠ Could not compact the context: ${(err as Error).message}`);
    }
  }

  /** Replace everything but the newest turns with a model-written summary. Returns a one-line report. */
  async compact(
    model = this.ctx.model ?? this.ctx.def.defaultModel ?? "",
    keepTokens?: number,
  ): Promise<string | undefined> {
    const window = this.ctx.contextWindow?.();
    const cut    = compactionCut(this.messages, keepTokens ?? Math.floor((window ?? 100_000) * 0.2));

    if (!cut) {
      return undefined;
    }

    const before = this.messages.reduce((n, m) => n + messageTokens(m), 0);

    // An earlier summary is updated, not summarized again as plain text, so details do not drift away.
    const previous   = this.messages[1] ? summaryOf(this.messages[1]) : undefined;
    const older      = this.messages[1] ? summaryRecallIds(this.messages[1]) : [];
    const summarized = this.messages.slice(previous === undefined ? 1 : 2, cut);

    const res = await this.api.chat.completions.create(
      {
        model: this.ctx.compactModel ?? model,
        messages: [
          { role: "system", content: SUMMARY_INSTRUCTIONS },
          { role: "user", content: summaryInput(previous, renderForSummary(summarized)) },
        ],
      },
      { signal: this.abort.signal },
    );

    const summary = res.choices[0]?.message?.content?.trim();

    if (!summary) {
      throw new Error("the model returned no summary");
    }

    const stored = this.store?.save(
      "messages",
      `${summarized.length} earlier messages, as they were before the summary`,
      renderForSummary(summarized, Infinity),
    );

    this.messages = [
      this.messages[0]!,
      summaryMessage(summary, stored ? [...older, stored] : older),
      ...this.messages.slice(cut),
    ];

    this.lastPrompt = 0;

    const after = this.messages.reduce((n, m) => n + messageTokens(m), 0);
    const note  = `Compacted the conversation: ~${before} → ~${after} tokens (${cut - 1} older messages summarized)`;

    this.ctx.notice?.(`🗜 ${note}`);
    this.ctx.emit({ type: "context", tokens: after });

    return note;
  }

  /** MultiFox runs this loop, so it knows every part; sizes are estimated from the text length. */
  async contextInfo(): Promise<SessionContext> {
    const sizes = new Map<string, number>();
    const mcp   = new Map<string, { loaded: number; tokens: number }>();
    const add   = (label: string, tokens: number) => sizes.set(label, (sizes.get(label) ?? 0) + tokens);

    this.messages.forEach((m, i) => {
      const label =
        m.role === "system"
          ? "System prompt"
          : i === 1 && summaryOf(m) !== undefined
            ? "Summary of earlier turns"
            : m.role === "tool"
              ? "Tool results"
              : "Messages and tool calls";

      add(label, messageTokens(m));
    });

    for (const def of this.toolDefs()) {
      if (def.type !== "function") {
        continue;
      }

      const name   = def.function.name;
      const tokens = estimateTokens(JSON.stringify(def));
      const server = this.mcp.tools.find((t) => t.name === name)?.server;

      if (server) {
        const s = mcp.get(server) ?? { loaded: 0, tokens: 0 };

        mcp.set(server, { loaded: s.loaded + 1, tokens: s.tokens + tokens });
        add("MCP tools", tokens);
      } else if (name === "mcp_load_tools") {
        add("MCP tool list (names only)", tokens);
      } else if (this.tools.find((t) => t.name === name)?.custom) {
        add("Custom tools", tokens);
      } else {
        add(HARNESS_TOOLS.has(name) ? "MultiFox tools (messages, tasks, docs)" : "File and shell tools", tokens);
      }
    }

    const parts  = [...sizes].map(([label, tokens]) => ({ label, tokens }));
    const window = this.ctx.contextWindow?.();

    return {
      total: this.lastPrompt || parts.reduce((n, p) => n + p.tokens, 0),
      window,
      estimated: true,
      parts,
      compactsAt: window && Math.floor(window * (this.ctx.compactAt ?? COMPACT_AT)),
      mcp: Object.keys(this.ctx.mcpServers).map((name) => {
        const error = this.mcp.errors.find((e) => e.startsWith(`${name}: `));

        return error
          ? { name, status: "failed", error: error.slice(name.length + 2) }
          : {
              name,
              status: "connected",
              tools:  this.mcp.tools.filter((t) => t.server === name).length,
              ...(mcp.get(name) ?? { loaded: 0, tokens: 0 }),
            };
      }),
    };
  }

  async setModel(model: string): Promise<void> {
    this.ctx.model = model;
  }

  async interrupt(): Promise<void> {
    this.abort.abort();
  }

  async close(): Promise<void> {
    this.abort.abort();

    await this.mcp.close();
  }
}

export const openAICompatAdapter: ProviderAdapter = {
  type: "openai-compat",
  async createSession(ctx) {
    const mcp = await McpPool.connect(ctx.mcpServers, ctx.cwd, ctx.bash, ctx.toolHost);

    for (const e of mcp.errors) {
      ctx.notice?.(`⚠ MCP server failed to connect: ${e}`);
    }

    return new OpenAICompatSession(ctx, mcp);
  },
  async listModels(def) {
    const res = await client(def).models.list();

    return res.data.map((m) => m.id).sort();
  },
  async test(def, model) {
    const m = model ?? def.defaultModel;

    if (!m) {
      const models = await openAICompatAdapter.listModels!(def);

      return `Connected. ${models.length} models available: ${models.slice(0, 10).join(", ")}`;
    }

    const res = await client(def).chat.completions.create({
      model:      m,
      messages:   [{ role: "user", content: "Reply with: fox ok" }],
      max_tokens: 10,
    });

    return `Connected to ${def.baseURL} with ${m}: ${res.choices[0]?.message?.content ?? "(no content)"}`;
  },
};
