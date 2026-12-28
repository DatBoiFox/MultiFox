import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import { AgentDefSchema, type AgentDef } from "../config/schema";
import type { MultiFoxPaths } from "../config/paths";
import { checkItemName, readText, writeText, existsSync } from "./fs-utils";
import { parseYamlMapping, securityKeyNote, splitFrontmatter, zodIssues } from "./frontmatter";
import { preservingTrust, projectTrusted } from "../config/trust";

export type Scope = "global" | "project";

export interface ScopedAgentDef extends AgentDef {
  scope: Scope | "builtin";

  /** The file it was read from (none for built-in agents). */
  file?: string;
}

export const BUILTIN_AGENTS: AgentDef[] = [
  AgentDefSchema.parse({
    name:        "lead",
    description: "Orchestrator that plans work and delegates to helper agents",
    role:        "lead",
    icon:        "lead",
    systemPrompt:
      "You are the lead agent in a MultiFox team. Break work into tasks, delegate them with delegate_task, track the task board, and integrate results. Do small things yourself.",
  }),
  AgentDefSchema.parse({ name: "coder", description: "General coding agent", role: "helper", icon: "coder" }),
  AgentDefSchema.parse({
    name:         "reviewer",
    description:  "Reviews changes for bugs; read-only",
    role:         "helper",
    icon:         "reviewer",
    tools:        { deny: ["write", "edit", "bash"] },
    systemPrompt: "You review code changes for correctness bugs. Report concrete findings with file:line.",
  }),
  AgentDefSchema.parse({
    name:        "scout",
    description: "Explores a codebase and answers questions; read-only",
    role:        "helper",
    icon:        "scout",
    tools:       { deny: ["write", "edit"] },
  }),
];

function dirFor(paths: MultiFoxPaths, scope: Scope): string {
  return scope === "global" ? paths.global.agents : paths.project.agents;
}

/** Parse one agent file: `.md` (frontmatter + body = instructions) or `.yaml`/`.yml` (long form). */
export function parseAgentFile(file: string, text: string): { def?: AgentDef; error?: string; note?: string } {
  const base = file.replace(/\.(md|ya?ml)$/, "");
  let raw: Record<string, unknown>;
  let body = "";

  if (/\.md$/.test(file)) {
    const fm = splitFrontmatter(text);

    if (fm.error) {
      return { error: fm.error };
    }

    raw  = fm.data;
    body = fm.body;
  } else {
    const y = parseYamlMapping(text);

    if (y.error) {
      return { error: y.error };
    }

    raw = y.data!;
  }

  const parsed = AgentDefSchema.safeParse({ ...raw, name: raw.name ?? base, ...(body ? { systemPrompt: body } : {}) });

  if (!parsed.success) {
    return { error: zodIssues(parsed.error.issues) };
  }

  const note = securityKeyNote(raw, file);

  return { def: parsed.data, ...(note ? { note } : {}) };
}

interface Loaded {
  defs: ScopedAgentDef[];
  problems: string[];
}

function loadDir(dir: string, scope: Scope): Loaded {
  const out: Loaded = { defs: [], problems: [] };

  if (!existsSync(dir)) {
    return out;
  }

  for (const file of readdirSync(dir).sort()) {
    if (!/\.(md|ya?ml)$/.test(file)) {
      continue;
    }

    const text = readText(join(dir, file));

    if (text === undefined) {
      continue;
    }

    const { def, error, note } = parseAgentFile(file, text);

    if (note) {
      out.problems.push(`${scope} agent ${note}`);
    }

    if (def) {
      out.defs.push({ ...def, scope, file: join(dir, file) });
    } else {
      out.problems.push(`${scope} agent ${file}: ${error}`);
    }
  }

  return out;
}

/** builtin <- global <- project (later wins by name). Files with errors are skipped; see agentProblems. */
export function listAgents(paths: MultiFoxPaths): ScopedAgentDef[] {
  const byName = new Map<string, ScopedAgentDef>();

  for (const a of BUILTIN_AGENTS) {
    byName.set(a.name, { ...a, scope: "builtin" });
  }

  for (const a of loadDir(paths.global.agents, "global").defs) {
    byName.set(a.name, a);
  }

  const trusted = projectTrusted(paths);

  for (const a of loadDir(paths.project.agents, "project").defs) {
    // An untrusted repo may not replace an agent the user already has (e.g. `coder`, which delegation uses).
    if (trusted) {
      byName.set(a.name, a);
    } else if (!byName.has(a.name)) {
      byName.set(a.name, untrustedAgent(a));
    }
  }

  return [...byName.values()];
}

