import { readdirSync, rmSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { builtinModules, createRequire } from "node:module";
import YAML from "yaml";
import { z, type ZodRawShape } from "zod";
import type { MultiFoxPaths } from "../config/paths";
import type { PortableTool } from "../core/types";
import { projectTrusted, projectTrustedNow, preservingTrust } from "../config/trust";
import { HARNESS_TOOLS } from "../providers/policy";
import { contains, realPath } from "../core/path-guard";
import { formatShell } from "../providers/builtin-tools";
import { localToolHost, type ToolHost } from "../sandbox/tool-host";
import { checkItemName, readText, writeText, existsSync } from "./fs-utils";
import { parseYamlMapping, zodIssues } from "./frontmatter";
import { renderWithEnv, type Rendered } from "../core/shell-args";
import type { BashSettings } from "../core/env";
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

/** Script tool file extensions, in the order an extensionless import tries them. */
const SCRIPT_EXTS = [".ts", ".mts", ".mjs", ".js", ".cjs"];
const isScript    = (file: string) => SCRIPT_EXTS.some((e) => file.endsWith(e));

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

    if (!/\.ya?ml$/.test(file) && !isScript(file)) {
      continue;
    }

    // A dangling link or an unreadable entry is skipped, not a reason for every spawn to fail.
    let isDir: boolean;

    try {
      isDir = statSync(full).isDirectory();
    } catch {
      out.problems.push(`${scope} tool ${file}: cannot be read (a broken link?)`);

      continue;
    }

    if (isDir) {
      continue;
    }

    const base  = file.replace(/\.[^.]+$/, "");
    const label = `${scope} tool ${file}`;

    if (isScript(file)) {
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

    const raw = parseYamlMapping(readText(full) ?? "");

    if (raw.error) {
      out.problems.push(`${label}: ${raw.error}`);

      continue;
    }

    const parsed = ShellToolSchema.safeParse(raw.data);

    if (!parsed.success) {
      out.problems.push(`${label}: ${zodIssues(parsed.error.issues)}`);

      continue;
    }

    const name = parsed.data.name ?? base;

    if (!TOOL_NAME_RE.test(name) || RESERVED.has(name)) {
      out.problems.push(`${label}: '${name}' is not usable as a tool name (letters, digits and _, not a built-in)`);

      continue;
    }

    const unknown = placeholders(parsed.data.command).filter((u) => !(u in parsed.data.args));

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

/** Every tool file of both scopes, untrusted project ones included: for reading them, never running them. */
export function allToolDefs(paths: MultiFoxPaths): ToolDef[] {
  return [...loadDir(paths.global.tools, "global").defs, ...loadDir(paths.project.tools, "project").defs];
}

/** global <- project (project wins by name). Project tools run code, so they wait for trust. */
export function listTools(paths: MultiFoxPaths, trusted = projectTrusted(paths)): ToolDef[] {
  const byName = new Map<string, ToolDef>();

  for (const t of loadDir(paths.global.tools, "global").defs) {
    byName.set(t.name, t);
  }

  if (trusted) {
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

/** A `{{name}}` argument placeholder in a shell tool's command. */
const PLACEHOLDER = /\{\{\s*([A-Za-z_]\w*)\s*\}\}/g;

/** The argument names a shell tool's command uses, each once, in order. */
export function placeholders(command: string): string[] {
  return [...new Set([...command.matchAll(PLACEHOLDER)].map((m) => m[1]!))];
}

/**
 * Fill the {{placeholders}} of a command. Each argument goes into an environment variable
 * (`MF_ARG_<NAME>`) and the command refers to it, so no value is ever parsed as shell syntax,
 * whatever quotes it contains (see core/shell-args.ts).
 */
export function renderCommand(
  def: Pick<ToolDef, "command" | "args">,
  input: Record<string, unknown>,
  shell?: string,
): Rendered {
  return renderWithEnv(
    def.command ?? "",
    PLACEHOLDER,
    shell,
    (m) => {
      const key   = m[1]!;
      const spec  = def.args?.[key];
      const value = input[key] ?? spec?.default;

      if (value === undefined || value === null) {
        if (spec?.required) {
          throw new Error(`Missing argument '${key}'`);
        }

        return undefined;
      }

      return String(value);
    },
    (m) => `MF_ARG_${m[1]!.toUpperCase()}`,
  );
}

export interface CustomToolContext {
  cwd: string;
  agentName: string;
  bash: BashSettings;

  /** Where the tools run: on this machine (default) or inside the sandbox. */
  host?: ToolHost;

  /** Why a tool file must not load (the security scan flagged it), or undefined. */
  blocked?: (file: string) => string | undefined;

  /** Whether the user turned a tool file off in /capabilities: left out without a problem line. */
  off?: (file: string) => boolean;
}

function shellTool(def: ToolDef, ctx: CustomToolContext): PortableTool {
  const host = ctx.host ?? localToolHost;

  return {
    name:        def.name,
    description: def.description,
    shape:       shapeOf(def.args ?? {}),
    custom:      true,
    async handler(input, signal) {
      // Rendered for the shell that runs it: in the sandbox that is bash, whatever the host uses.
      const shell            = host.shellFor(ctx.bash.shell, "agent");
      const { command, env } = renderCommand(def, input ?? {}, shell);
      const timeoutMs        = def.timeoutMs ?? ctx.bash.timeoutMs;

      return formatShell(
        await host.shell({ command, cwd: ctx.cwd, shell, timeoutMs, bash: ctx.bash, extra: env, signal }),
        timeoutMs,
      );
    },
  };
}

/** The file a relative import names: as written, or with one of the script extensions or `/index`. */
function importedFile(abs: string): string | undefined {
  const tries = [abs, ...SCRIPT_EXTS.map((e) => `${abs}${e}`), ...SCRIPT_EXTS.map((e) => join(abs, `index${e}`))];

  return tries.find((p) => {
    try {
      return statSync(p).isFile();
    } catch {
      return false;
    }
  });
}

/**
 * A project script tool may only import files and packages inside `.multifox/tools/` (and Node's
 * built-in modules): trust pins those, while a file elsewhere in the repo (its `node_modules`
 * included) can be edited by an agent and would then run inside MultiFox the next time tools load.
 * Files it imports are checked the same way, all the way down. Imports built at run time cannot be
 * checked, so they are refused.
 */
export function outsideImports(file: string, toolsRoot: string, seen = new Set<string>()): string[] {
  if (seen.has(file)) {
    return [];
  }

  seen.add(file);

  const text          = readText(file) ?? "";
  const bad: string[] = [];

  const spec =
    /\b(?:import|export)\s[^'"`;]*?from\s*(['"`])([^'"`]+)\1|\bimport\s*(['"`])([^'"`]+)\3|\b(?:import|require)\s*\(\s*(['"`])([^'"`]+)\5\s*\)/g;

  for (const m of text.matchAll(spec)) {
    const target = m[2] ?? m[4] ?? m[6] ?? "";

    if (target.includes("${")) {
      bad.push(target);

      continue;
    }

    if (!/^(file:|\.|[\\/]|[a-z]:[\\/])/i.test(target)) {
      // A package: Node's own, or one installed under the tools folder (pinned by trust).
      if (!packageInside(target, file, toolsRoot)) {
        bad.push(target);
      }

      continue;
    }

    let abs: string;

    try {
      abs = target.startsWith("file:")
        ? fileURLToPath(target)
        : isAbsolute(target)
          ? target
          : resolve(dirname(file), target);
    } catch {
      bad.push(target);

      continue;
    }

    if (!contains(toolsRoot, abs)) {
      bad.push(target);

      continue;
    }

    // What that file imports counts too.
    const next = importedFile(abs);

    if (next && isScript(next)) {
      bad.push(...outsideImports(next, toolsRoot, seen));
    }
  }

  // import(x) / require(x) with anything but a plain string literal.
  for (const m of text.matchAll(/\b(?:import|require)\s*\(\s*(?!(['"])[^'"]*\1\s*\))[^)\s]/g)) {
    bad.push(m[0]);
  }

  return bad;
}

/** Whether a package import is a Node built-in or resolves to a file inside the tools folder. */
function packageInside(name: string, from: string, toolsRoot: string): boolean {
  const bare = name.replace(/^node:/, "");

  if (name.startsWith("node:") || builtinModules.includes(bare.split("/")[0]!)) {
    return true;
  }

  try {
    // Node answers with the real path, so the tools folder is compared by its real path too: the
    // project may be opened through a link. A package linked in from elsewhere still counts as outside.
    const at   = realPath(createRequire(from).resolve(name));
    const root = realPath(resolve(toolsRoot));

    if (!at || !root) {
      return false;
    }

    return contains(root, at);
  } catch {
    return false; // not found from there (or ESM-only without a require entry): refused
  }
}

async function scriptTool(def: ToolDef, ctx: CustomToolContext, toolsRoot?: string): Promise<PortableTool> {
  if (toolsRoot) {
    const bad = outsideImports(def.file, toolsRoot);

    if (bad.length) {
      throw new Error(
        `imports from outside .multifox/tools/ are not allowed (${bad.join(", ")}): copy the module into the tools folder, or install the package there (.multifox/tools/node_modules)`,
      );
    }
  }

  // In sandbox mode the module is imported inside the sandbox, never in MultiFox itself.
  const script = await (ctx.host ?? localToolHost).loadScript(def.file);

  return {
    name:        def.name,
    description: script.description,
    shape:       script.shape,
    custom:      true,
    handler:     (input, signal) => script.run(input ?? {}, { cwd: ctx.cwd, agent: ctx.agentName }, signal),
  };
}

/** Turn the tool files into tools an agent can call. A tool that fails to load is reported, not fatal. */
export async function buildCustomTools(
  paths: MultiFoxPaths,
  host: CustomToolContext,
  only?: string[],
): Promise<{ tools: PortableTool[]; problems: string[] }> {
  const tools: PortableTool[] = [];
  const problems: string[]    = [];

  // Fresh hash: a tool file changed after /trust (by an agent's shell, say) doesn't load.
  for (const def of listTools(paths, projectTrustedNow(paths))) {
    if (only && !only.includes(def.name)) {
      continue;
    }

    if (host.off?.(def.file)) {
      continue;
    }

    // A flagged script is never imported, a flagged shell tool never offered.
    const block = host.blocked?.(def.file);

    if (block) {
      problems.push(`${block}; it was not loaded`);

      continue;
    }

    try {
      tools.push(
        def.kind === "shell"
          ? shellTool(def, host)
          : await scriptTool(def, host, def.scope === "project" ? paths.project.tools : undefined),
      );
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

  /** `keepTrust: false` (drafted tools) leaves the project untrusted until the user reviews it and runs /trust. */
  opts: { keepTrust?: boolean } = {},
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

  if (scope !== "project") {
    return write();
  }

  if (opts.keepTrust !== false) {
    return preservingTrust(paths, write);
  }

  const out = write();

  projectTrustedNow(paths); // refresh the cached flag, so the UI shows the project needs /trust

  return out;
}

export function removeTool(paths: MultiFoxPaths, name: string, scope: Scope = "project"): boolean {
  checkItemName("tool", name);

  const write = () => {
    let removed = false;

    for (const ext of [".yaml", ".yml", ...SCRIPT_EXTS]) {
      const file = join(dirFor(paths, scope), `${name}${ext}`);

      if (existsSync(file)) {
        rmSync(file);
        removed = true;
      }
    }

    return removed;
  };

  return scope === "project" ? preservingTrust(paths, write) : write();
}
