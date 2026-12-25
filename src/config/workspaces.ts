import { statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import type { MultiFoxPaths } from "./paths";
import { preservingTrust } from "./trust";
import { writeJson } from "../registry/fs-utils";
import { isInside, isProtectedPath, realPath, toolHomes } from "../core/path-guard";
import { resolveWorkDir } from "../core/workspace";

/**
 * The workspaces file, `.multifox/workspaces.json`: every folder MultiFox may use in a project and
 * its access level. It applies with and without the sandbox. A read-only folder can be read by
 * agents like any working folder, but writes there are refused (see readOnlyRoot in core/workspace.ts).
 */

export type Access = "read-write" | "read-only";

export const ACCESS: Access[] = ["read-write", "read-only"];

/** Names: letters, digits, `-`, `_` and `.`, unique without regard to case. */
export const WORKSPACE_NAME_RE = /^[A-Za-z0-9._-]{1,40}$/;

/** One entry as it is written in the file. */
export interface WorkspaceEntry {
  name?: string;
  path: string;
  access?: Access;
  primary?: boolean;
}

/** A resolved workspace, as MultiFox uses it. */
export interface Workspace {
  /** Short label for commands and the panel (the folder name when the entry has none). */
  name: string;

  /** Absolute real path. */
  dir: string;

  /** The path as written (file or config), or the absolute path (session, project root). */
  path: string;
  access: Access;
  primary: boolean;

  /**
   * Where it comes from: `root` the project root (implicit), `file` workspaces.json, `config` the
   * legacy `additionalDirectories` in config.yaml, `session` added for this session only.
   */
  source: "root" | "file" | "config" | "session";

  /** Set for a very wide grant (the home folder, a drive). */
  warning?: string;
}

/** Keys reserved for later versions: accepted with a warning, otherwise ignored. */
const RESERVED = ["agent"];

const entrySchema = z
  .object({
    name:    z.string().regex(WORKSPACE_NAME_RE, "use 1-40 letters, digits, -, _ and .").optional(),
    path:    z.string().min(1),
    access:  z.enum(["read-write", "read-only"]).optional(),
    primary: z.boolean().optional(),
  })
  .strict();

export interface WorkspacesFile {
  entries: WorkspaceEntry[];

  /** Entries or files that could not be used, and why. */
  problems: string[];
}

/** The display name of an entry: its own, or the folder name. */
export function entryName(e: WorkspaceEntry): string {
  return e.name ?? (basename(e.path.replace(/[\\/]+$/, "")) || e.path);
}

const lower = (s: string) => s.toLowerCase();

/**
 * Read and check workspaces.json. Bad entries are skipped with a problem each; a duplicate name or
 * a second `primary` is reported and dropped, so the rest of the file still applies.
 */
export function parseWorkspaces(text: string | undefined, label = "workspaces.json"): WorkspacesFile {
  const problems: string[] = [];

  if (text === undefined || !text.trim()) {
    return { entries: [], problems };
  }

  let raw: unknown;

  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { entries: [], problems: [`${label}: not valid JSON (${(err as Error).message}); the file is ignored`] };
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { entries: [], problems: [`${label}: expected { "workspaces": [ … ] }; the file is ignored`] };
  }

  const top = { ...(raw as Record<string, unknown>) };

  for (const k of RESERVED) {
    if (k in top) {
      problems.push(`${label}: "${k}" is not supported yet and is ignored`);
      delete top[k];
    }
  }

  const unknownTop = Object.keys(top).filter((k) => k !== "workspaces");

  if (unknownTop.length) {
    problems.push(`${label}: unknown key ${unknownTop.map((k) => `"${k}"`).join(", ")} is ignored`);
  }

  if (top.workspaces !== undefined && !Array.isArray(top.workspaces)) {
    return { entries: [], problems: [...problems, `${label}: "workspaces" must be a list; the file is ignored`] };
  }

  const entries: WorkspaceEntry[] = [];
  const names                     = new Set<string>();
  let primary: string | undefined;

  for (const [i, item] of ((top.workspaces as unknown[]) ?? []).entries()) {
    const where = `${label}: entry ${i + 1}`;

    const obj =
      item && typeof item === "object" && !Array.isArray(item) ? { ...(item as Record<string, unknown>) } : item;

    if (obj && typeof obj === "object") {
      for (const k of RESERVED) {
        if (k in (obj as Record<string, unknown>)) {
          problems.push(`${where}: "${k}" is not supported yet and is ignored`);
          delete (obj as Record<string, unknown>)[k];
        }
      }
    }

    const parsed = entrySchema.safeParse(obj);

    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const at    = issue?.path.length ? `${issue.path.join(".")}: ` : "";

      problems.push(`${where}: ${at}${issue?.message ?? "invalid"}; skipped`);

      continue;
    }

    const e    = parsed.data as WorkspaceEntry;
    const name = entryName(e);

    if (names.has(lower(name))) {
      problems.push(`${where}: the name "${name}" is already used; skipped`);

      continue;
    }

    names.add(lower(name));

    if (e.primary) {
      if (primary) {
        problems.push(`${where}: only one workspace can be primary ("${primary}" is); primary ignored`);
        e.primary = undefined;
      } else {
        primary = name;
      }
    }

    entries.push(e);
  }

  return { entries, problems };
}

