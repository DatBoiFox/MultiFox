import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Every path decision for agent tools lives here, so the built-in tools and the provider
 * permission handlers (Claude, Copilot) apply the same rules.
 */

const WIN = process.platform === "win32";

/**
 * UNC (`\\host\share`, `//host/share`) and device (`\\?\`, `\\.\`) paths. Checked as text before
 * any filesystem call: on Windows, merely stat-ing `\\host\share` opens an SMB connection that
 * sends the user's NTLM hash to that host.
 */
export function isUncOrDevicePath(p: string): boolean {
  return /^[\\/]{2}/.test(p.trim());
}

/** Win32 ignores trailing dots/spaces and `:stream` suffixes; normalize so `.git.` matches `.git`. */
function normalizeComponent(c: string): string {
  if (!WIN) {
    return c;
  }

  const noStream = c.replace(/:.*$/, "");

  return noStream.replace(/[. ]+$/, "") || noStream;
}

/**
 * Real path of `abs` with every symlink resolved. Components that do not exist yet are appended
 * to the real path of the nearest existing ancestor. Returns undefined when the path cannot be
 * resolved safely: a dangling symlink (writing through it would create its target, wherever that
 * is) or a UNC path.
 */
export function realPath(abs: string): string | undefined {
  if (isUncOrDevicePath(abs)) {
    return undefined;
  }

  let existing         = abs;
  const rest: string[] = [];

  for (;;) {
    let found = false;

    try {
      lstatSync(existing); // lstat also sees dangling links
      found = true;
    } catch {
      // does not exist (or unreadable): go up
    }

    if (found) {
      break;
    }

    const parent = dirname(existing);

    if (parent === existing) {
      return join(existing, ...rest.map(normalizeComponent));
    }

    rest.unshift(basename(existing));
    existing = parent;
  }

  try {
    const real = realpathSync.native(existing);

    if (isUncOrDevicePath(real) && !isUncOrDevicePath(abs)) {
      return undefined;
    } // a link that points at a share

    return join(real, ...rest.map(normalizeComponent));
  } catch {
    return undefined; // dangling symlink or a loop
  }
}

/**
 * Tool paths as a shell or the Claude Code tools see them: `~`, `~/x` and `~\x` mean the user's
 * home. Undefined for `~name` (another user's home), which cannot be placed safely. Other paths are
 * returned unchanged. Without this, `~/.claude/settings.json` would be judged as a file inside the
 * workspace while Claude writes it in the home folder.
 */
export function expandHome(p: string, home: string = homedir()): string | undefined {
  const t = p.trimStart();

  if (!t.startsWith("~")) {
    return p;
  }

  if (t === "~") {
    return home;
  }

  if (t[1] === "/" || t[1] === "\\") {
    return join(home, t.slice(2));
  }

  return undefined;
}

