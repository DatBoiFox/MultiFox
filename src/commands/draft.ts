import YAML from "yaml";
import type { MultiFoxPaths } from "../config/paths";
import type { AgentManager } from "../core/agent-manager";
import type { AgentDef } from "../config/schema";
import { parseAgentFile, saveAgent } from "../registry/agents";
import { splitFrontmatter } from "../registry/frontmatter";
import { listSkills, saveSkill } from "../registry/skills";
import { listMcp } from "../registry/mcp";
import { listModes } from "../registry/modes";
import { saveShellTool } from "../registry/tools";
import type { Scope } from "../registry/agents";

/** Sends one prompt to a model and returns its reply text. */
export type Ask = (prompt: string) => Promise<string>;

/** What a wizard needs to let the model draft an entry: a way to ask, and a way to tell the user. */
export interface Drafter {
  ask: Ask;
  notify(message: string): void;
}

const DRAFT_TIMEOUT_MS = 180_000;

/**
 * Ask the default provider one question through a short-lived agent (visible in the rail while it
 * works, removed afterwards). The agent starts with the usual "ask" permissions and is told not to
 * use tools, so a draft can never change anything by itself.
 */
export async function askModel(
  manager: AgentManager,
  prompt: string,
  timeoutMs = DRAFT_TIMEOUT_MS,

  /** The provider and model to ask (default: the default provider), e.g. the agent whose conversation is summarized. */
  via?: { provider: string; model?: string },
): Promise<string> {
  const agent = await manager.spawn({
    name:        "drafter",
    role:        "solo",
    permissions: "ask",
    ceiling:     "ask",
    ...(via ? { provider: via.provider, model: via.model } : {}),
  });

  try {
    if (agent.state === "error") {
      throw new Error("could not start the default provider; check /den or connect one with /providers");
    }

    agent.send(prompt);

    let timer: NodeJS.Timeout | undefined;

    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`the model did not answer within ${Math.round(timeoutMs / 1000)}s`)),
        timeoutMs,
      );
    });

    try {
      const text = ((await Promise.race([agent.waitForIdle(), timeout])) ?? "").trim();

      if (!text) {
        throw new Error("the model returned nothing; check the provider with /den");
      }

      return text;
    } finally {
      clearTimeout(timer);
    }
  } finally {
    await manager.kill(agent.id).catch(() => undefined);
  }
}

/** Models like to wrap a file in a ``` fence; take what is inside. */
export function unfence(text: string): string {
  const t     = text.trim();
  const whole = /^```[\w-]*\r?\n([\s\S]*)\r?\n```$/.exec(t);

  if (whole) {
    return whole[1]!.trim();
  }

  if (/^---\r?\n/.test(t)) {
    return t;
  }

  const inner = /```[\w-]*\r?\n([\s\S]*?)\r?\n```/.exec(t);

  return (inner ? inner[1]! : t).trim();
}

const RULES = "Reply with the file contents only: no explanation before or after, and do not call any tools.";

export interface Draft {
  /** Where it was saved. */
  file: string;

  /** Things the user should know (fields that were dropped, what the entry does). */
  notes: string[];
}

export async function draftAgent(
  ask: Ask,
  paths: MultiFoxPaths,
  name: string,
  description: string,
  scope: Scope,
): Promise<Draft> {
  const skills = listSkills(paths).map((s) => s.name);

  const prompt = [
    `Write a MultiFox agent definition named "${name}" for this purpose:`,
    description,
    "",
    "Format: a markdown file. YAML frontmatter between --- lines, then the agent's instructions (its system prompt) as the body.",
    "Frontmatter fields you may use: description (one line), role (solo | helper | lead), icon, skills (list), tools ({ deny: [..] } with names like write, edit, bash, web), maxTurns (number).",
    "Use `tools.deny` to take away what the agent does not need (e.g. a reviewer should not write or edit). Leave out provider, model and permissions.",
    `Skills that exist: ${skills.join(", ") || "none"}. Only list skills from that set, and only if they clearly fit.`,
    "The body should be direct instructions in the second person: what the agent does, how it works, what it reports back, what it must not do.",
    RULES,
  ].join("\n");

  const text           = unfence(await ask(prompt));
  const { def, error } = parseAgentFile(`${name}.md`, text);

  if (!def) {
    throw new Error(`the model's draft was not a valid agent (${error}). Try again, or run the wizard by hand`);
  }

  const notes: string[] = [];
  const clean: AgentDef = { ...def, name };

  if (clean.permissions) {
    notes.push(`dropped permissions: ${clean.permissions} (a draft never sets its own permissions)`);
    clean.permissions = undefined;
  }

  // Names the model invents for these would not resolve, so only keep what exists.
  if (clean.provider || clean.model) {
    notes.push("left provider and model unset, so the agent uses your defaults");
    clean.provider = undefined;
    clean.model    = undefined;
  }

  const unknown = clean.skills.filter((s) => s !== "*" && !skills.includes(s));

  if (unknown.length) {
    notes.push(`dropped unknown skills: ${unknown.join(", ")}`);
  }

  clean.skills = clean.skills.filter((s) => s === "*" || skills.includes(s));

  const mcp = new Set(["*", "none", ...listMcp(paths).map((m) => m.name)]);

  clean.mcp = clean.mcp.filter((m) => mcp.has(m));

  if (clean.mode) {
    const mode = listModes(paths).find((m) => m.name === clean.mode);

    if (!mode) {
      clean.mode = undefined;
    } else if (mode.permissions && mode.permissions !== "ask") {
      // A start mode with its own permission level would raise the agent above "ask" without the
      // user choosing it; the draft is held to the same ceiling as the drafter itself.
      notes.push(
        `dropped start mode ${mode.name}: it sets permissions to ${mode.permissions}; add \`mode: ${mode.name}\` yourself if you want that`,
      );

      clean.mode = undefined;
    } else {
      notes.push(`starts in mode ${mode.name}${mode.description ? ` (${mode.description})` : ""}`);
    }
  }

  if (clean.workspace.mode === "path") {
    clean.workspace = { mode: "shared" };
  }

  if (!clean.systemPrompt?.trim()) {
    notes.push("the draft had no instructions body; add some to the file");
  }

  return { file: saveAgent(paths, clean, scope), notes };
}

