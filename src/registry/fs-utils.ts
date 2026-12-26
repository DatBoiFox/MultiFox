import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync, existsSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import YAML from "yaml";

export function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

export function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** Atomic write: write to tmp, then rename. `mode` (e.g. 0o600 for owner-only) applies on POSIX. */
export function writeText(path: string, content: string, mode?: number): void {
  ensureDir(dirname(path));

  const tmp = `${path}.${process.pid}.tmp`;

  writeFileSync(tmp, content, mode === undefined ? "utf8" : { encoding: "utf8", mode });
  renameSync(tmp, path);

  if (mode !== undefined) {
    try {
      chmodSync(path, mode);
    } catch {
      // not supported on this filesystem
    }
  }
}

export function readYaml<T = unknown>(path: string): T | undefined {
  const text = readText(path);

  if (text === undefined) {
    return undefined;
  }

  // `__proto__` and friends are dropped here so no caller can copy them onto a prototype later.
  return (stripUnsafeKeys(YAML.parse(text)) ?? undefined) as T | undefined;
}

export function writeYaml(path: string, data: unknown, mode?: number): void {
  writeText(path, YAML.stringify(data), mode);
}

export function readJson<T = unknown>(path: string): T | undefined {
  const text = readText(path);

  if (text === undefined || !text.trim()) {
    return undefined;
  }

  return stripUnsafeKeys(JSON.parse(text)) as T;
}

export function writeJson(path: string, data: unknown): void {
  writeText(path, JSON.stringify(data, null, 2) + "\n");
}

export { existsSync };

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Seals: the hash of a file MultiFox wrote, kept under `key` in a JSON map (`file`) in the MultiFox
 * home, outside the repo. A file agents can edit counts as MultiFox's own only while it still matches.
 */
export function writeSeal(file: string, key: string, text: string): void {
  writeJson(file, { ...readJson<Record<string, string>>(file), [key]: sha256Hex(text) });
}

export function isSealed(file: string, key: string, text: string): boolean {
  return readJson<Record<string, string>>(file)?.[key] === sha256Hex(text);
}

/**
 * Keys that reach an object's prototype when assigned with `obj[key] = ...`. They are dropped from
 * data that comes from files, the network or a model.
 */
const UNSAFE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

export function isSafeKey(key: string): boolean {
  return !UNSAFE_KEYS.has(key);
}

/** Deep copy of parsed data (JSON/YAML) with every unsafe key removed. */
export function stripUnsafeKeys<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map(stripUnsafeKeys) as T;
  }

  if (!isPlain(value)) {
    return value;
  }

  const out: Record<string, unknown> = {};

  for (const [k, v] of Object.entries(value)) {
    if (isSafeKey(k)) {
      out[k] = stripUnsafeKeys(v);
    }
  }

  return out as T;
}

/** Deep merge plain objects; arrays and scalars from `over` replace those in `base`. Unsafe keys are skipped. */
export function deepMerge<T>(base: T, over: unknown): T {
  if (!isPlain(base) || !isPlain(over)) {
    return (over === undefined ? base : over) as T;
  }

  const out: Record<string, unknown> = {};

  for (const [k, v] of Object.entries(base)) {
    if (isSafeKey(k)) {
      out[k] = v;
    }
  }

  for (const [k, v] of Object.entries(over)) {
    if (v === undefined || !isSafeKey(k)) {
      continue;
    }

    out[k] = Object.hasOwn(out, k) ? deepMerge(out[k], v) : v;
  }

  return out as T;
}

function isPlain(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Names of agents, skills, tools, modes and workflows become file or folder names. Refuse anything
 * that could point elsewhere (`..`, separators, drive letters) before a file is removed or written.
 */
/** Names that become file or folder names: no separators, no dots, so nothing can climb out. */
export const ITEM_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function checkItemName(kind: string, name: string): void {
  if (!ITEM_NAME_RE.test(name)) {
    throw new Error(`Invalid ${kind} name '${name}': use 1-64 letters, digits, - and _`);
  }
}

/**
 * Make sure a runtime-state folder in a project ignores itself in git (`.gitignore` with `*`), so
 * what MultiFox writes there (rail layout, tasks, locks, runs) never shows up as a change to commit,
 * also in a project that never ran `multifox init`.
 */
export function selfIgnoringDir(dir: string): void {
  const ignore = join(dir, ".gitignore");

  if (!existsSync(ignore)) {
    try {
      ensureDir(dir);
      writeFileSync(ignore, "# MultiFox runtime state\n*\n");
    } catch {
      // read-only or not ours: nothing to do
    }
  }
}
