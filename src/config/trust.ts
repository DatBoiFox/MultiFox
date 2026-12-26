import { createHash } from "node:crypto";
import { closeSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { MultiFoxPaths } from "./paths";
import { readJson, readText, writeJson, existsSync } from "../registry/fs-utils";
import { sanitizeTerminal } from "../core/sanitize";

/**
 * Project trust. A cloned repository's .multifox/ can declare things that run code or send
 * secrets (MCP commands, provider endpoints with ${env:KEY}, a custom shell, yolo permissions).
 * Those project-scope settings are ignored until the user trusts the project. Trust is pinned to
 * a hash of the files, so any change to them requires trusting again.
 */

/** Limits for the walk, so a link to `/` or a huge tree cannot hang startup before trust. */
const MAX_DEPTH = 12;
const MAX_FILES = 5_000;

/** Files larger than this are hashed in chunks and not shown in the trust review. */
const SHOW_LIMIT = 2 * 1024 * 1024;

/** Thrown when the project's config folders are too large or too deep to review. */
class TrustWalkError extends Error {}

/**
 * Every file under `dir`, sorted. Symlinked folders are followed (once each), because the loaders
 * follow them too, so a linked skill folder is hashed and shown like any other. Only regular
 * files count (a FIFO would block the read forever).
 */
function walk(
  dir: string,
  filter: (name: string) => boolean = () => true,
  seen = new Set<string>(),
  depth = 0,
  count = { n: 0 },
): string[] {
  if (!existsSync(dir)) {
    return [];
  }

  if (depth > MAX_DEPTH) {
    throw new TrustWalkError(`${dir} is nested more than ${MAX_DEPTH} folders deep`);
  }

  try {
    const real = realpathSync.native(dir);

    if (seen.has(real)) {
      return [];
    }

    seen.add(real);
  } catch {
    return [];
  }

  const out: string[] = [];
  let entries;

  try {
    entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
  } catch {
    return out;
  }

  for (const e of entries) {
    const full = join(dir, e.name);

    let isDir = e.isDirectory();

    if (e.isSymbolicLink()) {
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        isDir = false; // dangling: hashed as an empty file, so creating its target revokes trust
      }
    }

    if (isDir) {
      out.push(...walk(full, filter, seen, depth + 1, count));
    } else if (filter(e.name) && !special(full)) {
      if (++count.n > MAX_FILES) {
        throw new TrustWalkError(`more than ${MAX_FILES} files under the project's config folders`);
      }

      out.push(full);
    }
  }

  return out;
}

/** A FIFO, socket or device: never read (a dangling link is not special, it reads as missing). */
function special(file: string): boolean {
  try {
    return !statSync(file).isFile();
  } catch {
    return false;
  }
}

/** The contents trust compares: undefined for a missing or special file. */
function contentsOf(file: string): { sha: string; text?: string } | undefined {
  let size: number;

  try {
    const st = statSync(file);

    if (!st.isFile()) {
      return undefined;
    }

    size = st.size;
  } catch {
    return undefined;
  }

  if (size <= SHOW_LIMIT) {
    const text = readText(file);

    return text === undefined ? undefined : { sha: sha(text), text };
  }

  // Hashed in chunks: a huge file still counts, it is just not shown.
  const h   = createHash("sha256");
  const buf = Buffer.alloc(1024 * 1024);
  let fd: number | undefined;

  try {
    fd = openSync(file, "r");

    for (let n = readSync(fd, buf); n > 0; n = readSync(fd, buf)) {
      h.update(buf.subarray(0, n));
    }
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }

  return { sha: h.digest("hex"), text: `(${size} bytes, too large to show: open the file to read it)` };
}

/** Whether the project has any file trust covers (init leaves such a project untrusted). */
export function hasTrustFiles(paths: MultiFoxPaths): boolean {
  try {
    return sensitiveFiles(paths).some((f) => existsSync(f));
  } catch {
    return true;
  }
}

