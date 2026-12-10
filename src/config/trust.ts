import { createHash } from "node:crypto";
import { readdirSync, realpathSync, statSync } from "node:fs";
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

/**
 * Every file under `dir`, sorted. Symlinked folders are followed (once each), because the loaders
 * follow them too: a linked skill folder must be hashed and shown like any other.
 */
function walk(dir: string, filter: (name: string) => boolean = () => true, seen = new Set<string>()): string[] {
  if (!existsSync(dir)) {
    return [];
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
      out.push(...walk(full, filter, seen));
    } else if (filter(e.name)) {
      out.push(full);
    }
  }

  return out;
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

/** The name a file is hashed and shown under: relative to .multifox/ (with a leading separator, as before) or to the project. */
function relName(paths: MultiFoxPaths, f: string): string {
  return f.startsWith(paths.project.root) ? f.slice(paths.project.root.length) : relative(paths.project.root, f);
}

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function projectConfigHash(paths: MultiFoxPaths): string {
  const h = createHash("sha256");

  for (const f of sensitiveFiles(paths)) {
    h.update(relName(paths, f));
    h.update("\0");
    h.update(readText(f) ?? "");
    h.update("\0");
  }

  return h.digest("hex");
}

/** Hash of each existing file, for marking what changed since the last trust. */
function fileHashes(paths: MultiFoxPaths): Record<string, string> {
  const out: Record<string, string> = {};

  for (const f of sensitiveFiles(paths)) {
    const text = readText(f);

    if (text !== undefined) {
      out[relName(paths, f).replace(/\\/g, "/")] = sha(text);
    }
  }

  return out;
}

function trustFile(paths: MultiFoxPaths): string {
  return join(paths.global.root, "trusted.json");
}

function key(paths: MultiFoxPaths): string {
  const k = resolve(paths.projectRoot);

  return process.platform === "win32" ? k.toLowerCase() : k;
}

/** A trusted.json entry: the overall hash, plus (since the trust review) each file's hash. Older entries are the bare hash. */
type Stored = string | { hash: string; files?: Record<string, string> };

function stored(paths: MultiFoxPaths): { hash?: string; files?: Record<string, string> } {
  const all = readJson<Record<string, Stored>>(trustFile(paths)) ?? {};
  const v   = Object.hasOwn(all, key(paths)) ? all[key(paths)] : undefined;

  if (typeof v === "string") {
    return { hash: v };
  }

  return v && typeof v === "object" ? { hash: v.hash, files: v.files } : {};
}

/**
 * True when there is nothing to trust or the current files were trusted. A repository without
 * .multifox/ can still ship .claude/settings.json (hooks run commands), so that alone needs trust too.
 */
export function isTrusted(paths: MultiFoxPaths): boolean {
  if (sensitiveFiles(paths).every((f) => !existsSync(f))) {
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

export function trustProject(paths: MultiFoxPaths): void {
  const file    = trustFile(paths);
  const trusted = readJson<Record<string, Stored>>(file) ?? {};

  trusted[key(paths)] = { hash: projectConfigHash(paths), files: fileHashes(paths) };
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

  for (const f of sensitiveFiles(paths)) {
    const text = readText(f);

    if (text === undefined) {
      continue;
    }

    const rel = relName(paths, f).replace(/\\/g, "/");

    seen.add(rel);

    const name   = relative(paths.projectRoot, f).replace(/\\/g, "/");
    const status = !Object.hasOwn(before, rel) ? "new" : before[rel] === sha(text) ? "unchanged" : "changed";

    entries.push({ file: f, name, status, text });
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

/** Cached on the paths object by loadConfig; computed on demand otherwise. */
export function projectTrusted(paths: MultiFoxPaths): boolean {
  return paths.trusted ?? isTrusted(paths);
}

/**
 * Re-hash the project files now and refresh the cached flag. Loading tools, workflows and Claude
 * settings goes through here, since the files may have changed since the session started.
 */
export function projectTrustedNow(paths: MultiFoxPaths): boolean {
  paths.trusted = isTrusted(paths);

  return paths.trusted;
}
