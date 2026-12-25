import { lstat, readdir, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { MultiFoxPaths } from "../config/paths";

const DAY_MS = 24 * 60 * 60_000;

/** A real folder: `.multifox/` can come with a cloned repository, and a link in it could lead anywhere. */
async function isRealDir(dir: string): Promise<boolean> {
  return lstat(dir).then(
    (s) => s.isDirectory() && !s.isSymbolicLink(),
    () => false,
  );
}

/** The plain files of a folder with their age; links and folders are left out. */
async function filesIn(dir: string): Promise<Array<{ name: string; path: string; mtime: number }>> {
  const out = [];

  for (const name of await readdir(dir).catch(() => [])) {
    const path = join(dir, name);
    const s    = await lstat(path).catch(() => undefined);

    if (s?.isFile()) {
      out.push({ name, path, mtime: s.mtimeMs });
    }
  }

  return out;
}

async function removeFiles(files: Array<{ path: string }>): Promise<number> {
  let n = 0;

  for (const f of files) {
    await unlink(f.path).then(
      () => n++,
      () => undefined, // in use or read-only: next time
    );
  }

  return n;
}

/**
 * Delete saved extras nothing touched for `keepDays` days (0 = keep all): tool output cleared from
 * an agent's context (`context/c<N>.json` of a session, for `recall`) and long helper answers
 * (`state/results/*.md`). Transcripts and everything else stay. Resolves to the number of files
 * deleted, and never fails.
 */
export async function cleanupSaved(paths: MultiFoxPaths, keepDays: number, now = Date.now()): Promise<number> {
  const { root, state, sessions } = paths.project;

  if (!(keepDays > 0) || !(await isRealDir(root)) || !(await isRealDir(state))) {
    return 0;
  }

  const cutoff = now - keepDays * DAY_MS;
  let removed  = 0;

  if (await isRealDir(sessions)) {
    for (const name of await readdir(sessions).catch(() => [])) {
      const session = join(sessions, name);
      const context = join(session, "context");

      if (!(await isRealDir(session)) || !(await isRealDir(context))) {
        continue;
      }

      const saved = await filesIn(context);
      const used  = [...(await filesIn(session)), ...saved].some((f) => f.mtime >= cutoff);

      if (used) {
        continue;
      }

      removed += await removeFiles(saved.filter((f) => /^c\d+\.json$/.test(f.name)));

      await rmdir(context).catch(() => undefined); // only when empty
    }
  }

  const results = join(state, "results");

  if (await isRealDir(results)) {
    removed += await removeFiles((await filesIn(results)).filter((f) => f.name.endsWith(".md") && f.mtime < cutoff));
  }

  return removed;
}
