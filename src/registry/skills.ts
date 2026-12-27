import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import { splitFrontmatter, zodIssues } from "./frontmatter";
import { SkillFrontmatterSchema, type SkillDef } from "../config/schema";
import type { MultiFoxPaths } from "../config/paths";
import { checkItemName, ITEM_NAME_RE, readText, writeText, existsSync } from "./fs-utils";
import type { Scope } from "./agents";
import { BUILTIN_SKILLS } from "./builtin-skills";
import { preservingTrust, projectTrusted } from "../config/trust";

/** Parse a SKILL.md: YAML frontmatter between --- fences, then markdown body. */
export function parseSkill(
  text: string,
  fallbackName: string,
): { name: string; description: string; body: string; error?: string } {
  const fm     = splitFrontmatter(text);
  const parsed = SkillFrontmatterSchema.safeParse({ name: fallbackName, ...fm.data });
  const meta   = parsed.success ? parsed.data : { name: fallbackName, description: "" };
  const error  = fm.error ?? (parsed.success ? undefined : zodIssues(parsed.error.issues));

  return { name: meta.name, description: meta.description, body: fm.body, ...(error ? { error } : {}) };
}

/** A folder (following links); false for files and dangling links. */
function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

interface Loaded {
  skills: SkillDef[];
  problems: string[];
}

function loadDir(dir: string, scope: Scope): Loaded {
  const out: Loaded = { skills: [], problems: [] };

  if (!existsSync(dir)) {
    return out;
  }

  for (const entry of readdirSync(dir).sort()) {
    const skillDir = join(dir, entry);

    if (!isDir(skillDir)) {
      continue;
    }

    const text = readText(join(skillDir, "SKILL.md"));

    if (text === undefined) {
      out.problems.push(`${scope} skill ${entry}: no SKILL.md`);

      continue;
    }

    const { error, ...skill } = parseSkill(text, entry);

    if (error) {
      out.problems.push(`${scope} skill ${entry}: ${error}`);
    } else if (!skill.description) {
      out.problems.push(`${scope} skill ${entry}: no description (the agent cannot tell when to use it)`);
    }

    if (!ITEM_NAME_RE.test(skill.name)) {
      out.problems.push(`${scope} skill ${entry}: name '${skill.name}' must be 1-64 letters, digits, - and _`);

      continue;
    }

    out.skills.push({ ...skill, dir: skillDir, scope });
  }

  return out;
}

/** Every skill of both scopes, untrusted project ones included: for reading them, never loading them. */
export function allSkillDefs(paths: MultiFoxPaths): SkillDef[] {
  return [...loadDir(paths.global.skills, "global").skills, ...loadDir(paths.project.skills, "project").skills];
}

export function listSkills(paths: MultiFoxPaths): SkillDef[] {
  const byName = new Map<string, SkillDef>(BUILTIN_SKILLS.map((s) => [s.name, s]));

  for (const s of loadDir(paths.global.skills, "global").skills) {
    byName.set(s.name, s);
  }

  const trusted = projectTrusted(paths);

  for (const s of loadDir(paths.project.skills, "project").skills) {
    // Skills go into system prompts: an untrusted repo may add its own, not replace the user's.
    if (trusted || !byName.has(s.name)) {
      byName.set(s.name, s);
    }
  }

  return [...byName.values()];
}

/** Skill folders with errors or gaps, for the TUI to show. */
export function skillProblems(paths: MultiFoxPaths): string[] {
  const project            = loadDir(paths.project.skills, "project");
  const shadowed: string[] = [];

  if (!projectTrusted(paths)) {
    const taken = new Set([
      ...BUILTIN_SKILLS.map((s) => s.name),
      ...loadDir(paths.global.skills, "global").skills.map((s) => s.name),
    ]);

    for (const s of project.skills.filter((x) => taken.has(x.name))) {
      shadowed.push(
        `project skill ${s.name}: ignored until you /trust this project (it would replace your own '${s.name}')`,
      );
    }
  }

  return [...loadDir(paths.global.skills, "global").problems, ...project.problems, ...shadowed];
}

export function saveSkill(
  paths: MultiFoxPaths,
  skill: { name: string; description: string; body: string },
  scope: Scope = "project",
): string {
  checkItemName("skill", skill.name);

  const root = scope === "global" ? paths.global.skills : paths.project.skills;
  const file = join(root, skill.name, "SKILL.md");
  const fm   = YAML.stringify({ name: skill.name, description: skill.description }).trim();

  const write = () => {
    writeText(file, `---\n${fm}\n---\n\n${skill.body.trim()}\n`);

    return file;
  };

  // A change the user makes through MultiFox keeps a trusted project trusted (see preservingTrust).
  return scope === "project" ? preservingTrust(paths, write) : write();
}

export function removeSkill(paths: MultiFoxPaths, name: string, scope: Scope = "project"): boolean {
  checkItemName("skill", name);

  const dir = join(scope === "global" ? paths.global.skills : paths.project.skills, name);

  if (!existsSync(dir)) {
    return false;
  }

  const rm = () => {
    rmSync(dir, { recursive: true, force: true });

    return true;
  };

  return scope === "project" ? preservingTrust(paths, rm) : rm();
}

/** Render the skills attached to an agent into a system-prompt section. */
export function renderSkills(skills: SkillDef[]): string {
  if (!skills.length) {
    return "";
  }

  return [
    "# Skills",
    "You have the following skills. Follow their instructions when the task matches.",
    ...skills.map(
      (s) => `## ${s.name}\n${s.description ? `_${s.description}_\n\n` : ""}${s.body}\n(Skill files: ${s.dir})`,
    ),
  ].join("\n\n");
}
