import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import type { McpServerDef } from "../config/schema";
import { envOptions, scrubbedEnv, type BashSettings } from "../core/env";
import { truncate } from "../providers/portable";
import type { ToolHost } from "../sandbox/tool-host";

export interface McpTool {
  /** Name exposed to the model: mcp__<server>__<tool> */
  name: string;
  server: string;
  toolName: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** Past this much schema text, the BYOM loop lists MCP tools by name and loads their schemas on request. */
export const LAZY_SCHEMA_CHARS = 6_000;

/** One line per tool for the lazy catalog: exposed name and the start of its description. */
export function mcpCatalog(tools: McpTool[]): string {
  return tools.map((t) => `- ${t.name}: ${t.description.replace(/\s+/g, " ").slice(0, 90)}`).join("\n");
}

/** Tools whose exposed name contains a requested name, or whose name/description matches the query words. */
export function matchMcpTools(tools: McpTool[], names: string[] = [], query = ""): McpTool[] {
  const words = query
    .toLowerCase()
    .split(/\W+/)
    .filter((w) => w.length > 2);

  return tools.filter(
    (t) =>
      names.some((n) => t.name === n || t.name.includes(n)) ||
      (words.length > 0 && words.some((w) => `${t.name} ${t.description}`.toLowerCase().includes(w))),
  );
}

/**
 * MCP client connections for providers without native MCP support (the BYOM loop).
 * Claude and Copilot receive MCP server configs directly and manage their own connections.
 */
export class McpPool {
  private clients = new Map<string, Client>();
  readonly tools: McpTool[] = [];
  readonly errors: string[] = [];

  /**
   * `bash` is the bash config: a stdio server gets the allowlisted environment plus its own `env:`,
   * no other credentials. With a sandbox `host`, stdio servers run inside the sandbox.
   */
  static async connect(
    servers: Record<string, McpServerDef>,
    cwd: string,
    bash?: Pick<BashSettings, "passSecrets" | "env">,
    host?: ToolHost,
  ): Promise<McpPool> {
    const pool = new McpPool();

    await Promise.all(
      Object.entries(servers).map(async ([name, def]) => {
        try {
          await pool.add(name, def, cwd, bash, host);
        } catch (err) {
          pool.errors.push(`${name}: ${(err as Error).message}`);
        }
      }),
    );

    return pool;
  }

  private async add(
    name: string,
    def: McpServerDef,
    cwd: string,
    bash?: Pick<BashSettings, "passSecrets" | "env">,
    host?: ToolHost,
  ): Promise<void> {
    const client = new Client({ name: "multifox", version: "0.1.0" });

    if ("command" in def && host?.stdioTransport) {
      await client.connect(host.stdioTransport({ command: def.command, args: def.args, env: def.env }, cwd));
    } else if ("command" in def) {
      await client.connect(
        new StdioClientTransport({
          command: def.command,
          args:    def.args ?? [],
          env:     scrubbedEnv({ ...envOptions(bash), extra: def.env }),
          cwd,
          stderr: "ignore",
        }),
      );
    } else {
      const url  = new URL(def.url);
      const opts = { requestInit: { headers: def.headers ?? {} } };

      await client.connect(
        def.type === "sse" ? new SSEClientTransport(url, opts) : new StreamableHTTPClientTransport(url, opts),
      );
    }

    this.clients.set(name, client);

    const { tools } = await client.listTools();

    for (const t of tools) {
      this.tools.push({
        name:        `mcp__${name}__${t.name}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64),
        server:      name,
        toolName:    t.name,
        description: t.description ?? "",
        inputSchema: (t.inputSchema as Record<string, unknown>) ?? { type: "object", properties: {} },
      });
    }
  }

  async call(exposedName: string, args: unknown): Promise<{ output: string; isError: boolean }> {
    const tool   = this.tools.find((t) => t.name === exposedName);
    const client = tool && this.clients.get(tool.server);

    if (!tool || !client) {
      return { output: `Unknown MCP tool ${exposedName}`, isError: true };
    }

    try {
      const res     = await client.callTool({ name: tool.toolName, arguments: (args ?? {}) as Record<string, unknown> });
      const content = (res.content as Array<{ type: string; text?: string }> | undefined) ?? [];
      const text    = content.map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n");

      return { output: truncate(text || JSON.stringify(res.structuredContent ?? "")), isError: Boolean(res.isError) };
    } catch (err) {
      return { output: `MCP error: ${(err as Error).message}`, isError: true };
    }
  }

  async close(): Promise<void> {
    await Promise.all([...this.clients.values()].map((c) => c.close().catch(() => undefined)));

    this.clients.clear();
  }
}
