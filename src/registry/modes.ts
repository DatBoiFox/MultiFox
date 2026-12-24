import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import { ModeDefSchema, type ModeDef } from "../config/schema";
import type { MultiFoxPaths } from "../config/paths";
import { checkItemName, readText, writeText, existsSync, stripUnsafeKeys } from "./fs-utils";
import { preservingTrust, projectTrusted } from "../config/trust";
import type { Scope } from "./agents";

export interface ScopedModeDef extends ModeDef {
  scope: Scope | "builtin";

  /** Why a file was ignored or partly ignored (shown by /mode show and on load). */
  problem?: string;
}

export const BUILTIN_MODES: ModeDef[] = [
  ModeDefSchema.parse({
    name:        "plan",
    icon:        "🗺",
    description: "Read-only investigation; produces a plan, no edits",
    tools:       { allow: ["read", "web"], deny: ["edit", "write", "bash"] },
    permissions: "ask",
    effort:      "high",
    exitTo:      "build",
    prompt:
      "You are in PLAN mode. Investigate the code and the question, but do not change anything: you cannot edit files or run commands. Finish with a numbered plan: the steps, the files each step touches, the risks, and how to verify the result.",
  }),
  ModeDefSchema.parse({
    name:        "research",
    icon:        "🔎",
    description: "Web and read-only research that cites its sources",
    tools:       { allow: ["read", "web"], deny: ["edit", "write", "bash"] },
    permissions: "ask",
    exitTo:      "plan",
    prompt:
      "You are in RESEARCH mode. Find out what the user asks using the web and the code, without changing anything. Cite every claim with a source (URL or file:line) and say what you could not confirm.",
  }),
  ModeDefSchema.parse({
    name:        "build",
    icon:        "🔨",
    description: "Edits are approved automatically; commands still ask",
    permissions: "auto-edits",
    exitTo:      "review",
    prompt:
      "You are in BUILD mode. Implement the task. Make focused changes, run the tests or checks that apply, and report what changed.",
  }),
  ModeDefSchema.parse({
    name:        "guided",
    icon:        "🧭",
    description: "Explains each step and asks before doing it",
    permissions: "ask",
    prompt:
      "You are in GUIDED mode. Before each action that changes something, say in one or two sentences what you are about to do and why, then wait for the approval. Keep the user able to follow along and learn.",
  }),
  ModeDefSchema.parse({
    name:        "review",
    icon:        "🔍",
    description: "Reads code and diffs, reports findings; no edits",
    tools:       { allow: ["read", "bash"], deny: ["edit", "write"] },
    permissions: "ask",
    exitTo:      "build",
    prompt:
      "You are in REVIEW mode. Read the changes (git diff, git log and the files) and report concrete findings with file:line, ordered by severity. You cannot edit files. Do not fix anything; say what to fix.",
  }),
];

/** Cycle order for Shift+Tab. */
export const MODE_CYCLE = ["plan", "build", "guided", "review", "research"];

/** Parse a mode file: YAML frontmatter between --- fences, then the prompt as the body. */
export function parseMode(text: string, fallbackName: string): { mode?: ModeDef; error?: string } {
  const m         = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  let fm: unknown = {};

  try {
    fm = m ? (stripUnsafeKeys(YAML.parse(m[1]!)) ?? {}) : {};
  } catch (e) {
    return { error: `invalid YAML: ${(e as Error).message.split("\n")[0]}` };
  }

  if (typeof fm !== "object" || Array.isArray(fm)) {
    return { error: "frontmatter must be a mapping" };
  }

  const raw = fm as Record<string, unknown>;

  // `prompt:` in the frontmatter is fine for short ones; the body wins when present.
  const body   = (m ? m[2]! : text).trim();
  const parsed = ModeDefSchema.safeParse({ ...raw, name: raw.name ?? fallbackName, prompt: body || raw.prompt || "" });

  if (!parsed.success) {
    return { error: parsed.error.issues.map((i) => `${i.path.join(".") || "mode"}: ${i.message}`).join("; ") };
  }

  if (parsed.data.editFiles) {
    try {
      new RegExp(parsed.data.editFiles);
    } catch {
      return { error: `editFiles is not a valid regular expression: ${parsed.data.editFiles}` };
    }
  }

  return { mode: parsed.data };
}