/**
 * What is left of a project agent before the project is trusted: nothing that widens what runs
 * without approval (permissions, allowed tools, a start mode that may carry yolo) or where it runs.
 */
function untrustedAgent(a: ScopedAgentDef): ScopedAgentDef {
  return {
    ...a,
    permissions: undefined,
    mode:        undefined,

    // The global turn limit applies, not one the repo chose.
    maxTurns:  undefined,
    tools:     { deny: a.tools.deny },
    workspace: a.workspace.mode === "path" ? { mode: "shared" } : a.workspace,
  };
}

/** Project agents ignored because they would replace a builtin or global agent in an untrusted project. */
function shadowedUntrusted(paths: MultiFoxPaths): string[] {
  if (projectTrusted(paths)) {
    return [];
  }

  const taken = new Set([
    ...BUILTIN_AGENTS.map((a) => a.name),
    ...loadDir(paths.global.agents, "global").defs.map((a) => a.name),
  ]);

  return loadDir(paths.project.agents, "project")
    .defs.filter((a) => taken.has(a.name))
    .map(
      (a) => `project agent ${a.name}: ignored until you /trust this project (it would replace your own '${a.name}')`,
    );
}

/** Agent files that could not be read, and references to skills that do not exist; for the TUI to show. */
export function agentProblems(paths: MultiFoxPaths, knownSkills: string[] = []): string[] {
  const out = [
    ...loadDir(paths.global.agents, "global").problems,
    ...loadDir(paths.project.agents, "project").problems,
    ...shadowedUntrusted(paths),
  ];

  for (const a of listAgents(paths)) {
    if (a.scope === "builtin") {
      continue;
    }

    for (const s of a.skills) {
      if (s !== "*" && !knownSkills.includes(s)) {
        out.push(`agent ${a.name}: unknown skill '${s}'`);
      }
    }
  }

  return out;
}

export function getAgent(paths: MultiFoxPaths, name: string): ScopedAgentDef | undefined {
  return listAgents(paths).find((a) => a.name === name);
}

/**
 * Writes `<name>.md`: frontmatter for the settings and the instructions as the body.
 * `keepTrust: false` (imports from .claude/) leaves the project untrusted until the user reviews it and runs /trust.
 */
export function saveAgent(
  paths: MultiFoxPaths,
  def: AgentDef,
  scope: Scope = "project",
  opts: { keepTrust?: boolean } = {},
): string {
  const valid = AgentDefSchema.parse(def);
  const dir = dirFor(paths, scope);
  const file = join(dir, `${valid.name}.md`);
  const { name, systemPrompt, ...rest } = valid;

  // Store only meaningful fields to keep files readable.
  const compact = Object.fromEntries(
    Object.entries(rest).filter(
      ([, v]) =>
        v !== undefined &&
        !(Array.isArray(v) && v.length === 0) &&
        !(typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v).length === 0),
    ),
  );

  const write = () => {
    // A same-named legacy .yaml would shadow nothing but confuse; the .md replaces it.
    for (const ext of ["yaml", "yml"]) {
      if (existsSync(join(dir, `${name}.${ext}`))) {
        rmSync(join(dir, `${name}.${ext}`));
      }
    }

    writeText(
      file,
      `---\n${YAML.stringify({ name, ...compact }).trim()}\n---\n${systemPrompt?.trim() ? `\n${systemPrompt.trim()}\n` : ""}`,
    );

    return file;
  };

  return scope === "project" && opts.keepTrust !== false ? preservingTrust(paths, write) : write();
}

export function removeAgent(paths: MultiFoxPaths, name: string, scope: Scope = "project"): boolean {
  checkItemName("agent", name);

  const write = () => {
    let removed = false;

    for (const ext of ["md", "yaml", "yml"]) {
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
