import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import YAML from "yaml";
import { z, type ZodRawShape } from "zod";
import type { MultiFoxPaths } from "../config/paths";
import type { PortableTool } from "../core/types";
import { projectTrusted, preservingTrust } from "../config/trust";
import { HARNESS_TOOLS } from "../providers/policy";
import { runShell } from "../providers/builtin-tools";
import { readText, writeText, existsSync } from "./fs-utils";
import { zodIssues } from "./frontmatter";
import type { Scope } from "./agents";

const TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

const RESERVED = new Set([
  ...HARNESS_TOOLS,
  "multifox_docs",
  "spawn_agent",
  "read_file",
  "write_file",
  "edit_file",
  "list_dir",
  "glob",
  "grep",
  "bash",
]);

const SCRIPT_EXT = /\.(mjs|js|cjs|ts|mts)$/;

const ArgSchema = z.object({
  type:        z.enum(["string", "number", "boolean"]).default("string"),
  description: z.string().optional(),
  required:    z.boolean().default(true),
  default:     z.union([z.string(), z.number(), z.boolean()]).optional(),
});

const ShellToolSchema = z.object({
  name:        z.string().optional(),
  description: z.string().min(1, "needs a description so the agent knows when to call it"),
  command:     z.string().min(1),
  args:        z.record(z.string(), ArgSchema).default({}),
  timeoutMs:   z.number().int().positive().optional(),
});

export interface ToolDef {
  name: string;
  scope: Scope;

  /** `shell` = YAML command template, `script` = a module exporting `run`. */
  kind: "shell" | "script";
  file: string;
  description: string;

  /** Shell tools: the command template. */
  command?: string;
  args?: z.infer<typeof ShellToolSchema>["args"];
  timeoutMs?: number;
}

interface Loaded {
  defs: ToolDef[];
  problems: string[];
}

function dirFor(paths: MultiFoxPaths, scope: Scope): string {
  return scope === "global" ? paths.global.tools : paths.project.tools;
}

function loadDir(dir: string, scope: Scope): Loaded {
  const out: Loaded = { defs: [], problems: [] };

  if (!existsSync(dir)) {
    return out;
  }

  for (const file of readdirSync(dir).sort()) {
    const full = join(dir, file);

    if (!/\.ya?ml$/.test(file) && !SCRIPT_EXT.test(file)) {
      continue;
    }

    if (statSync(full).isDirectory()) {
      continue;
    }

    const base  = file.replace(/\.[^.]+$/, "");
    const label = `${scope} tool ${file}`;

    if (SCRIPT_EXT.test(file)) {
      if (!TOOL_NAME_RE.test(base) || RESERVED.has(base)) {
        out.problems.push(
          `${label}: file name '${base}' is not usable as a tool name (letters, digits and _, not a built-in)`,
        );

        continue;
      }

      out.defs.push({
        name: base,
        scope,
        kind:        "script",
        file:        full,
        description: "(script tool; description comes from the module)",
      });

      continue;
    }

    let raw: unknown;

    try {
      raw = YAML.parse(readText(full) ?? "") ?? {};
    } catch (e) {
      out.problems.push(`${label}: invalid YAML: ${(e as Error).message.split("\n")[0]}`);

      continue;
    }

    const parsed = ShellToolSchema.safeParse(raw);

    if (!parsed.success) {
      out.problems.push(`${label}: ${zodIssues(parsed.error.issues)}`);

      continue;
    }

    const name = parsed.data.name ?? base;

    if (!TOOL_NAME_RE.test(name) || RESERVED.has(name)) {
      out.problems.push(`${label}: '${name}' is not usable as a tool name (letters, digits and _, not a built-in)`);

      continue;
    }

    const used    = new Set([...parsed.data.command.matchAll(/\{\{\s*([A-Za-z_]\w*)\s*\}\}/g)].map((m) => m[1]!));
    const unknown = [...used].filter((u) => !(u in parsed.data.args));

    if (unknown.length) {
      out.problems.push(`${label}: command uses {{${unknown.join("}}, {{")}}} but args does not declare it`);

      continue;
    }

    out.defs.push({
      name,
      scope,
      kind:        "shell",
      file:        full,
      description: parsed.data.description,
      command:     parsed.data.command,
      args:        parsed.data.args,
      timeoutMs:   parsed.data.timeoutMs,
    });
  }

  return out;
}

