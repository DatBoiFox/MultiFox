import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isUncOrDevicePath, realPath, resolveInside, toolPath } from "./path-guard";

/**
 * The working folders of an agent: its own working directory plus the extra directories the user
 * added (`additionalDirectories`, `--add-dir`, `/add-dir`). Anything an agent does outside all of
 * them (read, write, delete, list, or a shell command that names such a path) needs the user's
 * approval every time, whatever the permission level, and an "always" answer never covers it.
 */
export interface WorkRoots {
  cwd: string;

  /** Added working directories (absolute). */
  extra?: string[];

  /** Read-only workspaces (absolute, also listed in `extra` or the cwd): reads only, writes refused. */
  readOnly?: string[];
}

export function allRoots(w: WorkRoots): string[] {
  return [w.cwd, ...(w.extra ?? [])];
}

/**
 * Whether `p` (relative to the agent's cwd, `~` allowed) lies inside one of the working folders,
 * after resolving symlinks. UNC and device paths, `~name`, and dangling links count as outside.
 */
export function insideRoots(w: WorkRoots, p: string): boolean {
  const expanded = toolPath(p);

  if (expanded === undefined || isUncOrDevicePath(expanded)) {
    return false;
  }

  const abs = resolve(w.cwd, expanded);

  return allRoots(w).some((root) => resolveInside(root, abs) !== undefined);
}

/** Devices every program writes to; not files anywhere. */
export const SAFE_DEVICES = new Set([
  "/dev/null",
  "/dev/stdout",
  "/dev/stderr",
  "/dev/stdin",
  "/dev/tty",
  "/dev/zero",
  "/dev/random",
  "/dev/urandom",
  "nul",
  "nul:",
  "con",
  "$null",
]);

/** Characters that end a path inside a command line. */
const STOP = "\\s'\"`;|&<>(){},";

/** Absolute paths (`/x`, `C:\x`, `\\host`), home paths (`~`) and parent paths (`..`) at a word start. */
const PATH_START = new RegExp(
  `(?:^|[\\s'"\`=;|&<>(){},])((?:[A-Za-z]:[\\\\/]|[\\\\/]|~|\\.\\.(?=[\\\\/]|$|[${STOP}]))[^${STOP}]*)`,
  "g",
);

/** The words of a command line (split once, so long words cost linear time). */
const WORD_SPLIT = new RegExp(`[${STOP}]+`);

/** A word with a `..` component anywhere (`src/../../x`). */
const PARENT_PART = /(^|[\\/])\.\.([\\/]|$)/;

/** A path glued to an option: `-T/etc/x`, `--file=~/x`, `-Path:C:\x`. */
const OPTION_PATH = /^--?[A-Za-z][\w-]*[=:]?(?=[\\/~]|[A-Za-z]:[\\/]|\.\.)/;

/** Windows drive-relative paths (`C:Users\x`): relative to that drive's own current folder. */
const DRIVE_RELATIVE = /^[A-Za-z]:[^\\/:]+\\/;

/** Variables that name folders outside the project (bash, cmd and PowerShell spellings). */
const DIR_VARS =
  "HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|OLDPWD|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\\(X86\\)|SYSTEMROOT|WINDIR|HOMEDRIVE|HOMEPATH|PUBLIC|ALLUSERSPROFILE|PROFILE|XDG_[A-Z_]+";

const DIR_VAR = new RegExp(`\\$\\{?(?:${DIR_VARS})\\b|%(?:${DIR_VARS})%|\\$env:(?:${DIR_VARS})\\b`, "i");

/**
 * `cd` / `pushd` / `Set-Location` with no folder (home), `-` (the previous folder), or the
 * PowerShell and cmd spellings `cd..`, `cd\` and `cd /` (parent, drive root, filesystem root).
 * A line break separates commands like `;`.
 */
const CD_AWAY =
  /(?:^|[;&|(\r\n]\s*)(?:cd|chdir|pushd|set-location|sl)(?:\s+-|\s+~|\.\.|\\|\s+[\\/])?\s*(?:$|[;&|)\r\n])/i;

/**
 * The first place in a shell command line that reaches outside the working folders, or undefined.
 * It reads the text, so it catches literal paths (`/etc/x`, `C:\x`, `../x`, `~/x`, `$HOME/x`,
 * `%APPDATA%`, `cd` with no folder) but not a path built at run time (`cd $(…)`, a script that
 * opens files itself).
 */