export async function draftSkill(
  ask: Ask,
  paths: MultiFoxPaths,
  name: string,
  description: string,
  scope: Scope,
): Promise<Draft> {
  const prompt = [
    `Write a MultiFox skill named "${name}" (a SKILL.md file) for this purpose:`,
    description,
    "",
    "Format: YAML frontmatter between --- lines with `name` and `description`, then the instructions as markdown.",
    "The description is ONE line that says when an agent should load the skill; agents read only that line to decide.",
    "The body is the procedure: concrete steps, commands and checks, short enough to read in one go.",
    RULES,
  ].join("\n");

  const fm = splitFrontmatter(unfence(await ask(prompt)));

  if (fm.error) {
    throw new Error(`the model's draft was not a valid skill (${fm.error}). Try again, or run the wizard by hand`);
  }

  const summary = typeof fm.data.description === "string" ? fm.data.description.replace(/\s+/g, " ").trim() : "";

  if (!summary || !fm.body) {
    throw new Error("the model's draft had no description or no instructions. Try again, or run the wizard by hand");
  }

  return {
    file:  saveSkill(paths, { name, description: summary, body: fm.body }, scope),
    notes: [`when to use: ${summary}`],
  };
}

export async function draftTool(
  ask: Ask,
  paths: MultiFoxPaths,
  name: string,
  description: string,
  scope: Scope,
): Promise<Draft> {
  const prompt = [
    `Write a MultiFox shell tool named "${name}" for this purpose:`,
    description,
    "",
    "Format: YAML with these keys:",
    "  description: one line that says when an agent should call it",
    "  command: the shell command; every {{arg}} placeholder becomes an argument the agent fills in",
    "  args: optional map of arg name to { type: string|number|boolean, description, required }",
    "Keep the command small and safe: no sudo, no deleting outside the project, no piping downloads into a shell.",
    RULES,
  ].join("\n");

  let raw: unknown;

  try {
    raw = YAML.parse(unfence(await ask(prompt)));
  } catch (e) {
    throw new Error(
      `the model's draft was not valid YAML (${(e as Error).message.split("\n")[0]}). Try again, or run the wizard by hand`,
    );
  }

  const d = raw as {
    description?: unknown;
    command?: unknown;
    args?: Record<string, { type?: string; description?: string; required?: boolean }>;
  } | null;

  if (!d || typeof d !== "object" || typeof d.command !== "string" || typeof d.description !== "string") {
    throw new Error("the model's draft needs a description and a command. Try again, or run the wizard by hand");
  }

  const placeholders = [...new Set([...d.command.matchAll(/\{\{\s*([A-Za-z_]\w*)\s*\}\}/g)].map((m) => m[1]!))];

  const args = Object.fromEntries(
    placeholders.map((p) => [p, { type: "string", required: true, ...(d.args?.[p] ?? {}) }]),
  );

  // Saved without carrying the project's trust over: a model wrote this command, so project tools
  // stop loading until the user has read it and run /trust.
  const file = saveShellTool(paths, { name, description: d.description, command: d.command, args }, scope, {
    keepTrust: false,
  });

  const notes = [`runs: ${d.command}`];

  if (scope === "project") {
    notes.push("Project tools stay off until you review this command and run /trust.");
  } else {
    notes.push("Review the command before an agent uses it; agents ask before running it unless permissions allow it.");
  }

  return { file, notes };
}

/** The line shown after a draft is saved. */
export function describeDraft(kind: "agent" | "skill" | "tool", name: string, d: Draft): string {
  const open = { agent: `/agents show ${name}`, skill: `/skills show ${name}`, tool: `/tools show ${name}` }[kind];

  return [
    `Drafted ${kind} ${name} → ${d.file}`,
    ...d.notes.map((n) => `  · ${n}`),
    `Review it with ${open}, edit the file to adjust it.`,
  ].join("\n");
}