/** global <- project (project wins by name). Project tools run code, so they wait for trust. */
export function listTools(paths: MultiFoxPaths): ToolDef[] {
  const byName = new Map<string, ToolDef>();

  for (const t of loadDir(paths.global.tools, "global").defs) {
    byName.set(t.name, t);
  }

  if (projectTrusted(paths)) {
    for (const t of loadDir(paths.project.tools, "project").defs) {
      byName.set(t.name, t);
    }
  }

  return [...byName.values()];
}

/** Tool files that could not be used, and project tools held back until the project is trusted. */
export function toolProblems(paths: MultiFoxPaths): string[] {
  const project = loadDir(paths.project.tools, "project");
  const out     = [...loadDir(paths.global.tools, "global").problems, ...project.problems];

  if (project.defs.length && !projectTrusted(paths)) {
    out.push(
      `${project.defs.length} project tool${project.defs.length === 1 ? "" : "s"} not loaded: trust this project first (run \`multifox trust\`)`,
    );
  }

  return out;
}

/** Quote one value for the shell that will run the command. */
export function quoteArg(value: string, shell?: string): string {
  const sh = shell ?? (process.platform === "win32" ? "powershell.exe" : "/bin/bash");

  if (/powershell|pwsh/i.test(sh)) {
    return `'${value.replace(/'/g, "''")}'`;
  }

  if (/cmd(\.exe)?$/i.test(sh)) {
    return `"${value.replace(/"/g, '""')}"`;
  }

  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function shapeOf(args: NonNullable<ToolDef["args"]>): ZodRawShape {
  const shape: Record<string, z.ZodTypeAny> = {};

  for (const [k, a] of Object.entries(args)) {
    let s: z.ZodTypeAny = a.type === "number" ? z.number() : a.type === "boolean" ? z.boolean() : z.string();

    if (a.description) {
      s = s.describe(a.description);
    }

    shape[k] = a.required && a.default === undefined ? s : s.optional();
  }

  return shape;
}

/** Fill the {{placeholders}} of a command, each value shell-quoted. */
export function renderCommand(
  def: Pick<ToolDef, "command" | "args">,
  input: Record<string, unknown>,
  shell?: string,
): string {
  return (def.command ?? "").replace(/\{\{\s*([A-Za-z_]\w*)\s*\}\}/g, (_, key: string) => {
    const spec  = def.args?.[key];
    const value = input[key] ?? spec?.default;

    if (value === undefined || value === null) {
      if (spec?.required) {
        throw new Error(`Missing argument '${key}'`);
      }

      return "";
    }

    return quoteArg(String(value), shell);
  });
}

export interface ToolHost {
  cwd: string;
  agentName: string;
  bash: { shell?: string; timeoutMs: number; passSecrets?: boolean };
}

function shellTool(def: ToolDef, host: ToolHost): PortableTool {
  return {
    name:        def.name,
    description: def.description,
    shape:       shapeOf(def.args ?? {}),
    async handler(input) {
      const command = renderCommand(def, input ?? {}, host.bash.shell);

      return runShell(command, host.cwd, host.bash.shell, def.timeoutMs ?? host.bash.timeoutMs, host.bash.passSecrets);
    },
  };
}

/**
 * A script tool's `inputSchema` is either a zod object, or a plain map of
 * `{ arg: "string" | "number" | "boolean" }` where a trailing `?` makes the argument optional.
 */
function scriptShape(schema: unknown): ZodRawShape {
  if (!schema || typeof schema !== "object") {
    return {};
  }

  const s = schema as { shape?: unknown };

  if (s.shape && typeof s.shape === "object") {
    return s.shape as ZodRawShape;
  }

  const shape: Record<string, z.ZodTypeAny> = {};

  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (typeof v === "string") {
      const optional = v.endsWith("?");
      const type     = v.replace(/\?$/, "");

      if (!["string", "number", "boolean"].includes(type)) {
        throw new Error(`inputSchema.${k}: unknown type '${v}'`);
      }

      const base = type === "number" ? z.number() : type === "boolean" ? z.boolean() : z.string();

      shape[k] = optional ? base.optional() : base;
    } else if (v && typeof (v as { safeParse?: unknown }).safeParse === "function") {
      shape[k] = v as z.ZodTypeAny;
    } else {
      throw new Error(`inputSchema.${k}: use a zod type or "string" | "number" | "boolean"`);
    }
  }

  return shape;
}

