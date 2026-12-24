import { EventEmitter } from "node:events";
import { join, resolve } from "node:path";
import { toolPath } from "./path-guard";
import type { FileLock } from "./types";
import { readJson, writeJson } from "../registry/fs-utils";

export function normalizePath(path: string, cwd = process.cwd()): string {
  const abs = resolve(cwd, toolPath(path) ?? path);

  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

/**
 * Advisory file locks with owner + TTL. Write/edit tools consult these before touching a file,
 * so two agents working in the same tree do not clobber each other.
 */
export class FileLocks extends EventEmitter {
  private locks = new Map<string, FileLock>();
  private file?: string;

  constructor(
    stateDir?: string,
    private ttlMs = 600_000,
  ) {
    super();

    if (stateDir) {
      this.file = join(stateDir, "locks.json");

      let saved: unknown;

      try {
        saved = readJson<unknown>(this.file);
      } catch {
        saved = undefined; // a damaged file: no locks
      }

      for (const l of Array.isArray(saved) ? saved : []) {
        const ok =
          l &&
          typeof l.path === "string" &&
          typeof l.owner === "string" &&
          typeof l.acquiredAt === "number" &&
          typeof l.expiresAt === "number";

        if (ok) {
          this.locks.set(l.path, { path: l.path, owner: l.owner, acquiredAt: l.acquiredAt, expiresAt: l.expiresAt });
        }
      }

      this.prune();
    }
  }

  list(): FileLock[] {
    this.prune();

    return [...this.locks.values()];
  }

  holder(path: string, cwd?: string): FileLock | undefined {
    this.prune();

    return this.locks.get(normalizePath(path, cwd));
  }

  acquire(path: string, owner: string, cwd?: string, ttlMs = this.ttlMs): { ok: boolean; holder?: string } {
    this.prune();

    const key      = normalizePath(path, cwd);
    const existing = this.locks.get(key);

    if (existing && existing.owner !== owner) {
      return { ok: false, holder: existing.owner };
    }

    const now = Date.now();

    this.locks.set(key, { path: key, owner, acquiredAt: existing?.acquiredAt ?? now, expiresAt: now + ttlMs });
    this.changed();

    return { ok: true };
  }

  release(path: string, owner: string, cwd?: string): boolean {
    const key = normalizePath(path, cwd);
    const l   = this.locks.get(key);

    if (!l || l.owner !== owner) {
      return false;
    }

    this.locks.delete(key);
    this.changed();

    return true;
  }

  releaseAll(owner: string): number {
    let n = 0;

    for (const [k, l] of this.locks) {
      if (l.owner === owner) {
        this.locks.delete(k);
        n++;
      }
    }

    if (n) {
      this.changed();
    }

    return n;
  }

  /** Check whether `owner` may write `path`. Unlocked files are writable by anyone. */
  canWrite(path: string, owner: string, cwd?: string): { ok: boolean; holder?: string } {
    const l = this.holder(path, cwd);

    return !l || l.owner === owner ? { ok: true } : { ok: false, holder: l.owner };
  }

  private prune(): void {
    const now   = Date.now();
    let changed = false;

    for (const [k, l] of this.locks) {
      if (l.expiresAt <= now) {
        this.locks.delete(k);
        changed = true;
      }
    }

    if (changed) {
      this.changed();
    }
  }

  private changed(): void {
    if (this.file) {
      writeJson(this.file, [...this.locks.values()]);
    }

    this.emit("change");
  }
}
