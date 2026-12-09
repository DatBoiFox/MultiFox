import { join } from "node:path";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { simpleGit, type SimpleGit } from "simple-git";

let noHooksDir: string | undefined;

/**
 * git with hooks turned off (core.hooksPath points at an empty folder). Agents work inside the
 * repository and could plant a hook; MultiFox's own commits, merges and checkouts must never run it.
 */
export function hooklessGit(dir: string): SimpleGit {
  noHooksDir ??= mkdtempSync(join(tmpdir(), "multifox-nohooks-"));

  // Config an agent could plant in a worktree's git dir that runs a program: fsmonitor, external
  // diff tools and the pager. Overridden on the command line, which wins over any config file.
  return simpleGit(dir, {
    config: [`core.hooksPath=${noHooksDir}`, "core.fsmonitor=false", "diff.external=", "core.pager=cat"],

    // simple-git refuses these keys by default because they can name a program; here they turn one off.
    unsafe: {
      allowUnsafeHooksPath:    true,
      allowUnsafeFsMonitor:    true,
      allowUnsafeDiffExternal: true,
      allowUnsafePager:        true,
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

export async function removeWorktree(repoRoot: string, wt: Worktree, deleteBranch = false): Promise<void> {
  const git = hooklessGit(repoRoot);

  await git.raw(["worktree", "remove", "--force", wt.path]).catch(() => undefined);

  if (deleteBranch) {
    await git.raw(["branch", "-D", wt.branch]).catch(() => undefined);
  }
}
