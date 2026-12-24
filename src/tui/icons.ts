import { join } from "node:path";
import type { AgentRole, AgentState } from "../core/types";
import { readJson } from "../registry/fs-utils";
import type { MultiFoxPaths } from "../config/paths";
import { projectTrusted } from "../config/trust";
import { cleanLabel } from "../core/sanitize";

export type IconMode = "emoji" | "ascii";

/** Fox-themed icons per agent kind. Users can override/add in <scope>/icons/icons.json. */
const DEFAULT_ICONS: Record<string, { emoji: string; ascii: string }> = {
  fox:      { emoji: "🦊", ascii: "(^.^)" },
  lead:     { emoji: "🦊👑", ascii: "(^.^)>" },
  helper:   { emoji: "🦊", ascii: "(o.o)" },
  scout:    { emoji: "🦊🔭", ascii: "(•.•)?" },
  coder:    { emoji: "🦊⌨", ascii: "(=^.^=)" },
  reviewer: { emoji: "🦊🔍", ascii: "(-.-)o" },
  tester:   { emoji: "🦊🧪", ascii: "(o.O)!" },
  writer:   { emoji: "🦊✎", ascii: "(^_^)/" },
  kit:      { emoji: "🦊🍼", ascii: "(.v.)" },
  arctic:   { emoji: "🦊❄", ascii: "(*.*)" },
  fennec:   { emoji: "🦊🏜", ascii: "<(o.o)>" },
  ninja:    { emoji: "🦊🥷", ascii: "(-_-)" },
  claude:   { emoji: "🦊✳", ascii: "(^.^)*" },
  copilot:  { emoji: "🦊🐙", ascii: "(^.^)@" },
  byom:     { emoji: "🦊🔌", ascii: "(^.^)~" },
  mock:     { emoji: "🦊🧸", ascii: "(^.^)?" },
};

/** Fox face that reflects what the agent is doing right now. */
const STATE_FACES: Partial<Record<AgentState, { emoji: string; ascii: string }>> = {
  idle:    { emoji: "💤", ascii: "zZ" },
  error:   { emoji: "💥", ascii: "x.x" },
  waiting: { emoji: "✋", ascii: "?!" },
  blocked: { emoji: "🔒", ascii: "[L]" },
  done:    { emoji: "✅", ascii: "ok" },
  stopped: { emoji: "⏹", ascii: "[]" },
};

let overrides: Record<string, { emoji?: string; ascii?: string }> = {};

/** An icons.json: a damaged file is ignored, and every icon is cleaned to a short label (no escapes). */
function readIcons(file: string): typeof overrides {
  let raw: unknown;

  try {
    raw = readJson<unknown>(file);
  } catch {
    return {};
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }

  const out: typeof overrides = {};

  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== "object" || k === "__proto__") {
      continue;
    }

    const o     = v as Record<string, unknown>;
    const clean = (x: unknown) => (typeof x === "string" ? cleanLabel(x).slice(0, 8) : undefined);

    out[k] = { emoji: clean(o.emoji), ascii: clean(o.ascii) };
  }

  return out;
}

export function loadIconOverrides(paths: MultiFoxPaths): void {
  overrides = {
    ...readIcons(join(paths.global.icons, "icons.json")),

    // A repo's own icons only once the user trusted it.
    ...(projectTrusted(paths) ? readIcons(join(paths.project.icons, "icons.json")) : {}),
  };
}

export function detectIconMode(setting: "auto" | "emoji" | "ascii"): IconMode {
  if (setting !== "auto") {
    return setting;
  }

  const env = process.env;

  if (
    env.WT_SESSION ||
    env.TERM_PROGRAM === "vscode" ||
    env.TERM_PROGRAM === "iTerm.app" ||
    env.TERM_PROGRAM === "WezTerm"
  ) {
    return "emoji";
  }

  if (process.platform !== "win32" && /UTF-?8/i.test(env.LANG ?? env.LC_ALL ?? "")) {
    return "emoji";
  }

  return "ascii";
}

export function iconNames(): string[] {
  return [...new Set([...Object.keys(DEFAULT_ICONS), ...Object.keys(overrides)])];
}

/** Choose the icon: explicit agent icon > role > provider type. */
export function agentIcon(opts: { icon?: string; role: AgentRole; provider: string }, mode: IconMode): string {
  const providerKey = ["claude", "copilot", "mock"].includes(opts.provider) ? opts.provider : "byom";
  const key         = opts.icon ?? (opts.role === "lead" ? "lead" : opts.role === "helper" ? "helper" : providerKey);
  const custom      = overrides[key];

  if (custom?.[mode]) {
    return custom[mode]!;
  }

  const icon = DEFAULT_ICONS[key];

  if (icon) {
    return icon[mode];
  }

  // Unknown key: treat the value itself as a literal icon.
  return opts.icon ?? DEFAULT_ICONS.fox![mode];
}

export function stateBadge(state: AgentState, mode: IconMode): string {
  return STATE_FACES[state]?.[mode] ?? "";
}