async function scriptTool(def: ToolDef, host: ToolHost): Promise<PortableTool> {
  // The mtime in the URL makes an edited file load fresh instead of the cached module.
  const url = `${pathToFileURL(def.file).href}?v=${statSync(def.file).mtimeMs}`;
  const mod = (await import(url)) as Record<string, unknown>;
  const exp = (mod.default && typeof mod.default === "object" ? mod.default : mod) as Record<string, unknown>;

  if (typeof exp.run !== "function") {
    throw new Error("must export `run(args, ctx)` (as default export or named export)");
  }

  if (typeof exp.description !== "string" || !exp.description) {
    throw new Error("must export a `description` so the agent knows when to call it");
  }

  const run = exp.run as (args: unknown, ctx: { cwd: string; agent: string }) => unknown;

  return {
    name:        def.name,
    description: exp.description,
    shape:       scriptShape(exp.inputSchema),
    async handler(input) {
      const out = await run(input ?? {}, { cwd: host.cwd, agent: host.agentName });

      return typeof out === "string" ? out : (JSON.stringify(out ?? "") ?? "");
    },
  };
}

/** Turn the tool files into tools an agent can call. A tool that fails to load is reported, not fatal. */
export async function buildCustomTools(
  paths: MultiFoxPaths,
  host: ToolHost,
  only?: string[],
): Promise<{ tools: PortableTool[]; problems: string[] }> {
  const tools: PortableTool[] = [];
  const problems: string[]    = [];

  for (const def of listTools(paths)) {
    if (only && !only.includes(def.name)) {
      continue;
    }

    try {
      tools.push(def.kind === "shell" ? shellTool(def, host) : await scriptTool(def, host));
    } catch (e) {
      problems.push(`tool ${def.name} (${def.file}): ${(e as Error).message}`);
    }
  }

  return { tools, problems };
}

/** Writes a YAML shell tool. Script tools are plain files the user writes. */
export function saveShellTool(
  paths: MultiFoxPaths,
  tool: {
    name: string;
    description: string;
    command: string;
    args?: Record<
      string,
      { type?: string; description?: string; required?: boolean; default?: string | number | boolean }
    >;
  },
  scope: Scope = "project",
): string {
  if (!TOOL_NAME_RE.test(tool.name) || RESERVED.has(tool.name)) {
    throw new Error(`'${tool.name}' is not usable as a tool name (letters, digits and _, not a built-in)`);
  }

  const parsed = ShellToolSchema.safeParse(tool);

  if (!parsed.success) {
    throw new Error(zodIssues(parsed.error.issues));
  }

  const file = join(dirFor(paths, scope), `${tool.name}.yaml`);

  const write = () => {
    writeText(
      file,
      YAML.stringify({
        description: tool.description,
        command:     tool.command,
        ...(tool.args && Object.keys(tool.args).length ? { args: tool.args } : {}),
      }),
    );

    return file;
  };

  return scope === "project" ? preservingTrust(paths, write) : write();
}

export function removeTool(paths: MultiFoxPaths, name: string, scope: Scope = "project"): boolean {
  const write = () => {
    let removed = false;

    for (const ext of ["yaml", "yml", "mjs", "js", "cjs", "ts", "mts"]) {
      const file = join(dirFor(paths, scope), `${name}.${ext}`);

      if (existsSync(file)) {
        rmSync(file);
        removed = true;
      }
    }

    return removed;
  };

  return scope === "project" ? preservingTrust(paths, write) : write();
}
