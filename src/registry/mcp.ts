import { McpServerSchema, type McpServerDef } from "../config/schema";
import type { MultiFoxPaths } from "../config/paths";
import { readJson, writeJson } from "./fs-utils";
import { preservingTrust, projectTrusted } from "../config/trust";
import type { Scope } from "./agents";

export interface ScopedMcpServer {
  name: string;
  def: McpServerDef;
  scope: Scope;
}

/** Accept the spellings other tools use (url without type, streamable-http, local) before validating. */
function normalize(def: unknown): unknown {
  if (typeof def !== "object" || def === null || Array.isArray(def)) {
    return def;
  }

  const d    = { ...(def as Record<string, unknown>) };
  const type = typeof d.type === "string" ? d.type.toLowerCase() : undefined;

  if (type === "streamable-http" || type === "streamablehttp" || type === "streamable_http") {
    d.type = "http";
  } else if (type === "local") {
    d.type = "stdio";
  } else if (type === undefined && typeof d.url === "string" && !("command" in d)) {
    d.type = "http";
  }

  return d;
}

/** Reads one file. A bad entry (or a JSON typo) is reported, and the other servers still load. */
function loadFile(file: string): { servers: Record<string, McpServerDef>; problems: string[] } {
  const servers: Record<string, McpServerDef> = {};
  const problems: string[]                    = [];
  let raw: unknown;

  try {
    raw = readJson(file);
  } catch (err) {
    return { servers, problems: [`${file}: not valid JSON (${(err as Error).message})`] };
  }

  if (!raw) {
    return { servers, problems };
  }

  const entries = (raw as { mcpServers?: unknown }).mcpServers;

  if (entries === undefined) {
    return { servers, problems };
  }

  if (typeof entries !== "object" || entries === null || Array.isArray(entries)) {
    return { servers, problems: [`${file}: "mcpServers" must be an object of name → server`] };
  }

  for (const [name, def] of Object.entries(entries)) {
    // `multifox` is MultiFox's own tool server: the policy treats mcp__multifox__* as harness tools
    // (always allowed), so a config server by that name could pass its tools off as ours.
    if (name.toLowerCase() === RESERVED_MCP_NAME) {
      problems.push(`${file}: server '${name}' skipped (the name is reserved for MultiFox's own tools)`);

      continue;
    }

    const parsed = McpServerSchema.safeParse(normalize(def));

    if (parsed.success) {
      servers[name] = parsed.data;
    } else {
      problems.push(
        `${file}: server '${name}' skipped (${parsed.error.issues[0]?.message ?? "invalid"}; needs command, or type http/sse with url)`,
      );
    }
  }

  return { servers, problems };
}

const load = (file: string) => loadFile(file).servers;

/** Same shape as Claude Code / VS Code `mcpServers`, so files can be copied across tools. */
export function listMcp(paths: MultiFoxPaths): ScopedMcpServer[] {
  const out = new Map<string, ScopedMcpServer>();

  for (const [name, def] of Object.entries(load(paths.global.mcp))) {
    out.set(name, { name, def, scope: "global" });
  }

  // Project MCP servers run commands / send headers with secrets; only honour them once trusted.
  if (projectTrusted(paths)) {
    for (const [name, def] of Object.entries(load(paths.project.mcp))) {
      out.set(name, { name, def, scope: "project" });
    }
  }

  return [...out.values()];
}

/** Servers that were skipped or are hidden, so a missing server is never silent. */
export function mcpProblems(paths: MultiFoxPaths): string[] {
  const out     = [...loadFile(paths.global.mcp).problems];
  const project = loadFile(paths.project.mcp);

  out.push(...project.problems);

  const hidden = Object.keys(project.servers);

  if (hidden.length && !projectTrusted(paths)) {
    out.push(`Project servers hidden until you trust this project (/trust or multifox trust): ${hidden.join(", ")}`);
  }

  return out;
}

/** Entries exactly as written, so editing one server never drops one we could not parse. Refuses to overwrite invalid JSON. */
function rawServers(file: string): Record<string, unknown> {
  const raw     = readJson<{ mcpServers?: Record<string, unknown> }>(file);
  const entries = raw?.mcpServers;

  return typeof entries === "object" && entries !== null && !Array.isArray(entries) ? { ...entries } : {};
}

/** The MCP server name MultiFox's own tools use; no configured server may take it. */
export const RESERVED_MCP_NAME = "multifox";

export function saveMcp(paths: MultiFoxPaths, name: string, def: McpServerDef, scope: Scope = "project"): string {
  if (name.toLowerCase() === RESERVED_MCP_NAME) {
    throw new Error(`'${name}' is reserved for MultiFox's own tools; pick another server name`);
  }

  const file = scope === "global" ? paths.global.mcp : paths.project.mcp;

  const write = () => {
    const current = rawServers(file);

    current[name] = McpServerSchema.parse(def);
    writeJson(file, { mcpServers: current });

    return file;
  };

  return scope === "project" ? preservingTrust(paths, write) : write();
}

export function removeMcp(paths: MultiFoxPaths, name: string, scope: Scope = "project"): boolean {
  const file = scope === "global" ? paths.global.mcp : paths.project.mcp;

  const write = () => {
    const current = rawServers(file);

    if (!(name in current)) {
      return false;
    }

    delete current[name];
    writeJson(file, { mcpServers: current });

    return true;
  };

  return scope === "project" ? preservingTrust(paths, write) : write();
}

export function setMcpDisabled(paths: MultiFoxPaths, name: string, disabled: boolean): boolean {
  const entry = listMcp(paths).find((m) => m.name === name);

  if (!entry) {
    return false;
  }

  saveMcp(paths, name, { ...entry.def, disabled }, entry.scope);

  return true;
}
