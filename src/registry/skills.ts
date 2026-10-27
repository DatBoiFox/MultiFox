import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import { SkillFrontmatterSchema, type SkillDef } from "../config/schema";
import type { MultiFoxPaths } from "../config/paths";
import { readText, writeText, existsSync } from "./fs-utils";
import type { Scope } from "./agents";

/** Parse a SKILL.md: YAML frontmatter between --- fences, then markdown body. */
export function parseSkill(text: string, fallbackName: string): { name: string; description: string; body: string } {
  const m      = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  const fm     = m ? (YAML.parse(m[1]!) ?? {}) : {};
  const parsed = SkillFrontmatterSchema.safeParse({ name: fallbackName, ...fm });
  const meta   = parsed.success ? parsed.data : { name: fallbackName, description: "" };

  return { name: meta.name, description: meta.description, body: (m ? m[2]! : text).trim() };
}

function loadDir(dir: string, scope: Scope): SkillDef[] {
  if (!existsSync(dir)) {
    return [];
  }

  const out: SkillDef[] = [];

  for (const entry of readdirSync(dir)) {
    const skillDir = join(dir, entry);

    if (!statSync(skillDir).isDirectory()) {
      continue;
    }

    const text = readText(join(skillDir, "SKILL.md"));

    if (text === undefined) {
      continue;
    }

    out.push({ ...parseSkill(text, entry), dir: skillDir, scope });
  }

  return out;
}

export function listSkills(paths: MultiFoxPaths): SkillDef[] {
  const byName = new Map<string, SkillDef>();

  for (const s of loadDir(paths.global.skills, "global")) {
    byName.set(s.name, s);
  }

  for (const s of loadDir(paths.project.skills, "project")) {
    byName.set(s.name, s);
  }

  return [...byName.values()];
}

export function saveSkill(
  paths: MultiFoxPaths,
  skill: { name: string; description: string; body: string },
  scope: Scope = "project",
): string {
  const root = scope === "global" ? paths.global.skills : paths.project.skills;
  const file = join(root, skill.name, "SKILL.md");
  const fm   = YAML.stringify({ name: skill.name, description: skill.description }).trim();

  writeText(file, `---\n${fm}\n---\n\n${skill.body.trim()}\n`);

  return file;
}

export function removeSkill(paths: MultiFoxPaths, name: string, scope: Scope = "project"): boolean {
  const dir = join(scope === "global" ? paths.global.skills : paths.project.skills, name);

  if (!existsSync(dir)) {
    return false;
  }

  rmSync(dir, { recursive: true, force: true });

  return true;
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