/** Write the file. Changes made through MultiFox keep a trusted project trusted (see preservingTrust). */
export function writeWorkspacesFile(paths: MultiFoxPaths, entries: WorkspaceEntry[]): void {
  const clean = entries.map((e) => ({
    ...(e.name ? { name: e.name } : {}),
    path:   e.path,
    access: e.access ?? "read-write",
    ...(e.primary ? { primary: true } : {}),
  }));

  preservingTrust(paths, () => writeJson(paths.project.workspaces, { workspaces: clean }));
}

/**
 * How a folder is written in the file: relative to the project when it is close by (`../api`), so
 * the file works for everyone who clones the project, otherwise `~/…` or absolute. Both sides are
 * compared by their real path, because the project may be opened through a link or a Windows short
 * name (`RUNNER~1`). A relative path is used only when it leads back to the same folder.
 */
export function pathForFile(projectRoot: string, dir: string, home = homedir()): string {
  const real = realPath(resolve(dir)) ?? dir;
  const rel  = relative(realPath(resolve(projectRoot)) ?? projectRoot, real);

  if (rel === "") {
    return ".";
  }

  const nearby = !isAbsolute(rel) && rel.split(sep).filter((p) => p === "..").length <= 2;

  if (nearby && relative(realPath(resolve(projectRoot, rel)) ?? "", real) === "") {
    return rel.split(sep).join("/");
  }

  const fromHome = relative(home, dir);

  if (fromHome && !isAbsolute(fromHome) && !fromHome.startsWith("..")) {
    return `~/${fromHome.split(sep).join("/")}`;
  }

  return dir;
}

/** Folders no workspace may be, contain or lie in: MultiFox, Claude and Copilot homes. */
function homeConfigDirs(paths: MultiFoxPaths, home: string): string[] {
  return [paths.global.root, join(home, ".multifox"), ...toolHomes(home)];
}

/**
 * Resolve a folder for use as a workspace (see resolveWorkDir), and refuse protected ones: a folder
 * that holds MultiFox, Claude, Copilot or git configuration, or one that contains the MultiFox,
 * Claude or Copilot home (an agent could read the logins there without asking).
 */
export function checkWorkspaceDir(
  paths: MultiFoxPaths,
  base: string,
  path: string,
  home = homedir(),
): { dir?: string; error?: string; warning?: string } {
  const r = resolveWorkDir(base, path);

  if (!r.dir) {
    return r;
  }

  if (isProtectedPath(r.dir, { projectRoot: paths.projectRoot, globalRoot: paths.global.root, home })) {
    return { error: `${r.dir} holds MultiFox, Claude, Copilot or git configuration and cannot be a working folder` };
  }

  const holds = homeConfigDirs(paths, home).find((d) => isInside(r.dir!, d));

  if (holds) {
    return {
      error: `${r.dir} contains ${holds}, where MultiFox, Claude or Copilot keep their settings and logins; pick a narrower folder`,
    };
  }

  try {
    if (!statSync(r.dir).isDirectory()) {
      return { error: `Not a folder: ${r.dir}` };
    }
  } catch {
    return { error: `No such folder: ${r.dir}` };
  }

  return r;
}
