import { mkdirSync, readFileSync, writeFileSync, existsSync, renameSync } from "node:fs";
import { dirname } from "node:path";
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

/** Atomic write: write to tmp, then rename. */
export function writeText(path: string, content: string): void {
  ensureDir(dirname(path));

  const tmp = `${path}.${process.pid}.tmp`;

  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, path);
}

export function readYaml<T = unknown>(path: string): T | undefined {
  const text = readText(path);

  if (text === undefined) {
    return undefined;
  }

  return (YAML.parse(text) ?? undefined) as T | undefined;
}

export function writeYaml(path: string, data: unknown): void {
  writeText(path, YAML.stringify(data));
}

export function readJson<T = unknown>(path: string): T | undefined {
  const text = readText(path);

  if (text === undefined || !text.trim()) {
    return undefined;
  }

  return JSON.parse(text) as T;
}

export function writeJson(path: string, data: unknown): void {
  writeText(path, JSON.stringify(data, null, 2) + "\n");
}

export { existsSync };

/** Deep merge plain objects; arrays and scalars from `over` replace those in `base`. */
export function deepMerge<T>(base: T, over: unknown): T {
  if (!isPlain(base) || !isPlain(over)) {
    return (over === undefined ? base : over) as T;
  }

  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };

  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) {
      continue;
    }

    out[k] = k in out ? deepMerge(out[k], v) : v;
  }

  return out as T;
}

function isPlain(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
