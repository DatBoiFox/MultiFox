import OpenAI from "openai";
import type { ChatCompletionMessageParam, ChatCompletionTool } from "openai/resources/chat/completions";
import type { ProviderAdapter, ProviderContext, ProviderSession } from "./provider";
import type { ProviderDef } from "../config/schema";
import type { PortableTool } from "../core/types";
import { expandRecord, expandSecret } from "../config/secrets";
import { builtinTools, touchesOutside } from "./builtin-tools";
import { runPortable, toJsonSchema } from "./portable";
import { decide, denyReason } from "./policy";
import { McpPool } from "../mcp/client";

function client(def: ProviderDef): OpenAI {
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

  constructor(
    private ctx: ProviderContext,
    private mcp: McpPool,
  ) {
    this.api   = client(ctx.def);
    this.tools = [...builtinTools(ctx), ...ctx.tools];
    this.messages.push({ role: "system", content: ctx.systemPrompt });

    for (const e of mcp.errors) {
      ctx.emit({ type: "error", message: `MCP server failed to start: ${e}` });
    }
  }

  private toolDefs(): ChatCompletionTool[] {
    const defs: ChatCompletionTool[] = this.tools
      .filter((t) => decide(t.name, "yolo", this.ctx.toolPolicy) !== "deny")
      .map((t) => ({
        type:     "function",
        function: { name: t.name, description: t.description, parameters: toJsonSchema(t) },
      }));

    for (const t of this.mcp.tools) {
      if (decide(t.name, "yolo", this.ctx.toolPolicy) === "deny") {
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

    const tools   = this.toolDefs();
    let finalText = "";

    for (let turn = 0; turn < ctx.maxTurns; turn++) {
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

      try {
        for await (const chunk of stream) {
          if (chunk.usage) {
            ctx.emit({
              type:         "usage",
              inputTokens:  chunk.usage.prompt_tokens ?? 0,
              outputTokens: chunk.usage.completion_tokens ?? 0,
            });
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
            text += delta.content;
            ctx.emit({ type: "text", text: delta.content, delta: true });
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
        if (this.abort.signal.aborted) {
          break;
        }

        const result = await this.runTool(call.id, call.name, call.args);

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
      args = rawArgs ? JSON.parse(rawArgs) : {};
    } catch {
      ctx.emit({ type: "tool_result", id, name, output: "Invalid JSON arguments", isError: true });

      return "Error: arguments were not valid JSON";
    }

    ctx.emit({ type: "tool_call", id, name, input: args });

    let verdict = decide(name, ctx.permissions, ctx.toolPolicy, args);

    // Reads are automatic only inside the workspace.
    if (verdict === "allow" && ctx.permissions !== "yolo" && touchesOutside(ctx.cwd, name, args)) {
      verdict = "ask";
    }

    if (verdict === "deny" || (verdict === "ask" && !(await ctx.requestPermission(name, args)))) {
      ctx.emit({ type: "tool_result", id, name, output: "Denied by user/policy", isError: true });

      if (verdict === "deny") {
        return `${denyReason(name, ctx.toolPolicy, ctx.modeName)}. Try a different approach.`;
      }

      return "The user denied this tool call. Try a different approach or ask the user.";
    }

    ctx.emit({ type: "status", state: "tool", detail: name });

    const portable = this.tools.find((t) => t.name === name);

    const res = portable
      ? await runPortable(portable, args)
      : name.startsWith("mcp__")
        ? await this.mcp.call(name, args)
        : { output: `Unknown tool ${name}`, isError: true };

    ctx.emit({ type: "tool_result", id, name, output: res.output, isError: res.isError });

    return res.output;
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
    const mcp = await McpPool.connect(ctx.mcpServers, ctx.cwd);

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
