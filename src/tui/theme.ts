import type { AgentState } from "../core/types";
import { contextLevel, contextPercent } from "../core/tokens";

export const theme = {
  fox:      "#ff8c1a",
  foxLight: "#ffb366",
  foxDark:  "#b34d00",
  foxCream: "#fff0dc",
  accent:   "#ffd166",
  muted:    "gray",
  ok:       "green",
  warn:     "yellow",
  err:      "red",
  info:     "cyan",
  user:     "#7fb3ff",
  tool:     "magenta",

  /** Background under the mouse pointer on clickable elements. */
  hover: "#4a2d12",
} as const;

export const stateColor: Record<AgentState, string> = {
  starting: theme.muted,
  idle:     theme.muted,
  thinking: theme.fox,
  tool:     theme.tool,
  waiting:  theme.warn,
  blocked:  theme.warn,
  done:     theme.ok,
  error:    theme.err,
  stopped:  theme.muted,
};

export function formatDuration(ms: number): string {
  const s   = Math.floor(ms / 1000);
  const h   = Math.floor(s / 3600);
  const m   = Math.floor((s % 3600) / 60);
  const sec = s % 60;

  return h
    ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`
    : `${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

export function formatTokens(n: number): string {
  return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

/** "ctx 42%" in green, yellow or red; undefined until the context size is known. */
export function contextChip(
  tokens: number | undefined,
  window: number | undefined,
): { text: string; color: string } | undefined {
  const level = contextLevel(tokens ?? 0, window);

  if (!level) {
    return undefined;
  }

  return {
    text:  `ctx ${contextPercent(tokens ?? 0, window)}%`,
    color: level === "high" ? theme.err : level === "warn" ? theme.warn : theme.ok,
  };
}

export function progressBar(percent: number | undefined, width = 10, ascii = false): string {
  if (percent === undefined) {
    return (ascii ? "-" : "·").repeat(width);
  }

  // Clamped: over 100% (extra usage) or a bad value would make String.repeat throw.
  const filled = Math.max(0, Math.min(width, Math.round(((Number.isFinite(percent) ? percent : 0) / 100) * width)));

  return ascii ? "#".repeat(filled) + "-".repeat(width - filled) : "▓".repeat(filled) + "░".repeat(width - filled);
}

/** Shorten a path for display, keeping the tail. */
export function shortPath(path: string, max = 50): string {
  const home = process.env.USERPROFILE ?? process.env.HOME;

  // The home folder itself, or a path inside it (`/home/anna/x` is not inside `/home/ann`).
  const under =
    !!home &&
    path.toLowerCase().startsWith(home.toLowerCase()) &&
    (path.length === home.length || /[\\/]/.test(path[home.length]!));

  let p = under ? `~${path.slice(home!.length)}` : path;

  if (p.length > max) {
    p = `…${p.slice(-(max - 1))}`;
  }

  return p;
}
