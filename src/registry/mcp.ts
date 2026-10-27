import { McpFileSchema, McpServerSchema, type McpServerDef } from "../config/schema";
import type { MultiFoxPaths } from "../config/paths";
import { readJson, writeJson } from "./fs-utils";
import { preservingTrust, projectTrusted } from "../config/trust";
import type { Scope } from "./agents";

export interface ScopedMcpServer {
  name: string;
  def: McpServerDef;
  scope: Scope;
}

function load(file: string): Record<string, McpServerDef> {
  const raw = readJson(file);

  if (!raw) {
    return {};
  }

  const parsed = McpFileSchema.safeParse(raw);

  return parsed.success ? parsed.data.mcpServers : {};
}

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

export function saveMcp(paths: MultiFoxPaths, name: string, def: McpServerDef, scope: Scope = "project"): string {
  const file = scope === "global" ? paths.global.mcp : paths.project.mcp;

  const write = () => {
    const current = load(file);

    current[name] = McpServerSchema.parse(def);
    writeJson(file, { mcpServers: current });

    return file;
  };

  return scope === "project" ? preservingTrust(paths, write) : write();
}

export function removeMcp(paths: MultiFoxPaths, name: string, scope: Scope = "project"): boolean {
  const file = scope === "global" ? paths.global.mcp : paths.project.mcp;

  const write = () => {
    const current = load(file);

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