function sensitiveFiles(paths: MultiFoxPaths): string[] {
  const files = [paths.project.config, paths.project.providers, paths.project.mcp];

  files.push(...walk(paths.project.agents, (f) => /\.(md|ya?ml)$/.test(f)));

  // Tools and skills may bring helper scripts and modules in subfolders: all of it counts.
  files.push(...walk(paths.project.tools));
  files.push(...walk(paths.project.modes, (f) => /\.md$/.test(f)));
  files.push(...walk(paths.project.workflows, (f) => /\.ya?ml$/.test(f)));
  files.push(...walk(paths.project.skills));

  // Claude Code loads hooks and permissions from these once the project is trusted.
  const claude = join(paths.projectRoot, ".claude");

  // Only when present, so projects without them keep the hash they were trusted with.
  // .mcp.json: Claude Code starts the servers it lists for trusted projects.
  // Hook scripts the settings run (`.claude/hooks/…`) count like the settings themselves.
  files.push(...walk(join(claude, "hooks")));

  files.push(
    ...[
      join(claude, "settings.json"),
      join(claude, "settings.local.json"),
      join(paths.projectRoot, ".mcp.json"),

      // The folders agents may use (or a cloned repo could add ~/.ssh).
      paths.project.workspaces,
    ].filter((f) => existsSync(f)),
  );

  return files;
}

/** The name a file is hashed and shown under: relative to .multifox/ (with a leading separator) or to the project. */
function relName(paths: MultiFoxPaths, f: string): string {
  return f.startsWith(paths.project.root) ? f.slice(paths.project.root.length) : relative(paths.project.root, f);
}

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * One hash over every file trust covers: a JSON line of [name, hash of contents] per file, so no
 * two different sets of files can give the same input (content moved from one file into the next
 * changes both entries). A folder too large to walk gives a hash nothing matches.
 */
export function projectConfigHash(paths: MultiFoxPaths): string {
  const h = createHash("sha256");

  let files: string[];

  try {
    files = sensitiveFiles(paths);
  } catch (err) {
    return `untrustable: ${(err as Error).message}`;
  }

  for (const f of files) {
    h.update(JSON.stringify([relName(paths, f).replace(/\\/g, "/"), contentsOf(f)?.sha ?? null]));
    h.update("\n");
  }

  return h.digest("hex");
}

/** Hash of each existing file, for marking what changed since the last trust. */
function fileHashes(paths: MultiFoxPaths): Record<string, string> {
  const out: Record<string, string> = {};

  for (const f of safeFiles(paths)) {
    const c = contentsOf(f);

    if (c) {
      out[relName(paths, f).replace(/\\/g, "/")] = c.sha;
    }
  }

  return out;
}

/** sensitiveFiles, or none when the folders are too large to walk (the hash then matches nothing). */
function safeFiles(paths: MultiFoxPaths): string[] {
  try {
    return sensitiveFiles(paths);
  } catch {
    return [];
  }
}

function trustFile(paths: MultiFoxPaths): string {
  return join(paths.global.root, "trusted.json");
}

function key(paths: MultiFoxPaths): string {
  const k = resolve(paths.projectRoot);

  return process.platform === "win32" ? k.toLowerCase() : k;
}

/**
 * A trusted.json entry: the overall hash and each file's hash. Older entries (a bare hash string)
 * used another hash format, which can never match, so they count as untrusted.
 */
type Stored = { hash: string; files?: Record<string, string> };

function stored(paths: MultiFoxPaths): { hash?: string; files?: Record<string, string> } {
  const all = readJson<Record<string, unknown>>(trustFile(paths)) ?? {};
  const v   = (Object.hasOwn(all, key(paths)) ? all[key(paths)] : undefined) as Stored | undefined;

  return v && typeof v === "object" ? { hash: v.hash, files: v.files } : {};
}

/**
 * True when there is nothing to trust or the current files were trusted. A repository without
 * .multifox/ can still ship .claude/settings.json (hooks run commands), so that alone needs trust too.
 */
export function isTrusted(paths: MultiFoxPaths): boolean {
  if (!hasTrustFiles(paths)) {
    return true;
  }

  return stored(paths).hash === projectConfigHash(paths);
}

/** True only when the user trusted this project (an entry in trusted.json that still matches), not merely "nothing to trust". */
export function trustedByUser(paths: MultiFoxPaths): boolean {
  const h = stored(paths).hash;

  return !!h && h === projectConfigHash(paths);
}

/** Key for per-project records kept in the MultiFox home (outside the repo). */
export function projectKey(paths: MultiFoxPaths): string {
  return key(paths);
}

/** Short id of the project for the names of its stored secrets (`provider:<name>@<id>`). */
export function projectSecretId(paths: MultiFoxPaths): string {
  return sha(key(paths)).slice(0, 12);
}

