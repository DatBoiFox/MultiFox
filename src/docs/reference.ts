import { z } from "zod";
import { commands } from "../commands";
import { KEY_HELP, KEY_PLACES, keysFor, type KeyHelp, type KeyPlace } from "../commands/keys";
import { AgentDefSchema, ConfigSchema, ModeDefSchema, ProviderDefSchema } from "../config/schema";
import { createCollabTools } from "../core/collab-tools";
import { builtinTools } from "../providers/builtin-tools";
import { BUILTIN_PROVIDERS } from "../registry/providers";
import { BUILTIN_MODES } from "../registry/modes";
import type { PortableTool } from "../core/types";
import { BUILTIN_AGENTS } from "../registry/agents";
import { ContextStore, recallTool } from "../core/context-store";

const NOTE = "<!-- Generated from the code by `npm run docs`. -->";

const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");

function table(head: string[], rows: string[][]): string {
  return [
    `| ${head.join(" | ")} |`,
    `|${head.map(() => "---").join("|")}|`,
    ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`),
  ].join("\n");
}

export function commandsReference(): string {
  const groups = [...new Set(commands.map((c) => c.group))];

  const out = [
    NOTE,
    "# Commands",
    "",
    "Type these in the prompt. Anything without a leading `/` goes to the agent in the current window. `/help <command>` shows one of them in the TUI.",
  ];

  for (const g of groups) {
    out.push("", `## ${g}`);

    for (const c of commands.filter((x) => x.group === g)) {
      const desc = /[.!?)]$/.test(c.description) ? c.description : `${c.description}.`;

      out.push(
        "",
        `### /${c.name}`,
        "",
        `\`${c.usage}\``,
        "",
        desc + (c.aliases?.length ? ` Aliases: ${c.aliases.map((a) => `\`/${a}\``).join(", ")}.` : ""),
      );

      if (c.pick) {
        out.push("", "Run without an argument it opens a picker.");
      }
    }
  }

  return out.join("\n") + "\n";
}

interface JsonProp {
  type?: string | string[];
  enum?: unknown[];
  default?: unknown;
  description?: string;
  properties?: Record<string, JsonProp>;
  required?: string[];
  items?: JsonProp;
  anyOf?: JsonProp[];
  additionalProperties?: JsonProp | boolean;
}

function typeOf(p: JsonProp): string {
  if (p.enum) {
    return p.enum.map((v) => JSON.stringify(v)).join(" | ");
  }

  if (p.anyOf) {
    return [...new Set(p.anyOf.map(typeOf))].join(" | ");
  }

  if (p.type === "array") {
    return `${p.items ? typeOf(p.items) : "any"}[]`;
  }

  if (p.type === "object" && typeof p.additionalProperties === "object") {
    return `map of ${typeOf(p.additionalProperties)}`;
  }

  return Array.isArray(p.type) ? p.type.join(" | ") : (p.type ?? "any");
}

/** Flatten a JSON schema object into rows, one per (nested) key. */
function schemaRows(schema: JsonProp, prefix = ""): string[][] {
  const rows: string[][] = [];

  for (const [key, p] of Object.entries(schema.properties ?? {})) {
    const name = prefix + key;

    if (p.type === "object" && p.properties) {
      rows.push(...schemaRows(p, `${name}.`));

      continue;
    }

    const def =
      p.default === undefined ? (schema.required?.includes(key) ? "required" : "") : `\`${JSON.stringify(p.default)}\``;

    rows.push([`\`${name}\``, typeOf(p), def, p.description ?? ""]);
  }

  return rows;
}

function schemaTable(schema: z.ZodType): string {
  const json = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as JsonProp;
  const rows = schemaRows(json);

  // A Notes column only when some key has a description.
  return rows.some((r) => r[3])
    ? table(["Key", "Type", "Default", "Notes"], rows)
    : table(
        ["Key", "Type", "Default"],
        rows.map((r) => r.slice(0, 3)),
      );
}

export function configReference(): string {
  return [
    NOTE,
    "# Configuration",
    "",
    "Settings merge in this order, later wins: built-in defaults, `~/.multifox/config.yaml`, `<project>/.multifox/config.yaml`, command line flags. `/config <key> <value> [--global]` edits them; files are watched, so no restart is needed.",
    "",
    "## config.yaml",
    "",
    schemaTable(ConfigSchema),
    "",
    "## Agent definition",
    "",
    "A file `agents/<name>.md` (frontmatter, the body is the system prompt) or `agents/<name>.yaml`.",
    "",
    schemaTable(AgentDefSchema),
    "",
    "## Mode definition",
    "",
    "A file `modes/<name>.md`: frontmatter, the body is the prompt added while the mode is on.",
    "",
    schemaTable(ModeDefSchema),
    "",
    "## Provider definition",
    "",
    "An entry under `providers:` in `providers.yaml`.",
    "",
    schemaTable(ProviderDefSchema),
    "",
  ].join("\n");
}

