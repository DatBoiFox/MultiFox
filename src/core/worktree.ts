import { join } from "node:path";
import { existsSync, mkdtempSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { simpleGit, type SimpleGit } from "simple-git";

let noHooksDir: string | undefined;

/**
 * Config keys whose value is a program git runs (or a list of them). A repository's own config, or
 * a file it includes, may have been written by an agent; the user's global and system config are
 * the user's own and stay in effect (Git LFS filters, a signing program, a credential helper).
 */
const PROGRAM_KEY =
  /^(core\.(fsmonitor|hookspath|sshcommand|editor|askpass|pager|gitproxy)|sequence\.editor|gpg\.(program|[^.]+\.program)|credential\.(.+\.)?helper|filter\..+\.(clean|smudge|process)|diff\..+\.(textconv|command)|merge\..+\.driver|pager\..+|interactive\.difffilter|alias\..+)$/i;

/** The commands `git lfs install` writes, found on PATH (never in the repository). */
const LFS_COMMAND = /^git-lfs (clean|smudge|filter-process)( -- %f)?$/;

/** Scopes whose config an agent could have written: the repository's own config and the worktree's. */
const REPO_SCOPES = new Set(["local", "worktree"]);

/**
 * The `key=` overrides that turn off every program the repository's own config names. Read with
 * `git config --show-scope --list`, which reads files and runs nothing; a file the repository
 * includes is reported with the including scope, and a `commondir` redirect shows up as `local`.
 */
export function repoProgramOverrides(dir: string): string[] {
  return programOverrides(configListing(dir));
}

/** `git config --show-scope --list` in `dir`; empty when it is no repository or git is missing. */
export function configListing(dir: string): string {
  const res = spawnSync("git", ["config", "--show-scope", "--list"], {
    cwd:         dir,
    encoding:    "utf8",
    windowsHide: true,
    timeout:     10_000,
  });

  return res.status === 0 && typeof res.stdout === "string" ? res.stdout : "";
}

/** The overrides for the output of `git config --show-scope --list` (see repoProgramOverrides). */
export function programOverrides(listing: string): string[] {
  const keys = repoProgramKeys(listing).filter((k) => !/^core\.(hookspath|fsmonitor)$/i.test(k));

  return keys.map((k) => `${k}=`);
}

/**
 * The keys in the repository's own config (from `git config --show-scope --list`) that name a
 * program, without the standard Git LFS filter commands.
 */
export function repoProgramKeys(listing: string): string[] {
  const out = new Set<string>();

  for (const line of listing.split(/\r?\n/)) {
    const tab = line.indexOf("\t");

    if (tab < 0) {
      continue;
    }

    const scope = line.slice(0, tab);
    const entry = line.slice(tab + 1);
    const eq    = entry.indexOf("=");
    const key   = eq < 0 ? entry : entry.slice(0, eq);
    const value = eq < 0 ? "" : entry.slice(eq + 1);

    if (!REPO_SCOPES.has(scope) || !PROGRAM_KEY.test(key) || !value.trim()) {
      continue;
    }

    // `core.fsmonitor=true` is git's built-in daemon, not a program from the repository.
    if (/^core\.fsmonitor$/i.test(key) && /^(true|false|yes|no|on|off|1|0)$/i.test(value.trim())) {
      continue;
    }

    // `git lfs install --local` writes these; turning them off would store whole files in LFS repos.
    if (/^filter\.lfs\.(clean|smudge|process)$/i.test(key) && LFS_COMMAND.test(value.trim())) {
      continue;
    }

    out.add(key);
  }

  return [...out];
}

/**
 * git with hooks turned off (core.hooksPath points at an empty folder) and every program the
 * repository's own config names turned off too. Agents work inside the repository and could plant
 * a hook or a filter / diff / merge driver (also through a worktree's git folder or a `commondir`
 * redirect) for MultiFox's own commits, merges and checkouts to run. Command-line config
 * wins over every config file.
 */
export function hooklessGit(dir: string): SimpleGit {
  noHooksDir ??= mkdtempSync(join(tmpdir(), "multifox-nohooks-"));

  return simpleGit(dir, {
    config: [
      `core.hooksPath=${noHooksDir}`,
      "core.fsmonitor=false",
      "diff.external=",
      "core.pager=cat",
      ...repoProgramOverrides(dir),
    ],

    // simple-git refuses these keys by default because they can name a program; here they turn one off.
    unsafe: {
      allowUnsafeHooksPath:        true,
      allowUnsafeFsMonitor:        true,
      allowUnsafeDiffExternal:     true,
      allowUnsafePager:            true,
      allowUnsafeFilter:           true,
      allowUnsafeDiffTextConv:     true,
      allowUnsafeMergeDriver:      true,
      allowUnsafeGpgProgram:       true,
      allowUnsafeCredentialHelper: true,
      allowUnsafeSshCommand:       true,
      allowUnsafeEditor:           true,
      allowUnsafeAskPass:          true,
      allowUnsafeGitProxy:         true,
      allowUnsafeAlias:            true,
    },
  });
}

export interface Worktree {
  path: string;
  branch: string;
  base: string;
}

export async function isGitRepo(dir: string): Promise<boolean> {
  try {
    return await simpleGit(dir).checkIsRepo();
  } catch {
    return false;
  }
}

/**
 * Give an agent its own git worktree on branch mfox/<name>-<id>, so agents editing
 * the same repository never clobber each other. Merge back with mergeWorktree().
 */
export async function createWorktree(
  repoRoot: string,
  worktreesDir: string,
  agentName: string,
  id: string,
): Promise<Worktree> {
  const git  = hooklessGit(repoRoot);
  const base = (await git.revparse(["--abbrev-ref", "HEAD"])).trim();
  const head = await git.raw(["rev-parse", "--verify", "-q", "HEAD"]).catch(() => "");

  if (!head.trim()) {
    throw new Error("Repository has no commits yet; make an initial commit before using worktree mode");
  }

  const branch = `mfox/${agentName}-${id}`;
  const path   = join(worktreesDir, `${agentName}-${id}`);

  if (!existsSync(path)) {
    await git.raw(["worktree", "add", "-b", branch, path, "HEAD"]);
  }

  return { path, branch, base };
}

export async function worktreeDiff(wt: Worktree): Promise<string> {
  const git         = hooklessGit(wt.path);
  const uncommitted = await git.diff();
  const committed   = await git.diff([`${wt.base}...HEAD`]).catch(() => "");
  const untracked   = (await git.status()).not_added;

  return [
    committed,
    uncommitted,
    untracked.length ? `Untracked files:\n${untracked.map((f) => `  ${f}`).join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** Commit everything in the worktree and merge its branch into the base branch of the main repo. */
export async function mergeWorktree(repoRoot: string, wt: Worktree, message: string): Promise<string> {
  const wgit = hooklessGit(wt.path);

  await wgit.add(["-A"]);

  const status = await wgit.status();

  if (status.staged.length || status.created.length || status.modified.length || status.deleted.length) {
    await wgit.commit(message);
  }

  const git     = hooklessGit(repoRoot);
  const current = (await git.revparse(["--abbrev-ref", "HEAD"])).trim();

  if (current !== wt.base) {
    throw new Error(`Main repo is on '${current}', expected '${wt.base}'. Check out ${wt.base} first.`);
  }

  const res = await git.merge([wt.branch, "--no-ff", "-m", `MultiFox: merge ${wt.branch}`]);

  return res.result ?? "merged";
}

/** Remove the worktree folder and delete its branch. */
export async function removeWorktree(repoRoot: string, wt: Worktree): Promise<void> {
  const git = hooklessGit(repoRoot);

  await git.raw(["worktree", "remove", "--force", wt.path]).catch(() => undefined);
  await git.raw(["branch", "-D", wt.branch]).catch(() => undefined);
}