export function commandReachesOutside(command: string, w: WorkRoots): string | undefined {
  // `$PWD` and `%CD%` are the working folder itself: `$PWD/..` is a parent path like `./..`.
  const text = command.replace(/\$\{?PWD\}?|%CD%/gi, ".");

  if (DIR_VAR.test(text)) {
    return text.match(DIR_VAR)![0];
  }

  if (CD_AWAY.test(text)) {
    return text.match(CD_AWAY)![0].trim();
  }

  const candidates: string[] = [];

  // Only at the start of a word, so the `/x` inside `https://host/x` or `s/a/b/` is not a path.
  for (const m of text.matchAll(PATH_START)) {
    candidates.push(m[1]!);
  }

  for (const word of text.split(WORD_SPLIT)) {
    // `curl -d @/etc/x` reads the file; an option may carry a path glued to it.
    const bare = word.replace(/^@/, "");
    const opt  = OPTION_PATH.exec(bare);
    const p    = opt ? bare.slice(opt[0].length) : bare;

    if (p !== word && /^([\\/~]|[A-Za-z]:[\\/]|\.\.)/.test(p)) {
      candidates.push(p);
    } else if (PARENT_PART.test(p)) {
      candidates.push(p);
    } else if (process.platform === "win32" && DRIVE_RELATIVE.test(p)) {
      candidates.push(p);
    }
  }

  for (const raw of candidates) {
    const p = raw.replace(/[.,:;]+$/, "") || raw;

    if (SAFE_DEVICES.has(p.toLowerCase())) {
      continue;
    }

    // Single-letter switches (`cmd /c`, `dir /s`, `/?`), and a lone `/` used as an operator.
    if (/^\/[A-Za-z?]$/.test(p) || p === "/" || p === "\\") {
      continue;
    }

    if (!insideRoots(w, p)) {
      return raw;
    }
  }

  return undefined;
}

/** More brace alternatives than this are not checked one by one: the pattern counts as outside. */
const MAX_ALTERNATIVES = 256;

/** The patterns `{a,b}` groups stand for (innermost first), or undefined when there are too many. */
function expandBraces(pattern: string): string[] | undefined {
  const out: string[] = [];
  const todo          = [pattern];

  while (todo.length) {
    const p = todo.pop()!;
    const m = /\{([^{}]*)\}/.exec(p);

    if (!m) {
      out.push(p);

      continue;
    }

    for (const alt of m[1]!.split(",")) {
      todo.push(p.slice(0, m.index) + alt + p.slice(m.index + m[0].length));
    }

    if (out.length + todo.length > MAX_ALTERNATIVES) {
      return undefined;
    }
  }

  return out;
}

/**
 * Whether a glob pattern reaches outside: in any brace alternative (`{..,src}/x` includes `../x`),
 * the fixed part before the first wildcard is outside.
 */
export function patternReachesOutside(pattern: string, base: string | undefined, w: WorkRoots): boolean {
  return expandBraces(pattern)?.some((p) => alternativeReachesOutside(p, base, w)) ?? true;
}

