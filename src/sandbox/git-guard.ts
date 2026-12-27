import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { isAbsolute, join, resolve } from "node:path";
import { configListing, repoProgramKeys } from "../core/worktree";
import { samePath } from "../config/paths";

/**
 * The sandbox mounts `.git/config` and `.git/hooks` read-only; the rest of `.git` stays writable,
 * or agents could not use git. Two things in it would still make git on this computer run a
 * program the guest chose, the next time the user (or an editor) runs git there:
 *
 * - `.git/commondir`: git then reads config and hooks from the folder it names. git never writes
 *   one in a repository's own git folder, and a worktree's must point back at that folder. One
 *   that names the git folder itself (`.`) changes nothing: Claude Code's Bash sandbox writes it
 *   as a mount point while a Claude agent runs, so it stays.
 * - a new repository: in a folder that had no `.git`, the guest can `git init` with any config.
 *
 * The guard watches every read-write workspace while the sandbox runs: it removes a planted
 * `commondir`, puts a worktree's back, and warns about a new repository and the programs its
 * config names. MultiFox's own git (see hooklessGit) turns those programs off whatever happens.
 */
export class GitGuard {
  private watchers: FSWatcher[] = [];
  private hadGit = new Map<string, boolean>();
  private warned = new Set<string>();
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly dirs: string[],
    private readonly notify: (message: string) => void,
  ) {
    for (const dir of dirs) {
      this.hadGit.set(dir, existsSync(join(dir, ".git")));
    }
  }

  start(): void {
    this.check();

    for (const dir of this.dirs) {
      for (const target of [dir, join(dir, ".git")]) {
        try {
          if (existsSync(target) && statSync(target).isDirectory()) {
            const w = watch(target, () => this.soon());

            w.on("error", () => undefined);
            this.watchers.push(w);
          }
        } catch {
          // no watching here; the checks on poll and stop still run
        }
      }
    }
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;

    for (const w of this.watchers) {
      w.close();
    }

    this.watchers = [];
    this.check();
  }

  private soon(): void {
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.check();
      }, 100);
    }
  }

  /** Look at every workspace now; returns what it found (for tests and the final check). */
  check(): string[] {
    const found: string[] = [];

    for (const dir of this.dirs) {
      try {
        found.push(...this.checkOne(dir));
      } catch {
        // a folder that went away
      }
    }

    for (const message of found) {
      this.notify(message);
    }

    return found;
  }

  private checkOne(dir: string): string[] {
    const git           = join(dir, ".git");
    const out: string[] = [];

    if (!existsSync(git)) {
      return out;
    }

    if (!this.hadGit.get(dir) && !this.warned.has(dir)) {
      this.warned.add(dir);

      const programs = repoProgramKeys(configListing(dir));
      const hooks    = statSync(git).isDirectory() ? activeHooks(join(git, "hooks")) : [];

      out.push(
        `A git repository was created in ${dir} inside the sandbox. git on this computer runs what its config and hooks name` +
          (programs.length || hooks.length
            ? `, and it names some: ${[...programs, ...hooks.map((h) => `hooks/${h}`)].join(", ")}. Check .git/config and .git/hooks before you use git there.`
            : `: check .git/config and .git/hooks before you use git there.`),
      );
    }

    if (!statSync(git).isDirectory()) {
      return out;
    }

    const home      = realpathSync.native(git);
    const commondir = join(git, "commondir");

    if (existsSync(commondir)) {
      const target = readSmall(commondir);

      if (!pointsAt(target, git, home)) {
        rmSync(commondir, { force: true });

        out.push(
          `Removed ${commondir}: git would have read its config and hooks from ${target || "another folder"}. Something in the sandbox wrote it.`,
        );
      }
    }

    const worktrees = join(git, "worktrees");

    if (existsSync(worktrees)) {
      for (const name of readdirSync(worktrees)) {
        const file = join(worktrees, name, "commondir");

        if (!existsSync(file)) {
          continue;
        }

        const value = readSmall(file);

        if (!value || !pointsAt(value, join(worktrees, name), home)) {
          writeFileSync(file, "../..\n");
          out.push(`Put back ${file}: it pointed git at ${value || "nothing"}. Something in the sandbox changed it.`);
        }
      }
    }

    return out;
  }
}

function readSmall(file: string): string {
  try {
    return readFileSync(file, "utf8").slice(0, 500).trim();
  } catch {
    return "";
  }
}

/** Paths compare without case on Windows and macOS here. */
const same = (a: string, b: string) => samePath(a, b, { mac: true });

/** Whether a `commondir` value, read as git reads it (relative to `from`), names the folder `real`. */
function pointsAt(value: string, from: string, real: string): boolean {
  try {
    return same(realpathSync.native(isAbsolute(value) ? value : resolve(from, value)), real);
  } catch {
    return false;
  }
}

/** Hooks git would run: files in the hooks folder without the `.sample` suffix. */
function activeHooks(dir: string): string[] {
  try {
    return readdirSync(dir).filter((f) => !f.endsWith(".sample"));
  } catch {
    return [];
  }
}

/**
 * The folder `core.hooksPath` of the repository in `dir` names, when it lies inside `dir`; git runs
 * the hooks from there, so the sandbox mounts it read-only like `.git/hooks`.
 */
export function hooksPathIn(dir: string): string | undefined {
  const config = join(dir, ".git", "config");

  if (!existsSync(config)) {
    return undefined;
  }

  const res = spawnSync("git", ["config", "--file", config, "--get", "core.hooksPath"], {
    encoding:    "utf8",
    windowsHide: true,
    timeout:     10_000,
  });

  const value = res.status === 0 && typeof res.stdout === "string" ? res.stdout.trim() : "";

  if (!value || value.startsWith("~")) {
    return undefined;
  }

  const abs = resolve(dir, value);
  const rel = abs.slice(resolve(dir).length);

  return abs !== resolve(dir) && same(abs.slice(0, resolve(dir).length), resolve(dir)) && /^[\\/]/.test(rel)
    ? abs
    : undefined;
}
