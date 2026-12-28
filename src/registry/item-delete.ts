import { lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { MultiFoxPaths } from "../config/paths";
import { preservingTrust } from "../config/trust";
import type { CapabilityEntry } from "./capabilities";
import { writeJson } from "./fs-utils";

/**
 * Deleting an item from /capabilities (the review's "delete"): what goes, shown in full before
 * the user says yes, then removed. A file or folder is removed from disk; an MCP server or a hook
 * is taken out of the settings file that holds it (the rest of the file is kept).
 */

export interface DeletePlan {
  /** The entry it was made for. */
  id: string;

  /** In words, e.g. "the Claude Code skill folder". */
  what: string;

  /** Files and folders removed from disk (each folder walked; links are removed, not followed). */
  remove: string[];

  /** Every file that goes, up to LIST_CAP. */
  files: string[];

  /** How many files go in all (at least this many when `truncated`). */
  total: number;
  truncated: boolean;

  /** Entries taken out of settings files. */
  edits: Array<{ file: string; what: string }>;

  /** What to know: what stays, what may come back. */
  notes: string[];
}

export interface DeleteContext {
  paths: MultiFoxPaths;

  /** The user's home (where ~/.claude and ~/.copilot are). */
  home: string;

  /** Every entry of the registry: an MCP tool is deleted through its server. */
  entries: CapabilityEntry[];
}

const LIST_CAP = 200;
const WALK_CAP = 5000;

/** The folders items are deleted from: nothing outside them is ever removed. */
function itemRoots(c: DeleteContext): string[] {
  return [
    c.paths.global.root,
    c.paths.project.root,
    join(c.home, ".claude"),
    join(c.paths.projectRoot, ".claude"),
    join(c.home, ".copilot"),
  ].map((r) => resolve(r));
}

const same = (a: string, b: string) =>
  process.platform === "win32" || process.platform === "darwin" ? a.toLowerCase() === b.toLowerCase() : a === b;

/** Strictly inside one of the item folders (never one of them itself). */
function insideRoots(path: string, roots: string[]): boolean {
  const p = resolve(path);

  return roots.some((r) => {
    const base = r.endsWith(sep) ? r : r + sep;

    return p.length > base.length && same(p.slice(0, base.length), base);
  });
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Files under `path` (or `path` itself), without following links. */
function walk(path: string, out: string[], count: { n: number }): void {
  if (count.n >= WALK_CAP) {
    return;
  }

  let st;

  try {
    st = lstatSync(path);
  } catch {
    return;
  }

  if (!st.isDirectory() || st.isSymbolicLink()) {
    count.n++;

    if (out.length < LIST_CAP) {
      out.push(st.isSymbolicLink() ? `${path} (a link: only the link is removed)` : path);
    }

    return;
  }

  let names: string[] = [];

  try {
    names = readdirSync(path).sort();
  } catch {
    // unreadable: rm will say so
  }

  for (const n of names) {
    walk(join(path, n), out, count);
  }
}

function readJsonRaw(file: string): Record<string, unknown> | undefined {
  try {
    const v = JSON.parse(readFileSync(file, "utf8")) as unknown;

    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** `Event:matcher#N` → its parts (the name hookItems gives a hook). */
function hookParts(name: string): { event: string; matcher: string; index: number } | undefined {
  const m = /^([^:#]+)(?::(.*))?#(\d+)$/.exec(name);

  return m ? { event: m[1]!, matcher: m[2] ?? "", index: Number(m[3]) - 1 } : undefined;
}

type HookGroup = { matcher?: string; hooks?: Array<{ command?: string }> };

/** The hook a hook entry names, in its settings file: where it is and its command. */
function findHook(file: string, name: string): { group: number; command: string } | undefined {
  const parts  = hookParts(name);
  const groups = (readJsonRaw(file)?.hooks as Record<string, HookGroup[]> | undefined)?.[parts?.event ?? ""];

  if (!parts || !Array.isArray(groups)) {
    return undefined;
  }

  for (const [i, g] of groups.entries()) {
    const h = g?.hooks?.[parts.index];

    if ((g?.matcher ?? "") === parts.matcher && typeof h?.command === "string") {
      return { group: i, command: h.command };
    }
  }

  return undefined;
}

const OWNER = { multifox: "MultiFox", claude: "Claude Code", copilot: "Copilot" } as const;

/** What deleting an entry would remove, or why it can't be deleted. */
export function deletePlan(e: CapabilityEntry, c: DeleteContext): DeletePlan | { error: string } {
  const roots = itemRoots(c);

  const plan: DeletePlan = {
    id:        e.id,
    what:      "",
    remove:    [],
    files:     [],
    total:     0,
    truncated: false,
    edits:     [],
    notes:     [],
  };

  const who = OWNER[e.owner];

  if (e.scope === "builtin" || e.kind === "builtin") {
    return { error: `${e.name} is built into ${who}: it can't be deleted` };
  }

  // An MCP tool can't go on its own: its server does.
  let entry = e;

  if (e.kind === "mcp-tool") {
    const server = e.name.slice(0, e.name.indexOf("/"));
    const found  = c.entries.find((x) => x.id === `${e.owner}:mcp:${e.scope}:${server}`);

    if (!found) {
      return { error: `the MCP server ${server} of this tool is no longer configured` };
    }

    entry = found;
    plan.notes.push(`An MCP tool can't be deleted on its own: this deletes its server ${server}.`);
  }

  if (entry.kind === "mcp" || entry.kind === "hook") {
    const file = entry.source;

    if (!readJsonRaw(file)) {
      return { error: `${file} could not be read as JSON` };
    }

    if (entry.kind === "mcp") {
      const servers = readJsonRaw(file)!.mcpServers as Record<string, unknown> | undefined;

      if (!servers || !(entry.name in servers)) {
        return { error: `the MCP server ${entry.name} is no longer in ${file}` };
      }

      plan.what = `the ${who} MCP server ${entry.name}`;
      plan.edits.push({ file, what: `the server "${entry.name}" in mcpServers` });
      plan.notes.push("Only its entry is removed; a program it installed (npx, uvx) stays in their caches.");
    } else {
      const hook = findHook(file, entry.name);

      if (!hook) {
        return { error: `the hook ${entry.name} is no longer in ${file}` };
      }

      plan.what = `the ${who} hook ${entry.name}`;
      plan.edits.push({ file, what: `the hook ${entry.name}: ${hook.command.slice(0, 200)}` });
      plan.notes.push("Only the hook entry is removed; a script it runs stays where it is.");
    }

    return plan;
  }

  // Everything else is a file or a folder of its own.
  const path = entry.source;

  if (!insideRoots(path, roots)) {
    return {
      error: `${path} is not in a MultiFox, Claude Code or Copilot item folder, so it is not deleted from here`,
    };
  }

  try {
    lstatSync(path);
  } catch {
    return { error: `${path} is gone already` };
  }

  const count = { n: 0 };

  plan.what = `the ${who} ${entry.kind} ${entry.name}`;
  plan.remove.push(path);
  walk(path, plan.files, count);
  plan.total     = count.n;
  plan.truncated = count.n >= WALK_CAP || count.n > plan.files.length;

  if (isLink(path)) {
    plan.notes.push("It is a link: only the link is removed, not what it points to.");
  }

  // Claude Code's list of installed plugins names it too.
  if (entry.owner === "claude" && entry.kind === "plugin") {
    const list = join(c.home, ".claude", "plugins", "installed_plugins.json");
    const raw  = readJsonRaw(list)?.plugins as Record<string, unknown> | undefined;

    for (const [name, v] of Object.entries(raw ?? {})) {
      const installs = (Array.isArray(v) ? v : [v]) as Array<{ installPath?: string }>;

      if (installs.some((i) => i?.installPath && same(resolve(i.installPath), resolve(path)))) {
        plan.edits.push({ file: list, what: `the plugin "${name}" in the installed plugins` });
      }
    }

    if (/[\\/]plugins[\\/]synced[\\/]/i.test(path)) {
      plan.notes.push("Claude Code syncs this plugin: if it comes back, it is scanned and blocked again.");
    }
  }

  if (entry.owner === "claude" && entry.kind === "skill" && /[\\/]skills[\\/]synced[\\/]/i.test(path)) {
    plan.notes.push("Claude Code syncs this skill: if it comes back, it is scanned and blocked again.");
  }

  return plan;
}

/** The same plan as when the user was asked (nothing changed in between). */
export function samePlan(a: DeletePlan, b: DeletePlan): boolean {
  return (
    JSON.stringify([a.remove, a.files, a.total, a.edits]) === JSON.stringify([b.remove, b.files, b.total, b.edits])
  );
}

/** Take the entry out of its settings file, keeping everything else. */
function editOut(e: CapabilityEntry, file: string, c: DeleteContext): void {
  const raw = readJsonRaw(file);

  if (!raw) {
    throw new Error(`${file} could not be read as JSON`);
  }

  if (file.endsWith("installed_plugins.json")) {
    const plugins = raw.plugins as Record<string, unknown>;

    for (const [name, v] of Object.entries(plugins ?? {})) {
      const installs = (Array.isArray(v) ? v : [v]) as Array<{ installPath?: string }>;

      if (installs.some((i) => i?.installPath && same(resolve(i.installPath), resolve(e.source)))) {
        delete plugins[name];
      }
    }
  } else if (e.kind === "mcp") {
    delete (raw.mcpServers as Record<string, unknown>)[e.name];
  } else if (e.kind === "hook") {
    const parts = hookParts(e.name)!;
    const hook  = findHook(file, e.name)!;
    const hooks = raw.hooks as Record<string, HookGroup[]>;
    const group = hooks[parts.event]![hook.group]!;

    group.hooks!.splice(parts.index, 1);

    if (!group.hooks!.length) {
      hooks[parts.event]!.splice(hook.group, 1);
    }

    if (!hooks[parts.event]!.length) {
      delete hooks[parts.event];
    }
  }

  // A project's own files: a change MultiFox makes for the user keeps a trusted project trusted.
  preservingTrust(c.paths, () => writeJson(file, raw));
}

/**
 * Do what the plan says. It is made again first: when anything changed since the user was asked,
 * nothing is deleted. Returns what was done.
 */
export function deleteItem(e: CapabilityEntry, asked: DeletePlan, c: DeleteContext): string {
  const now = deletePlan(e, c);

  if ("error" in now) {
    throw new Error(now.error);
  }

  if (!samePlan(now, asked)) {
    throw new Error("It changed since you were asked, so nothing was deleted: look at it again");
  }

  const server =
    e.kind === "mcp-tool" ? c.entries.find((x) => x.id === `${e.owner}:mcp:${e.scope}:${e.name.split("/")[0]}`)! : e;

  for (const p of now.remove) {
    preservingTrust(c.paths, () => rmSync(p, { recursive: true, force: true }));
  }

  for (const ed of now.edits) {
    editOut(server, ed.file, c);
  }

  const files = now.total ? `${now.truncated ? "at least " : ""}${now.total} file${now.total === 1 ? "" : "s"}` : "";
  const edits = now.edits.length ? `${now.edits.length} settings entr${now.edits.length === 1 ? "y" : "ies"}` : "";

  return `Deleted ${now.what}${files || edits ? ` (${[files, edits].filter(Boolean).join(", ")})` : ""}`;
}