function alternativeReachesOutside(pattern: string, base: string | undefined, w: WorkRoots): boolean {
  const fixed = pattern.split(/[*?[{]/)[0] ?? "";
  const rest  = pattern.slice(fixed.length);

  if (/(^|[\\/])\.\.([\\/]|$)/.test(rest)) {
    return true;
  }

  const dir = base && !isAbsolute(fixed) && !/^~/.test(fixed) ? resolve(w.cwd, base, fixed || ".") : fixed || ".";

  return !insideRoots(w, dir);
}

/** String values in a tool input, at any depth (for tools whose arguments are not known). */
function strings(v: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 6) {
    return out;
  }

  if (typeof v === "string") {
    out.push(v);
  } else if (Array.isArray(v)) {
    v.forEach((x) => strings(x, out, depth + 1));
  } else if (v && typeof v === "object") {
    Object.values(v).forEach((x) => strings(x, out, depth + 1));
  }

  return out;
}

/**
 * For a tool MultiFox knows nothing about (MCP, custom tools): the first argument that is a path
 * outside the working folders. A value counts as a path when it starts like one (`/`, `C:\`, `~`,
 * `..`) or contains a `..` component; free text is not parsed.
 */
export function argsReachOutside(input: unknown, w: WorkRoots): string | undefined {
  for (const s of strings(input)) {
    let t = s.trim();

    // A file:// URI names a path like any other.
    if (/^file:\/\//i.test(t)) {
      try {
        t = fileURLToPath(t);
      } catch {
        return t;
      }
    }

    // Free text (with spaces) is skipped, except paths, which may contain spaces: one that starts
    // like an absolute or home path on a single line still counts.
    const spacedPath = /^([A-Za-z]:[\\/]|\\\\|\/|~[\\/])/.test(t) && !/[\r\n]/.test(t);

    if (!t || t.length > 4096 || (/\s/.test(t) && !spacedPath) || /^[a-z][a-z0-9+.-]*:\/\//i.test(t)) {
      continue;
    }

    const pathLike = /^([A-Za-z]:[\\/]|[\\/]|~)/.test(t) || /(^|[\\/])\.\.([\\/]|$)/.test(t);

    if (pathLike && !SAFE_DEVICES.has(t.toLowerCase()) && !insideRoots(w, t)) {
      return t;
    }
  }

  return undefined;
}

/** The user's home folder, for messages. */
export const HOME = homedir();

/**
 * Resolve a directory the user wants to add as a working folder: `~` and paths relative to `base`
 * are expanded, links resolved. Refused when it does not exist, is not a folder, or is a network
 * path. `warning` is set for very wide grants (the home folder, a drive or filesystem root).
 */
export function resolveWorkDir(base: string, dir: string): { dir?: string; error?: string; warning?: string } {
  const expanded = toolPath(dir.trim());

  if (!dir.trim() || expanded === undefined) {
    return { error: `Not a usable folder: ${dir}` };
  }

  if (isUncOrDevicePath(expanded)) {
    return { error: `Network and device paths cannot be working folders: ${dir}` };
  }

  const abs  = resolve(base, expanded);
  const real = realPath(abs);

  if (!real || !existsSync(real) || !statSync(real).isDirectory()) {
    return { error: `No such folder: ${abs}` };
  }

  const wide = real === HOME || dirname(real) === real;

  return {
    dir: real,
    warning: wide
      ? `${real} is ${real === HOME ? "your whole home folder" : "a whole drive"}: agents may change anything in it`
      : undefined,
  };
}

const keyOf = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);

/**
 * The read-only workspace `p` lies in, or undefined when it may be written (as far as access levels
 * go; protected folders and the outside check are separate). The most specific folder wins, so a
 * read-write workspace nested in a read-only one stays writable, and the other way round.
 */
export function readOnlyRoot(w: WorkRoots & { projectRoot?: string }, p: string): string | undefined {
  if (!w.readOnly?.length) {
    return undefined;
  }

  const expanded = toolPath(p);

  if (expanded === undefined || isUncOrDevicePath(expanded)) {
    return undefined;
  }

  const target = realPath(resolve(w.cwd, expanded));

  if (!target) {
    return undefined;
  }

  const ro = new Set(w.readOnly.map((d) => keyOf(realPath(resolve(d)) ?? d)));
  let best: { len: number; root: string; readOnly: boolean } | undefined;

  for (const root of [...(w.projectRoot ? [w.projectRoot] : []), w.cwd, ...(w.extra ?? []), ...w.readOnly]) {
    const real = realPath(resolve(root));

    if (!real || resolveInside(real, target) === undefined) {
      continue;
    }

    const readOnly = ro.has(keyOf(real));

    if (!best || real.length > best.len || (real.length === best.len && readOnly)) {
      best = { len: real.length, root: real, readOnly };
    }
  }

  return best?.readOnly ? best.root : undefined;
}

/**
 * Best effort: the first word of a shell command that names something inside a read-only
 * workspace (an absolute path, `../x`, or a word relative to the cwd such as `vendor/x`), or the
 * cwd itself when the agent works in a read-only folder. A text check, like commandReachesOutside:
 * a path built at run time is not seen. Only the sandbox enforces read-only for shell commands.
 */
export function commandTouchesReadOnly(command: string, w: WorkRoots & { projectRoot?: string }): string | undefined {
  if (!w.readOnly?.length) {
    return undefined;
  }

  const inCwd = readOnlyRoot(w, w.cwd);

  if (inCwd) {
    return inCwd;
  }

  const words = new Set<string>();

  for (const m of command.matchAll(PATH_START)) {
    words.add(m[1]!);
  }

  for (const word of command.split(new RegExp(`[${STOP}]+`))) {
    // Flags (`-rf`, `--force`) and words without a letter or a dot are not paths.
    if (word && !word.startsWith("-") && /[\w.]/.test(word)) {
      words.add(word);
    }
  }

  for (const raw of words) {
    const p = raw.replace(/[,:;]+$/, "") || raw;

    if (SAFE_DEVICES.has(p.toLowerCase()) || /^[a-z][a-z0-9+.-]*:\/\//i.test(p)) {
      continue;
    }

    if (readOnlyRoot(w, p)) {
      return raw;
    }
  }

  return undefined;
}
