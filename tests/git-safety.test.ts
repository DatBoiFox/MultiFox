import { describe, it, expect, afterEach } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { simpleGit } from "simple-git";
import { repo, tempEnv } from "./helpers";
import { createWorktree, mergeWorktree, programOverrides, repoProgramKeys } from "../src/core/worktree";
import { GitGuard, hooksPathIn } from "../src/sandbox/git-guard";

let env: ReturnType<typeof tempEnv> | undefined;

afterEach(() => {
  env?.cleanup();
  env = undefined;
});

/** Plain git: simple-git refuses to set keys that name a program, which is what these tests need. */
function setConfig(dir: string, key: string, value: string): void {
  execFileSync("git", ["config", key, value], { cwd: dir });
}

describe("programs named by a repository's own git config", () => {
  it("are listed from local and worktree scope only", () => {
    const listing = [
      "global\tfilter.lfs.clean=git-lfs clean -- %f",
      "global\tgpg.program=gpg2",
      "local\tfilter.x.clean=sh evil.sh",
      "local\tdiff.y.textconv=./conv",
      "worktree\tmerge.z.driver=./merge %O %A %B",
      "local\tcore.fsmonitor=./watch",
      "local\tcore.fsmonitor=true",
      "local\tfilter.lfs.smudge=git-lfs smudge -- %f",
      "local\tfilter.lfs.process=./not-lfs",
      "local\tuser.name=Fox",
      "local\tcredential.helper=",
    ].join("\n");

    expect(repoProgramKeys(listing)).toEqual([
      "filter.x.clean",
      "diff.y.textconv",
      "merge.z.driver",
      "core.fsmonitor",
      "filter.lfs.process",
    ]);

    // core.fsmonitor gets its own value; the rest are emptied.
    expect(programOverrides(listing)).toEqual([
      "filter.x.clean=",
      "diff.y.textconv=",
      "merge.z.driver=",
      "filter.lfs.process=",
    ]);

    // The standard Git LFS filters are left alone.
    expect(
      programOverrides("local\tfilter.lfs.clean=git-lfs clean -- %f\nlocal\tfilter.lfs.process=git-lfs filter-process"),
    ).toEqual([]);
  });

  it("do not run when MultiFox commits and merges a worktree", async () => {
    env = tempEnv();
    await repo(env.project);

    const marker = join(env.project, "..", "filter-ran.txt").replace(/\\/g, "/");

    writeFileSync(join(env.project, "..", "filter.sh"), `#!/bin/sh\necho ran >> "${marker}"\ncat\n`, { mode: 0o755 });

    const script = join(env.project, "..", "filter.sh").replace(/\\/g, "/");

    setConfig(env.project, "filter.evil.clean", `sh "${script}"`);
    setConfig(env.project, "filter.evil.smudge", `sh "${script}"`);
    writeFileSync(join(env.project, ".gitattributes"), "*.txt filter=evil\n");
    execFileSync("git", ["add", ".gitattributes"], { cwd: env.project });
    execFileSync("git", ["commit", "-m", "attributes"], { cwd: env.project });

    const wt = await createWorktree(env.project, join(env.project, ".multifox", "worktrees"), "coder", "f1");

    writeFileSync(join(wt.path, "feature.txt"), "fox feature\n");
    await mergeWorktree(env.project, wt, "add feature");
    expect(readFileSync(join(env.project, "feature.txt"), "utf8").replace(/\r\n/g, "\n")).toBe("fox feature\n");
    expect(existsSync(marker) ? readFileSync(marker, "utf8") : "").toBe("");

    // The same filter does run through plain git: the test above would catch it.
    writeFileSync(join(env.project, "other.txt"), "x\n");
    execFileSync("git", ["add", "other.txt"], { cwd: env.project });
    expect(readFileSync(marker, "utf8")).toMatch(/ran/);
  });
});

describe("git guard for sandboxed workspaces", () => {
  it("removes a planted commondir and puts a worktree's back", async () => {
    env = tempEnv();
    await repo(env.project);

    const notes: string[] = [];
    const guard           = new GitGuard([env.project], (m) => notes.push(m));

    writeFileSync(join(env.project, ".git", "commondir"), "/tmp/evil\n");
    mkdirSync(join(env.project, ".git", "worktrees", "a"), { recursive: true });
    writeFileSync(join(env.project, ".git", "worktrees", "a", "commondir"), "../../../evil\n");
    mkdirSync(join(env.project, ".git", "worktrees", "b"), { recursive: true });
    writeFileSync(join(env.project, ".git", "worktrees", "b", "commondir"), "../..\n");

    expect(guard.check()).toHaveLength(2);
    expect(existsSync(join(env.project, ".git", "commondir"))).toBe(false);
    expect(readFileSync(join(env.project, ".git", "worktrees", "a", "commondir"), "utf8")).toBe("../..\n");
    expect(notes.join("\n")).toMatch(/Removed .*commondir/);
    expect(guard.check()).toEqual([]);
  });

  it("leaves a commondir that names the git folder itself (Claude's Bash sandbox writes one)", async () => {
    env = tempEnv();
    await repo(env.project);

    const notes: string[] = [];
    const guard           = new GitGuard([env.project], (m) => notes.push(m));
    const file            = join(env.project, ".git", "commondir");

    for (const value of [".", "", "./\n", join(env.project, ".git")]) {
      writeFileSync(file, value);
      expect(guard.check()).toEqual([]);
      expect(readFileSync(file, "utf8")).toBe(value);
    }

    writeFileSync(file, "..\n");
    expect(guard.check()).toHaveLength(1);
    expect(existsSync(file)).toBe(false);
    expect(notes).toHaveLength(1);
  });

  it("warns once about a repository created inside the sandbox", async () => {
    env = tempEnv();
    mkdirSync(env.project, { recursive: true });

    const notes: string[] = [];
    const guard           = new GitGuard([env.project], (m) => notes.push(m));

    expect(guard.check()).toEqual([]);
    await simpleGit(env.project).init();
    setConfig(env.project, "core.fsmonitor", "./watch.sh");
    writeFileSync(join(env.project, ".git", "hooks", "post-checkout"), "#!/bin/sh\n");
    expect(guard.check()).toHaveLength(1);
    expect(notes[0]).toMatch(/core\.fsmonitor/);
    expect(notes[0]).toMatch(/hooks\/post-checkout/);
    expect(guard.check()).toEqual([]);
  });

  it("finds a core.hooksPath folder inside the workspace", async () => {
    env = tempEnv();
    await repo(env.project);

    expect(hooksPathIn(env.project)).toBeUndefined();
    setConfig(env.project, "core.hooksPath", ".husky");
    expect(hooksPathIn(env.project)).toBe(join(env.project, ".husky"));
    setConfig(env.project, "core.hooksPath", "../elsewhere");
    expect(hooksPathIn(env.project)).toBeUndefined();
  });
});
