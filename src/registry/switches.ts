import { plain } from "../mcp/client";
import type { ProviderDef } from "../config/schema";
import type { CapabilityEntry, ItemKind, ItemOwner } from "./capabilities";

/**
 * Items the user turned off in /capabilities, as each provider's own options. Claude Code and
 * Copilot load their items themselves, so they are told when a session starts; every call is also
 * checked against the switches as it comes (offCall), which catches what a provider can't hide and
 * a change made while the agent runs.
 */

type Entry = Pick<CapabilityEntry, "kind" | "owner" | "name" | "source" | "off">;

/** Whose items an agent on a provider of this type loads besides MultiFox's: MultiFox runs the others itself. */
export function providerOwner(type: ProviderDef["type"]): ItemOwner {
  return type === "claude" || type === "copilot" ? type : "multifox";
}

/** One item kind, as a line about a single item names it. */
export const KIND_LABEL: Record<ItemKind, string> = {
  builtin:    "built-in tool",
  tool:       "tool",
  script:     "script tool",
  mcp:        "MCP server",
  "mcp-tool": "MCP tool",
  skill:      "skill",
  agent:      "agent",
  command:    "command",
  hook:       "hooks",
  plugin:     "plugin",
};

export interface ClaudeSwitches {
  /** Passed as the SDK's `settings` (flag settings): only the keys that have something in them. */
  settings: {
    skillOverrides?: Record<string, "off">;
    enabledPlugins?: Record<string, boolean>;
    deniedMcpServers?: Array<{ serverName: string }>;
  };

  /** Added to `disallowedTools`: built-in tools, `mcp__<server>` and `mcp__<server>__<tool>`. */
  disallowed: string[];
}

export interface CopilotSwitches {
  disabledSkills: string[];
  disabledMcpServers: string[];
  excludedTools: string[];
}

/** Copilot's tool names for each of its built-ins in the registry (the shell tools differ per OS). */
const COPILOT_TOOLS: Record<string, string[]> = {
  shell: [
    "bash",
    "read_bash",
    "write_bash",
    "stop_bash",
    "list_bash",
    "powershell",
    "read_powershell",
    "write_powershell",
    "stop_powershell",
    "list_powershell",
  ],
  write: ["create", "edit", "str_replace_editor", "apply_patch"],
  read:  ["view", "glob", "grep"],
  url:   ["web_fetch"],
};

/** The tool name MultiFox's checks get for a Copilot permission request, back to its registry name. */
const COPILOT_PERMISSION: Record<string, string> = { bash: "shell", webfetch: "url" };

/** A `server/tool` entry name, split at the first `/`. */
function serverTool(name: string): { server: string; tool: string } {
  const slash = name.indexOf("/");

  return { server: name.slice(0, slash), tool: name.slice(slash + 1) };
}

/** The name Claude Code calls an MCP tool or server by: other characters become `_`, at most 64 long. */
const claudeMcp = (server: string, tool?: string): string =>
  plain(tool === undefined ? `mcp__${server}` : `mcp__${server}__${tool}`).slice(0, 64);

/**
 * A Claude plugin's id in `enabledPlugins`: `<name>@<marketplace>`. Org-synced plugins use the
 * marketplace `synced`; one found in the plugin cache takes it from its folder
 * (`plugins/cache/<marketplace>/<plugin>/<version>`).
 */
export function claudePluginId(e: Pick<CapabilityEntry, "name" | "source">): string {
  if (e.name.includes("@")) {
    return e.name;
  }

  const parts = e.source.replace(/\\/g, "/").split("/");
  const at    = parts.lastIndexOf("plugins");
  const group = at >= 0 ? parts[at + 1] : undefined;

  if (group === "synced") {
    return `${e.name}@synced`;
  }

  if (group === "cache" && parts[at + 2] && parts[at + 3]) {
    return `${parts[at + 3]}@${parts[at + 2]}`;
  }

  return e.name;
}