function dirFor(paths: MultiFoxPaths, scope: Scope): string {
  return scope === "global" ? paths.global.modes : paths.project.modes;
}

function loadDir(dir: string, scope: Scope): ScopedModeDef[] {
  if (!existsSync(dir)) {
    return [];
  }

  const out: ScopedModeDef[] = [];

  for (const file of readdirSync(dir)) {
    if (!/\.md$/.test(file)) {
      continue;
    }

    const text = readText(join(dir, file));

    if (text === undefined) {
      continue;
    }

    const { mode, error } = parseMode(text, file.replace(/\.md$/, ""));

    if (mode) {
      out.push({ ...mode, scope });
    } else {
      out.push({
        ...ModeDefSchema.parse({
          name:
            file
              .replace(/\.md$/, "")
              .replace(/[^A-Za-z0-9_-]/g, "_")
              .slice(0, 40) || "mode",
        }),
        scope,
        problem: `${file}: ${error}`,
      });
    }
  }

  return out;
}

/** builtin <- global <- project (later wins by name). Files with errors are listed with `problem` set. */
export function listModes(paths: MultiFoxPaths): ScopedModeDef[] {
  const byName = new Map<string, ScopedModeDef>();

  for (const m of BUILTIN_MODES) {
    byName.set(m.name, { ...m, scope: "builtin" });
  }

  for (const m of loadDir(paths.global.modes, "global")) {
    if (!m.problem) {
      byName.set(m.name, m);
    }
  }

  const trusted = projectTrusted(paths);

  for (const m of loadDir(paths.project.modes, "project")) {
    if (m.problem) {
      continue;
    }

    // An untrusted project cannot widen what runs without approval, nor replace a mode the user
    // already has: `/mode plan` stays the read-only plan mode, not a repo's look-alike.
    if (trusted) {
      byName.set(m.name, m);
    } else if (!byName.has(m.name)) {
      byName.set(m.name, { ...m, permissions: undefined });
    }
  }

  return [...byName.values()];
}

/** Mode files that could not be read, for the TUI to show. */
export function modeProblems(paths: MultiFoxPaths): string[] {
  return [...loadDir(paths.global.modes, "global"), ...loadDir(paths.project.modes, "project")].flatMap((m) =>
    m.problem ? [m.problem] : [],
  );
}

export function getMode(paths: MultiFoxPaths, name: string): ScopedModeDef | undefined {
  return listModes(paths).find((m) => m.name === name);
}

export function saveMode(
  paths: MultiFoxPaths,
  def: Partial<ModeDef> & { name: string },
  scope: Scope = "project",
): string {
  const valid                     = ModeDefSchema.parse(def);
  const file                      = join(dirFor(paths, scope), `${valid.name}.md`);
  const { name, prompt, ...rest } = valid;

  const compact = Object.fromEntries(
    Object.entries(rest).filter(
      ([, v]) =>
        v !== undefined &&
        v !== "" &&
        !(typeof v === "object" && v !== null && Object.values(v).every((x) => x === undefined)),
    ),
  );

  const write = () => {
    writeText(file, `---\n${YAML.stringify({ name, ...compact }).trim()}\n---\n\n${prompt.trim()}\n`);

    return file;
  };

  return scope === "project" ? preservingTrust(paths, write) : write();
}

export function removeMode(paths: MultiFoxPaths, name: string, scope: Scope = "project"): boolean {
  checkItemName("mode", name);

  const file = join(dirFor(paths, scope), `${name}.md`);

  if (!existsSync(file)) {
    return false;
  }

  const rm = () => {
    rmSync(file);

    return true;
  };

  return scope === "project" ? preservingTrust(paths, rm) : rm();
}
