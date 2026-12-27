import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import type { McpServerDef } from "../config/schema";
import { envOptions, scrubbedEnv, type BashSettings } from "../core/env";
import { truncate } from "../providers/portable";
import type { ToolHost } from "../sandbox/tool-host";
import { findOnPath } from "../core/which";
import { insecureBaseURL } from "../registry/providers";
import { isAbsolute, resolve } from "node:path";
import { VERSION } from "../version";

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

/**
 * The program a stdio MCP server starts, as an absolute path. A bare name is looked up on PATH only:
 * on Windows a spawn would try the working folder first, so a cloned repo shipping `npx.cmd` would
 * run before the real one. A relative path (`./server`) is the project's own and resolves there.
 */
export function mcpCommand(command: string, cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  if (isAbsolute(command)) {
    return command;
  }

  if (/[\\/]/.test(command)) {
    return resolve(cwd, command);
  }

  const found = findOnPath(command, env);

  if (!found) {
    throw new Error(`${command} was not found on PATH`);
  }

  return found;
}

/** Headers of an MCP server (tokens) never go over plain http to another machine. */
function checkMcpUrl(def: { url: string; headers?: Record<string, string> }): void {
  if (insecureBaseURL(def.url) && Object.values(def.headers ?? {}).some((v) => v)) {
    throw new Error(`${def.url} is plain http: its headers would travel unencrypted. Use https`);
  }
}

/**
 * The MCP servers a host runtime (Claude Code, Copilot) starts itself, with each stdio command
 * resolved as mcpCommand does; it would otherwise look in the working folder first on Windows.
 * A server whose program is not on PATH is left out and named in `missing`.
 */
export function resolveMcpCommands(
  servers: Record<string, McpServerDef>,
  cwd: string,
): { servers: Record<string, McpServerDef>; missing: string[] } {
  const out: Record<string, McpServerDef> = {};
  const missing: string[]                 = [];

  for (const [name, def] of Object.entries(servers)) {
    try {
      if ("command" in def) {
        out[name] = { ...def, command: mcpCommand(def.command, cwd) };
      } else {
        checkMcpUrl(def);
        out[name] = def;
      }
    } catch (err) {
      missing.push(`${name} (${(err as Error).message})`);
    }
  }

  return { servers: out, missing };
}

/** `resolveMcpCommands`, with a notice that names the servers left out. */
export function resolveMcpWithNotice(
  servers: Record<string, McpServerDef>,
  cwd: string,
  notice?: (msg: string) => void,
): Record<string, McpServerDef> {
  const r = resolveMcpCommands(servers, cwd);

  if (r.missing.length) {
    notice?.(`⚠ MCP servers left out: ${r.missing.join("; ")}`);
  }

  return r.servers;
}

/** A name in the form tool names use: anything but letters, digits, _ and - becomes _. */
export const plain = (name: string): string => name.replace(/[^a-zA-Z0-9_-]/g, "_");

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

/** A client connected to one server: stdio (in the sandbox when `host` has one) or http/sse. */
async function connectClient(
  def: McpServerDef,
  cwd: string,
  bash?: Pick<BashSettings, "passSecrets" | "env">,
  host?: ToolHost,
): Promise<Client> {
  const client = new Client({ name: "multifox", version: VERSION });

  if ("command" in def && host?.stdioTransport) {
    await client.connect(host.stdioTransport({ command: def.command, args: def.args, env: def.env }, cwd));
  } else if ("command" in def) {
    await client.connect(
      new StdioClientTransport({
        command: mcpCommand(def.command, cwd),
        args:    def.args ?? [],
        env:     scrubbedEnv({ ...envOptions(bash), extra: def.env }),
        cwd,
        stderr: "ignore",
      }),
    );
  } else {
    checkMcpUrl(def);

    const url  = new URL(def.url);
    const opts = { requestInit: { headers: def.headers ?? {} } };

    await client.connect(
      def.type === "sse" ? new SSEClientTransport(url, opts) : new StreamableHTTPClientTransport(url, opts),
    );
  }

  return client;
}