function toolRows(tools: PortableTool[]): string[][] {
  return tools.map((t) => [
    `\`${t.name}\``,
    t.description,
    Object.keys(t.shape)
      .map((k) => `\`${k}\``)
      .join(", "),
  ]);
}

export function toolsReference(): string {
  const none = undefined as never;

  // Only names, descriptions and shapes are read; no handler runs.
  const files = builtinTools({ cwd: ".", checkWrite: () => ({ ok: true }), bash: none });

  // The agents every installation has, so descriptions that list them read as they will.
  const collab = createCollabTools(
    { agentDefs: () => BUILTIN_AGENTS, config: { limits: { maxDelegationDepth: 2 } } } as never,
    { spec: { role: "lead" }, depth: 0 } as never,
  );

  const recall = recallTool(new ContextStore("."));
  const lead   = new Set(["delegate_task", "wait_for_agent"]);

  return [
    NOTE,
    "# Tools",
    "",
    "## Collaboration tools",
    "",
    "Every agent gets these, whatever its provider. `delegate_task` and `wait_for_agent` are for leads only.",
    "",
    table(["Tool", "What it does", "Arguments"], toolRows(collab.filter((t) => !lead.has(t.name)))),
    "",
    "### Lead only",
    "",
    table(["Tool", "What it does", "Arguments"], toolRows(collab.filter((t) => lead.has(t.name)))),
    "",
    "## File and shell tools",
    "",
    "Agents on Claude and Copilot bring their own. MultiFox provides these for OpenAI-compatible (BYOM) agents.",
    "",
    table(["Tool", "What it does", "Arguments"], toolRows(files)),
    "",
    "## Context tools (BYOM)",
    "",
    "OpenAI-compatible agents also get these. `recall` brings back output the harness cleared to save context; `mcp_load_tools` appears when the MCP servers have many tools, whose schemas are then loaded on request.",
    "",
    table(
      ["Tool", "What it does", "Arguments"],
      [
        ...toolRows([recall]),
        [
          "`mcp_load_tools`",
          "Load the full schemas of MCP tools by name (or a short search query); they become callable on the next step. Its description lists the tools there are.",
          "`names`, `query`",
        ],
      ],
    ),
    "",
  ].join("\n");
}

export function keybindingsReference(): string {
  const keyTable = (keys: KeyHelp[]) =>
    table(
      ["Keys", "Action"],
      keys.map((k) => [`\`${k.keys}\``, k.what]),
    );

  const places = (Object.keys(KEY_PLACES) as KeyPlace[]).filter((p) => keysFor(p).here.length);

  return [
    NOTE,
    "# Keybindings",
    "",
    "Press `?` with an empty prompt to see the keys of the screen you are on.",
    "",
    "## Everywhere",
    "",
    keyTable(KEY_HELP.filter((k) => !k.on)),
    "",
    ...places.flatMap((p) => [`## On the screen: ${KEY_PLACES[p]}`, "", keyTable(keysFor(p).here), ""]),
  ].join("\n");
}

export function providersReference(): string {
  const rows = Object.entries(BUILTIN_PROVIDERS).map(([name, p]) => [
    `\`${name}\``,
    p.type,
    p.defaultModel ?? "provider default",
    (p.models ?? []).join(", "),
  ]);

  return [
    NOTE,
    "# Providers",
    "",
    "Built in. Add your own OpenAI-compatible endpoint with `multifox provider add` or `/den add`.",
    "",
    table(["Name", "Adapter", "Default model", "Models"], rows),
    "",
    "## Modes",
    "",
    table(
      ["Mode", "Does", "Permissions"],
      BUILTIN_MODES.map((m) => [`\`${m.name}\``, m.description, m.permissions ?? "unchanged"]),
    ),
    "",
  ].join("\n");
}

/** File name under docs/reference/ -> contents. */
export function generateReference(): Record<string, string> {
  return {
    "commands.md":    commandsReference(),
    "config.md":      configReference(),
    "tools.md":       toolsReference(),
    "keybindings.md": keybindingsReference(),
    "providers.md":   providersReference(),
  };
}