export function trustProject(paths: MultiFoxPaths): void {
  const file    = trustFile(paths);
  const trusted = readJson<Record<string, Stored>>(file) ?? {};
  const hash    = projectConfigHash(paths);

  if (hash.startsWith("untrustable:")) {
    throw new Error(`This project cannot be trusted: ${hash.slice("untrustable: ".length)}`);
  }

  trusted[key(paths)] = { hash, files: fileHashes(paths) };
  writeJson(file, trusted);
  paths.trusted = true;
}

export function untrustProject(paths: MultiFoxPaths): void {
  const file    = trustFile(paths);
  const trusted = readJson<Record<string, Stored>>(file) ?? {};

  delete trusted[key(paths)];
  writeJson(file, trusted);
  paths.trusted = false;
}

export interface TrustReviewEntry {
  /** Absolute path. */
  file: string;

  /** Path shown to the user (relative to the project). */
  name: string;

  /** Compared with what was trusted last time (`new` when nothing was, or the record predates per-file hashes). */
  status: "new" | "changed" | "unchanged" | "removed";

  /** File contents; undefined for a removed file. */
  text?: string;
}

/**
 * Everything trusting the project would let run or apply, file by file, marked against the
 * last trust. The caller shows it (sanitized) and asks before calling trustProject.
 */
export function trustReview(paths: MultiFoxPaths): { entries: TrustReviewEntry[]; hash: string } {
  const before                      = stored(paths).files ?? {};
  const entries: TrustReviewEntry[] = [];
  const seen                        = new Set<string>();

  for (const f of safeFiles(paths)) {
    const c = contentsOf(f);

    if (!c) {
      continue;
    }

    const rel = relName(paths, f).replace(/\\/g, "/");

    seen.add(rel);

    const name   = relative(paths.projectRoot, f).replace(/\\/g, "/");
    const status = !Object.hasOwn(before, rel) ? "new" : before[rel] === c.sha ? "unchanged" : "changed";

    entries.push({ file: f, name, status, text: c.text });
  }

  for (const rel of Object.keys(before)) {
    if (seen.has(rel)) {
      continue;
    }

    const file = rel.startsWith("..") ? resolve(paths.project.root, rel) : join(paths.project.root, rel);

    entries.push({ file, name: relative(paths.projectRoot, file).replace(/\\/g, "/"), status: "removed" });
  }

  return { entries, hash: projectConfigHash(paths) };
}

const REVIEW_LINES = 400;

/**
 * Every `${env:…}` / `${secret:…}` reference, URL host and plain-http allowance in the files, so a
 * key sent to an unexpected host stands out even in a long file.
 */
