import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Suggestion } from "./types";

const SKIPPED = new Set(["node_modules", ".git"]);

export interface MentionCompletion {
  /** Index in the line where the `@path` token starts. */
  start: number;

  /** Each value is the full token, e.g. `@src/tui/` (directories end in a slash). */
  items: Suggestion[];
}

/** File and directory completions for an `@path` mention that ends at the cursor. */
export function completeMention(line: string, cursor: number, cwd: string): MentionCompletion | undefined {
  const m = /(^|\s)@(\S*)$/.exec(line.slice(0, cursor));

  if (!m) {
    return undefined;
  }

  const path  = m[2]!;
  const slash = path.lastIndexOf("/") + 1;
  const dir   = path.slice(0, slash);
  const base  = path.slice(slash);
  let entries;

  try {
    entries = readdirSync(resolve(join(cwd, dir)), { withFileTypes: true });
  } catch {
    return undefined;
  }

  const items = entries
    .filter((e) => !SKIPPED.has(e.name) && (base.startsWith(".") || !e.name.startsWith(".")))
    .map((e) => ({ name: e.name, dir: e.isDirectory() }))
    .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name))
    .map((e) => ({
      value:  `@${dir}${e.name}${e.dir ? "/" : ""}`,
      label:  `${e.name}${e.dir ? "/" : ""}`,
      detail: e.dir ? "directory" : undefined,
    }));

  return { start: cursor - path.length - 1, items };
}