function contains(root: string, target: string): boolean {
  const rel = relative(root, target);

  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Absolute path of `p` (relative to `root`) when it is inside `root` after resolving symlinks;
 * undefined when it is outside, a UNC/device path, or goes through a dangling symlink.
 */
export function resolveInside(root: string, p: string): string | undefined {
  const expanded = expandHome(p);

  if (expanded === undefined || isUncOrDevicePath(expanded) || isUncOrDevicePath(root)) {
    return undefined;
  }

  const abs = resolve(root, expanded);

  if (isUncOrDevicePath(abs)) {
    return undefined;
  }

  const realRoot   = realPath(resolve(root));
  const realTarget = realPath(abs);

  if (!realRoot || !realTarget) {
    return undefined;
  }

  return contains(realRoot, realTarget) ? abs : undefined;
}

/** Whether `p` resolves inside `root` (see resolveInside). */
export function isInside(root: string, p: string): boolean {
  return resolveInside(root, p) !== undefined;
}

export interface ProtectedRoots {
  /** The project root (the folder that holds `.multifox/`). */
  projectRoot: string;

  /** The global MultiFox home (`~/.multifox` or MULTIFOX_HOME). */
  globalRoot: string;

  /** The agent's working directory, when it differs from the project root (a worktree, path:<dir>). */
  cwd?: string;

  /** The user's home; defaults to os.homedir(). */
  home?: string;

  /** Extra working directories the user added; their own config folders are protected too. */
  extra?: string[];

  /** Read-only workspaces (see config/workspaces.ts): agents may read there but not write. */
  readOnly?: string[];
}

/** The folders whose config subfolders are protected: the project, the agent's cwd and added directories. */
function bases(r: ProtectedRoots): string[] {
  return [...new Set([r.projectRoot, ...(r.cwd ? [r.cwd] : []), ...(r.extra ?? [])])];
}

type Rule = { root: string; allow: boolean };

function rules(r: ProtectedRoots): Rule[] {
  const home        = r.home ?? homedir();
  const deny        = (root: string): Rule => ({ root, allow: false });
  const allow       = (root: string): Rule => ({ root, allow: true });
  const out: Rule[] = [];

  for (const base of bases(r)) {
    out.push(deny(join(base, ".multifox")), deny(join(base, ".git")), deny(join(base, ".claude")));
  }

  // MultiFox's own runtime state is written by MultiFox, and worktrees are agents' workspaces.
  out.push(allow(join(r.projectRoot, ".multifox", "state")), allow(join(r.projectRoot, ".multifox", "worktrees")));

  out.push(
    deny(r.globalRoot),
    deny(join(home, ".multifox")),
    deny(join(home, ".claude")),
    deny(join(home, ".copilot")),
    deny(join(home, ".config", "github-copilot")),
  );

  return out;
}

/**
 * True for paths an agent may not write on its own, only the user: MultiFox and
 * Claude/Copilot configuration (tools, hooks, MCP, providers, settings) and `.git/` (hooks run on
 * commit). Writing any of them is a route to code execution or to widening the agent's own powers.
 * The most specific matching rule wins, so `.multifox/state/` stays writable while a worktree's
 * own `.git` and `.multifox/` stay protected.
 */
const PROTECTED_MENTION =
  /(^|[\s"'=:;|&<>(\\/])\.(multifox|claude|copilot)([\s"'\\/;|&)]|$)|(^|[\s"'=:;|&<>(\\/])\.git([\s"'\\/;|&)]|$)|\.mcp\.json|github-copilot|core\.hookspath|core\.fsmonitor|\bgit\s+(-c\s+\S+\s+)*config\b/i;

/**
 * Ways to build a command at run time, which a text check cannot see through: `eval` / `iex` as a
 * command, Invoke-Expression, base64-decoded commands and PowerShell's `-EncodedCommand`. Treated
 * like a protected mention, so they need approval too.
 */
const OBFUSCATION =
  /(^|[;&|(`"']\s*)(eval|iex)\s|\binvoke-expression\b|frombase64string|\bbase64\s+(-d|--decode)\b|\b(powershell|pwsh)(\.exe)?\b[^;|&]*\s-(e|ec|enc|encodedcommand)\s+[a-z0-9+/=]{16,}/i;

const PROTECTED_NAMES = ["git", "claude", "multifox", "copilot", "mcp.json"];

/** A glob on a dot-name (`.g?t`, `.cl*`, `.*`) that could expand to one of the protected names. */
function globHitsProtected(command: string): boolean {
  for (const m of command.matchAll(/(?:^|[\s"'=:;|&<>(\\/])\.([^\s"'\\/;|&<>()]*[?*[][^\s"'\\/;|&<>()]*)/g)) {
    const glob = m[1]!;
    let re     = "";

    for (let i = 0; i < glob.length; i++) {
      const c = glob[i]!;

      if (c === "*") {
        re += ".*";
      } else if (c === "?") {
        re += ".";
      } else if (c === "[") {
        const close = glob.indexOf("]", i + 1);

        re += close > i ? glob.slice(i, close + 1) : "\\[";
        i = close > i ? close : i;
      } else {
        re += c.replace(/[.+^${}()|\\]/g, "\\$&");
      }
    }

    try {
      const rx = new RegExp(`^${re}$`, "i");

      if (PROTECTED_NAMES.some((n) => rx.test(n))) {
        return true;
      }
    } catch {
      return true; // a pattern we cannot read: ask
    }
  }

  return false;
}

/**
 * Best-effort check whether a shell command touches a protected folder (see isProtectedPath).
 * Such commands always need the user's approval, whatever the permission level: a shell can
 * write anywhere, so this is the only place a planted hook or tool could be stopped. It is a text
 * check and cannot catch every way of building a path; in yolo nothing else stands in the way.
 */
export function mentionsProtectedPath(command: string): boolean {
  return PROTECTED_MENTION.test(command) || OBFUSCATION.test(command) || globHitsProtected(command);
}

/** Folder and file names that hold config or hooks for some tool, wherever they sit in the tree. */
const CONFIG_NAMES = new Set([".git", ".claude", ".multifox", ".copilot", ".mcp.json"]);

/**
 * True when `target` (a real path) has a config component inside the project or the agent's cwd.
 * Agents may write `.multifox/state/` and inside `.multifox/worktrees/<name>/`, but not into a
 * worktree's own `.git`, `.claude` or `.mcp.json`: another agent working there would load them.
 */
function nestedConfig(target: string, roots: ProtectedRoots): boolean {
  for (const base of bases(roots)) {
    const real = realPath(resolve(base));

    if (!real || !contains(real, target)) {
      continue;
    }

    let parts = relative(real, target)
      .split(sep)
      .filter(Boolean)
      .map((c) => normalizeComponent(c).toLowerCase());

    if (parts[0] === ".multifox" && parts[1] === "state") {
      continue;
    }

    if (parts[0] === ".multifox" && parts[1] === "worktrees") {
      parts = parts.slice(3);
    }

    if (parts.some((c) => CONFIG_NAMES.has(c))) {
      return true;
    }
  }

  return false;
}

export function isProtectedPath(p: string, roots: ProtectedRoots): boolean {
  const expanded = expandHome(p, roots.home);

  if (expanded === undefined || isUncOrDevicePath(expanded)) {
    return true;
  }

  const target = realPath(resolve(roots.cwd ?? roots.projectRoot, expanded));

  if (!target) {
    return true;
  }

  if (nestedConfig(target, roots)) {
    return true;
  }

  let best: { len: number; allow: boolean } | undefined;

  for (const rule of rules(roots)) {
    const root = realPath(resolve(rule.root));

    if (!root || !contains(root, target)) {
      continue;
    }

    if (!best || root.length > best.len || (root.length === best.len && !rule.allow)) {
      best = { len: root.length, allow: rule.allow };
    }
  }

  return best ? !best.allow : false;
}
