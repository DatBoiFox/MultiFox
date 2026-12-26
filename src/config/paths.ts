import { homedir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { existsSync } from "node:fs";

interface ScopePaths {
  root: string;
  config: string;
  providers: string;
  agents: string;
  skills: string;
  tools: string;
  modes: string;
  workflows: string;
  mcp: string;
  icons: string;
  themes: string;
}

export interface MultiFoxPaths {
  global: ScopePaths & { logs: string };
  project: ScopePaths & {
    state: string;
    sessions: string;
    worktrees: string;
    runs: string;
    legacyRuns: string;

    /** `.multifox/workspaces.json`: the folders agents may use, and how (see config/workspaces.ts). */
    workspaces: string;
  };
  projectRoot: string;

  /** Whether project-scope config is trusted (see config/trust.ts). Set by loadConfig. */
  trusted?: boolean;
}

function scope(root: string): ScopePaths {
  return {
    root,
    config:    join(root, "config.yaml"),
    providers: join(root, "providers.yaml"),
    agents:    join(root, "agents"),
    skills:    join(root, "skills"),
    tools:     join(root, "tools"),
    modes:     join(root, "modes"),
    workflows: join(root, "workflows"),
    mcp:       join(root, "mcp.json"),
    icons:     join(root, "icons"),
    themes:    join(root, "themes"),
  };
}

/**
 * A path as a key to compare or store: lower case on Windows, where paths have no case. `mac` folds
 * on macOS as well (sandbox names and mounts). Keys already saved on disk use this form.
 */
export function pathKey(p: string, o: { mac?: boolean; platform?: NodeJS.Platform } = {}): string {
  const platform = o.platform ?? process.platform;

  return platform === "win32" || (o.mac && platform === "darwin") ? p.toLowerCase() : p;
}

/** Whether two paths are the same by `pathKey` (neither is resolved). */
export function samePath(a: string, b: string, o: { mac?: boolean } = {}): boolean {
  return pathKey(a, o) === pathKey(b, o);
}

/** Walk up from cwd looking for an existing .multifox dir (or a .git root); fall back to cwd. */
function findProjectRoot(cwd: string, globalRoot?: string): string {
  let dir = resolve(cwd);
  let gitRoot: string | undefined;

  for (;;) {
    const candidate = join(dir, ".multifox");

    // Global homes (~/.multifox, or MULTIFOX_HOME) are not project markers.
    const isGlobal = [globalRoot, join(homedir(), ".multifox")].some(
      (g) => g && samePath(resolve(g), resolve(candidate)),
    );

    if (existsSync(candidate) && !isGlobal) {
      return dir;
    }

    if (!gitRoot && existsSync(join(dir, ".git"))) {
      gitRoot = dir;
    }

    const parent = dirname(dir);

    if (parent === dir) {
      break;
    }

    dir = parent;
  }

  return gitRoot ?? resolve(cwd);
}

/** The global MultiFox folder: MULTIFOX_HOME, or ~/.multifox. */
export function globalHome(): string {
  return process.env.MULTIFOX_HOME ?? join(homedir(), ".multifox");
}

export function resolvePaths(cwd = process.cwd(), opts: { exactRoot?: boolean } = {}): MultiFoxPaths {
  const globalRoot  = globalHome();
  const projectRoot = opts.exactRoot ? resolve(cwd) : findProjectRoot(cwd, globalRoot);
  const projectDir  = join(projectRoot, ".multifox");
  const state       = join(projectDir, "state");

  return {
    global: { ...scope(globalRoot), logs: join(globalRoot, "logs") },
    project: {
      ...scope(projectDir),
      state,
      sessions:  join(state, "sessions"),
      worktrees: join(projectDir, "worktrees"),
      runs:      join(state, "runs"),

      /** Where runs used to live; moved to `runs` once the project is trusted. */
      legacyRuns: join(projectDir, "runs"),
      workspaces: join(projectDir, "workspaces.json"),
    },
    projectRoot,
  };
}
