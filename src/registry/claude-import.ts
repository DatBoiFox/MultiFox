import { cpSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { MultiFoxPaths } from "../config/paths";
import type { AgentDef } from "../config/schema";
import { existsSync, readText } from "./fs-utils";
import { splitFrontmatter } from "./frontmatter";
import { listAgents, saveAgent, type Scope } from "./agents";
import { parseSkill } from "./skills";

export interface ImportResult {
  imported: string[];
  skipped: string[];
  notes: string[];
}

/** Claude Code tool name → MultiFox tool category. Tools without an equivalent are dropped. */
const TOOL_CATEGORY: Record<string, string> = {
  read:         "read",
  grep:         "read",
  glob:         "read",
  ls:           "read",
  notebookread: "read",
  edit:         "edit",
  multiedit:    "edit",
  notebookedit: "edit",
  write:        "write",
  bash:         "bash",
  bashoutput:   "bash",
  killbash:     "bash",
  webfetch:     "web",
  websearch:    "web",
};

function claudeRoot(paths: MultiFoxPaths, scope: Scope): string {
  return join(scope === "global" ? homedir() : paths.projectRoot, ".claude");
}

/** Map a Claude Code agent file (`tools: Read, Grep`, `model: sonnet`) to an agent definition. */
export function fromClaudeAgent(
  raw: Record<string, unknown>,
  body: string,
  fallbackName: string,
): { def: AgentDef; notes: string[] } {
  const notes: string[]        = [];
  const name                   = String(raw.name ?? fallbackName);
  let tools: AgentDef["tools"] = {};

  if (raw.tools !== undefined) {
    const names = (Array.isArray(raw.tools) ? raw.tools : String(raw.tools).split(","))
      .map((t) => String(t).trim())
      .filter(Boolean);

    const cats = new Set<string>();

    for (const t of names) {
      const cat = TOOL_CATEGORY[t.toLowerCase()];

      if (cat) {
        cats.add(cat);
      } else {
        notes.push(`${name}: tool '${t}' has no MultiFox equivalent and was dropped`);
      }
    }

    tools = { allow: [...cats] };
  }

  const model = typeof raw.model === "string" && raw.model !== "inherit" ? raw.model : undefined;

  const def = {
    name,
    description: typeof raw.description === "string" ? raw.description : undefined,
    model,
    tools,
    skills: Array.isArray(raw.skills)
      ? raw.skills.map(String)
      : typeof raw.skills === "string"
        ? raw.skills
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : [],
    systemPrompt: body || undefined,
    role:         "helper" as const,
  } as AgentDef;

  return { def, notes };
}

/**
 * Copy `.claude/agents/*.md` into `.multifox/agents`. An agent named like one that already exists
 * (builtin, global or project) is skipped, so an import can never replace `coder`. `.claude/` is
 * not part of what the user trusted, so a project import leaves the project untrusted until /trust.
 */
export function importClaudeAgents(paths: MultiFoxPaths, scope: Scope = "project"): ImportResult {
  const res: ImportResult = { imported: [], skipped: [], notes: [] };
  const dir               = join(claudeRoot(paths, scope), "agents");

  if (!existsSync(dir)) {
    res.notes.push(`No ${dir}`);

    return res;
  }

  const have = new Set(
    listAgents(paths)
      .filter((a) => scope === "project" || a.scope !== "project")
      .map((a) => a.name),
  );

  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith(".md")) {
      continue;
    }

    const text = readText(join(dir, file));

    if (text === undefined) {
      continue;
    }

    const fm = splitFrontmatter(text);

    if (fm.error) {
      res.notes.push(`${file}: ${fm.error}`);

      continue;
    }

    try {
      const { def, notes } = fromClaudeAgent(fm.data, fm.body, file.replace(/\.md$/, ""));

      res.notes.push(...notes);

      if (have.has(def.name)) {
        res.skipped.push(def.name);

        continue;
      }

      saveAgent(paths, def, scope, { keepTrust: false });
      res.imported.push(def.name);

      if (scope === "project" && res.imported.length === 1) {
        res.notes.push("The project needs /trust again: review the imported agents first.");
      }
    } catch (e) {
      res.notes.push(`${file}: ${(e as Error).message}`);
    }
  }

  return res;
}

/**
 * Copy `.claude/skills/<name>/` (SKILL.md plus any bundled files) into `.multifox/skills`. Links are
 * copied as links, never followed, and a project import leaves the project untrusted until /trust,
 * since the bundled scripts were never reviewed.
 */
export function importClaudeSkills(paths: MultiFoxPaths, scope: Scope = "project"): ImportResult {
  const res: ImportResult = { imported: [], skipped: [], notes: [] };
  const dir               = join(claudeRoot(paths, scope), "skills");

  if (!existsSync(dir)) {
    res.notes.push(`No ${dir}`);

    return res;
  }

  const dest = scope === "global" ? paths.global.skills : paths.project.skills;

  const copy = () => {
    for (const entry of readdirSync(dir).sort()) {
      const src = join(dir, entry);
      let isDir = false;

      try {
        isDir = statSync(src).isDirectory();
      } catch {
        res.notes.push(`${entry}: cannot be read (a broken link?)`);
      }

      if (!isDir) {
        continue;
      }

      const text = readText(join(src, "SKILL.md"));

      if (text === undefined) {
        res.notes.push(`${entry}: no SKILL.md`);

        continue;
      }

      const parsed = parseSkill(text, entry);

      if (parsed.error) {
        res.notes.push(`${entry}: ${parsed.error}`);

        continue;
      }

      if (existsSync(join(dest, entry))) {
        res.skipped.push(entry);

        continue;
      }

      cpSync(src, join(dest, entry), { recursive: true, dereference: false, verbatimSymlinks: true });
      res.imported.push(entry);
    }
  };

  copy();

  if (scope === "project" && res.imported.length) {
    res.notes.push("The project needs /trust again: review the imported skills first.");
  }

  return res;
}

export function describeImport(what: string, r: ImportResult): string {
  const parts = [`Imported ${r.imported.length} ${what}${r.imported.length ? `: ${r.imported.join(", ")}` : ""}`];

  if (r.skipped.length) {
    parts.push(`Kept existing (not overwritten): ${r.skipped.join(", ")}`);
  }

  parts.push(...r.notes);

  return parts.join("\n");
}