/** The tools of a server as `tools/list` gives them (with the server's own hints), before an agent uses it. */
export interface ListedMcpTool {
  name: string;
  description?: string;
  annotations?: { destructiveHint?: boolean; readOnlyHint?: boolean; openWorldHint?: boolean; title?: string };
}

/**
 * Start a server only to list its tools, then stop it (for the capability registry). Gives up
 * after `timeoutMs`.
 */
export async function listMcpTools(
  def: McpServerDef,
  cwd: string,
  opts: { bash?: Pick<BashSettings, "passSecrets" | "env">; host?: ToolHost; timeoutMs?: number } = {},
): Promise<ListedMcpTool[]> {
  let client: Client | undefined;
  let timer: NodeJS.Timeout | undefined;

  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("the server did not answer in time")), opts.timeoutMs ?? 15_000);
  });

  try {
    return await Promise.race([
      (async () => {
        client = await connectClient(def, cwd, opts.bash, opts.host);

        return (await client.listTools()).tools as ListedMcpTool[];
      })(),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);

    await client?.close().catch(() => undefined);
  }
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

    /**
     * Told each server's tools as it lists them (the capability registry keeps them). A returned
     * reason means the server must not be used: it is closed and none of its tools are offered.
     */
    onTools?: (server: string, def: McpServerDef, tools: ListedMcpTool[]) => string | undefined | void,
  ): Promise<McpPool> {
    const pool = new McpPool();

    await Promise.all(
      Object.entries(servers).map(async ([name, def]) => {
        try {
          await pool.add(name, def, cwd, bash, host, onTools);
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
    onTools?: (server: string, def: McpServerDef, tools: ListedMcpTool[]) => string | undefined | void,
  ): Promise<void> {
    const client = await connectClient(def, cwd, bash, host);

    this.clients.set(name, client);

    const { tools } = await client.listTools();
    let block: string | undefined | void;

    try {
      block = onTools?.(name, def, tools as ListedMcpTool[]);
    } catch {
      // the registry's trouble, not the agent's
    }

    if (block) {
      this.clients.delete(name);

      await client.close().catch(() => undefined);

      throw new Error(block);
    }

    for (const t of tools) {
      this.tools.push({
        name:        plain(`mcp__${name}__${t.name}`).slice(0, 64),
        server:      name,
        toolName:    t.name,
        description: t.description ?? "",
        inputSchema: (t.inputSchema as Record<string, unknown>) ?? { type: "object", properties: {} },
      });
    }
  }

  /** Call a tool. Aborting `signal` ends the wait and tells the server to cancel. */
  async call(exposedName: string, args: unknown, signal?: AbortSignal): Promise<{ output: string; isError: boolean }> {
    const tool   = this.tools.find((t) => t.name === exposedName);
    const client = tool && this.clients.get(tool.server);

    if (!tool || !client) {
      return { output: `Unknown MCP tool ${exposedName}`, isError: true };
    }

    try {
      const params  = { name: tool.toolName, arguments: (args ?? {}) as Record<string, unknown> };
      const res     = await client.callTool(params, undefined, { signal });
      const content = (res.content as Array<{ type: string; text?: string }> | undefined) ?? [];
      const text    = content.map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n");

      return { output: truncate(text || JSON.stringify(res.structuredContent ?? "")), isError: Boolean(res.isError) };
    } catch (err) {
      if (signal?.aborted) {
        return { output: "Stopped before the MCP server answered.", isError: true };
      }

      return { output: `MCP error: ${(err as Error).message}`, isError: true };
    }
  }

  async close(): Promise<void> {
    await Promise.all([...this.clients.values()].map((c) => c.close().catch(() => undefined)));

    this.clients.clear();
  }
}