/** The name a skill or command is called by in Claude Code: a command in a subfolder is `folder:name`. */
const claudeSkillName = (e: Pick<CapabilityEntry, "name">): string => e.name.replace(/\//g, ":");

/** A plugin's own name, without the marketplace. */
const pluginName = (name: string): string => name.split("@")[0]!;

/** What Claude Code is told to leave out. MultiFox's MCP servers reach it under their own names. */
export function claudeSwitches(entries: Entry[]): ClaudeSwitches {
  const settings: ClaudeSwitches["settings"] = {};
  const disallowed = new Set<string>();

  for (const e of entries) {
    if (!e.off || (e.owner !== "claude" && e.owner !== "multifox")) {
      continue;
    }

    if (e.kind === "mcp-tool") {
      const { server, tool } = serverTool(e.name);

      disallowed.add(claudeMcp(server, tool));

      continue;
    }

    if (e.owner !== "claude") {
      continue;
    }

    if (e.kind === "builtin") {
      disallowed.add(e.name);
    } else if (e.kind === "skill" || e.kind === "command") {
      (settings.skillOverrides ??= {})[claudeSkillName(e)] = "off";
    } else if (e.kind === "plugin") {
      (settings.enabledPlugins ??= {})[claudePluginId(e)] = false;
    } else if (e.kind === "mcp") {
      (settings.deniedMcpServers ??= []).push({ serverName: e.name });
      disallowed.add(claudeMcp(e.name));
    }
  }

  return { settings, disallowed: [...disallowed] };
}

/** What the Copilot runtime is told to leave out. MultiFox's MCP servers reach it under their own names. */
export function copilotSwitches(entries: Entry[]): CopilotSwitches {
  const out: CopilotSwitches = { disabledSkills: [], disabledMcpServers: [], excludedTools: [] };
  const excluded             = new Set<string>();

  for (const e of entries) {
    if (!e.off || (e.owner !== "copilot" && e.owner !== "multifox")) {
      continue;
    }

    if (e.kind === "mcp-tool") {
      const { server, tool } = serverTool(e.name);

      excluded.add(`${server}-${tool}`);

      continue;
    }

    if (e.owner !== "copilot") {
      continue;
    }

    if (e.kind === "builtin") {
      for (const t of COPILOT_TOOLS[e.name] ?? [e.name]) {
        excluded.add(t);
      }
    } else if (e.kind === "skill") {
      out.disabledSkills.push(e.name);
    } else if (e.kind === "mcp") {
      out.disabledMcpServers.push(e.name);
    }
  }

  out.excludedTools = [...excluded];

  return out;
}

/** A string field of a tool call's input. */
function field(input: unknown, key: string): string | undefined {
  const v = input && typeof input === "object" ? (input as Record<string, unknown>)[key] : undefined;

  return typeof v === "string" ? v : undefined;
}

/**
 * The entry that is off which a tool call of an agent on `provider` would use, or undefined. Built-in
 * tools of that provider, MCP servers and tools, custom tools, and for Claude Code the skills,
 * commands, plugins and subagents it reaches through its Skill and Agent tools.
 */
export function offEntryFor<E extends Entry>(
  entries: E[],
  provider: ItemOwner,
  toolName: string,
  input: unknown,
): E | undefined {
  const off = entries.filter((e) => e.off);

  if (!off.length) {
    return undefined;
  }

  // Claude Code calls MultiFox's own tools through the harness server.
  const name = toolName.startsWith("mcp__multifox__") ? toolName.slice("mcp__multifox__".length) : toolName;

  if (name.startsWith("mcp__")) {
    const call = plain(name).slice(0, 64);

    return off.find((e) => {
      if (e.kind === "mcp-tool") {
        const { server, tool } = serverTool(e.name);

        return claudeMcp(server, tool) === call;
      }

      return e.kind === "mcp" && call.startsWith(`${claudeMcp(e.name)}__`);
    });
  }

  if (provider === "claude" && name === "Skill") {
    const skill = field(input, "skill")?.replace(/^\//, "");

    return skill ? offClaudeNamed(off, skill, ["skill", "command"]) : undefined;
  }

  if (provider === "claude" && (name === "Agent" || name === "Task")) {
    const agent = field(input, "subagent_type");

    return agent ? offClaudeNamed(off, agent, ["agent"]) : undefined;
  }

  const builtin = provider === "copilot" ? (COPILOT_PERMISSION[name] ?? name) : name;

  return off.find(
    (e) =>
      (e.kind === "builtin" && e.owner === provider && e.name === builtin) ||
      (e.owner === "multifox" && (e.kind === "tool" || e.kind === "script") && e.name === name),
  );
}

/** A Claude skill, command or subagent by the name it is called with; `plugin:name` is off with its plugin. */
function offClaudeNamed<E extends Entry>(off: E[], called: string, kinds: Array<E["kind"]>): E | undefined {
  const own = off.find((e) => e.owner === "claude" && kinds.includes(e.kind) && claudeSkillName(e) === called);

  if (own || !called.includes(":")) {
    return own;
  }

  const plugin = called.slice(0, called.indexOf(":"));

  return off.find((e) => e.owner === "claude" && e.kind === "plugin" && pluginName(e.name) === plugin);
}