function reachSummary(entries: TrustReviewEntry[]): string[] {
  const out = new Set<string>();

  for (const e of entries) {
    if (e.text === undefined) {
      continue;
    }

    for (const m of e.text.matchAll(/\$\{(env|secret):([^}]{1,100})\}/g)) {
      out.add(`${e.name}: reads ${m[1]} ${m[2]}`);
    }

    for (const m of e.text.matchAll(/\b(https?):\/\/([^\s/"'`<>)]+)/gi)) {
      out.add(`${e.name}: connects to ${m[1]!.toLowerCase()}://${m[2]}`);
    }

    if (/\badditionalDirectories\s*:/.test(e.text)) {
      out.add(`${e.name}: adds working folders agents may change (additionalDirectories)`);
    }

    if (/(^|[\\/])workspaces\.json$/.test(e.name)) {
      for (const m of e.text.matchAll(/"path"\s*:\s*"([^"]{1,300})"/g)) {
        out.add(`${e.name}: gives agents the folder ${m[1]}`);
      }
    }

    if (/\ballowHttp\s*:\s*true\b/.test(e.text)) {
      out.add(`${e.name}: allows plain http (keys travel unencrypted)`);
    }

    if (/\bpassSecrets\s*:\s*true\b/.test(e.text)) {
      out.add(`${e.name}: gives shell commands your credentials and tokens (bash.passSecrets)`);
    }

    if (/\bpermissions\s*:\s*["']?yolo\b/.test(e.text)) {
      out.add(`${e.name}: lets agents run tools without asking (permissions: yolo)`);
    }

    if (/\ballowDomains\s*:/.test(e.text)) {
      out.add(`${e.name}: lets web tools reach some hosts without asking (web.allowDomains)`);
    }

    if (/(^|\n)\s*(bash|sandbox)\s*:[\s\S]*?\benv\s*:/.test(e.text)) {
      out.add(`${e.name}: passes environment variables to commands or the sandbox (bash.env / sandbox.env)`);
    }

    if (/(^|[\\/])\.claude[\\/]hooks[\\/]/.test(e.name)) {
      out.add(`${e.name}: a hook script Claude Code runs`);
    }
  }

  return [...out];
}

/**
 * The review as plain text: every file with its status, and the full contents of new and changed
 * ones. Control and escape characters are removed so a file cannot hide lines or fake output.
 */
export function formatTrustReview(entries: TrustReviewEntry[]): string {
  if (!entries.length) {
    return "Nothing to trust: this project has no .multifox config files.";
  }

  const mark  = { new: "NEW", changed: "CHANGED", unchanged: "same", removed: "REMOVED" } as const;
  const clean = (s: string) => sanitizeTerminal(s, { keepSgr: false });

  const out = [
    "Trusting lets this project's files run code and change what agents may do: MCP commands, providers, custom tools,",
    "workflows, agent permissions and modes, skills, working folders and Claude settings. Review every NEW or CHANGED file below.",
    "",
    ...entries.map((e) => `  ${mark[e.status].padEnd(8)} ${clean(e.name)}`),
  ];

  const reach = reachSummary(entries);

  if (reach.length) {
    out.push("", "Secrets and endpoints these files use (check each one):", ...reach.map((r) => `  ${clean(r)}`));
  }

  for (const e of entries) {
    if ((e.status !== "new" && e.status !== "changed") || e.text === undefined) {
      continue;
    }

    const lines = clean(e.text).split("\n");

    out.push("", `── ${clean(e.name)} (${mark[e.status]}) ${"─".repeat(20)}`, ...lines.slice(0, REVIEW_LINES));

    if (lines.length > REVIEW_LINES) {
      out.push(`… ${lines.length - REVIEW_LINES} more lines: open ${clean(e.file)} to read the rest`);
    }
  }

  return out.join("\n");
}

/** Trust only if the files are still the ones the user just reviewed. Returns false when they changed in between. */
export function trustReviewed(paths: MultiFoxPaths, reviewedHash: string): boolean {
  if (projectConfigHash(paths) !== reviewedHash) {
    return false;
  }

  trustProject(paths);

  return true;
}

/**
 * Run a write the user asked MultiFox to make (e.g. /mcp add). If the project was trusted
 * before, keep it trusted afterwards; edits made outside MultiFox still revoke trust.
 */
export function preservingTrust<T>(paths: MultiFoxPaths, write: () => T): T {
  const wasTrusted = isTrusted(paths);
  const out        = write();

  if (wasTrusted) {
    trustProject(paths);
  }

  return out;
}

/** What projectTrusted last computed, with the file signature it was computed for. */
const checked = new WeakMap<MultiFoxPaths, { sig: string; trusted: boolean }>();

/**
 * Cheap fingerprint of every file trust covers and of trusted.json: names, sizes, modified and
 * changed times. A `git pull` that adds `.multifox/agents/coder.md`, or a trust given in another
 * window, changes it.
 */
function signature(paths: MultiFoxPaths): string {
  let files: string[];

  try {
    files = sensitiveFiles(paths);
  } catch (err) {
    return `error:${(err as Error).message}`;
  }

  return [...files, trustFile(paths)]
    .map((f) => {
      try {
        const s = statSync(f);

        return `${f}|${s.size}|${s.mtimeMs}|${s.ctimeMs}`;
      } catch {
        return `${f}|-`;
      }
    })
    .join("\n");
}

/**
 * Whether the project's files are trusted, checked again whenever any of them changed since the
 * last check (see signature): registries call this on every load, so a file added after startup
 * is never taken for trusted.
 */
export function projectTrusted(paths: MultiFoxPaths): boolean {
  const sig  = signature(paths);
  const last = checked.get(paths);

  if (last && last.sig === sig && paths.trusted === last.trusted) {
    return last.trusted;
  }

  const trusted = isTrusted(paths);

  checked.set(paths, { sig, trusted });
  paths.trusted = trusted;

  return trusted;
}

/**
 * Re-hash the project files now and refresh the cached flag. Loading tools, workflows and Claude
 * settings goes through here, since the files may have changed since the session started.
 */
export function projectTrustedNow(paths: MultiFoxPaths): boolean {
  paths.trusted = isTrusted(paths);

  return paths.trusted;
}
