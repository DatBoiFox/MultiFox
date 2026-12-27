import { isAbsolute, relative, resolve } from "node:path";
import type { ToolHost } from "../sandbox/tool-host";
import type { DeleteCall } from "./delete-check";
import { isUncOrDevicePath, toolPath } from "./path-guard";
import { cleanLabel } from "./sanitize";
import { SAFE_DEVICES } from "./workspace";

/** What a delete would remove, as the approval box and the transcript show it. */
export interface DeleteList {
  /** Files and folders (absolute; folders end with the path separator), at most `cap` of them. */
  files: string[];

  /** How many there are in all (files, plus folders removed as a whole). */
  total: number;

  /** The count stopped early (too many, or listing took too long): "at least `total`". */
  atLeast: boolean;

  /** Bytes in the files counted. */
  bytes: number;

  /** Targets that do not exist. */
  missing: string[];

  /** Deletes whose files could not be listed, and why. */
  unknown: string[];

  /** Things to know about the list (`git clean` only removes untracked files). */
  notes: string[];
}

export interface ListOptions {
  /** Paths kept for display. */
  cap?: number;

  /** Files counted before the count stops. */
  countLimit?: number;

  /** Time the whole listing may take. */
  timeMs?: number;
}

/** A finished list with nothing in it. */
function emptyList(): DeleteList {
  return { files: [], total: 0, atLeast: false, bytes: 0, missing: [], unknown: [], notes: [] };
}

/** Wait for `p` at most `ms`; undefined when the time ran out. */
async function within<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;

  const timeout = new Promise<undefined>((res) => {
    timer = setTimeout(() => res(undefined), Math.max(0, ms));
  });

  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;

  return code === "ENOENT" || code === "ENOTDIR" || /no such file|not found|ENOENT/i.test(String(err));
}

/**
 * The files the deletes would remove, found through the agent's tool host (so a sandboxed agent's
 * view is listed, not the host's). Globs are expanded and folders walked when the delete is
 * recursive. Never throws: what cannot be listed goes to `unknown`.
 */
export async function listAffected(
  calls: DeleteCall[],
  cwd: string,
  host: Pick<ToolHost, "stat" | "walk" | "glob">,
  opts: ListOptions = {},
): Promise<DeleteList> {
  const cap        = opts.cap ?? 200;
  const countLimit = opts.countLimit ?? 5000;
  const deadline   = Date.now() + (opts.timeMs ?? 2000);
  const out        = emptyList();
  const seen       = new Set<string>();

  const add = (path: string, bytes = 0): void => {
    if (seen.has(path)) {
      return;
    }

    seen.add(path);
    out.total++;
    out.bytes += bytes;

    if (out.files.length < cap) {
      out.files.push(path);
    }
  };

  const late = (): boolean => {
    if (Date.now() > deadline || out.total >= countLimit) {
      out.atLeast = true;

      return true;
    }

    return false;
  };

  for (const call of calls) {
    if (call.opaque) {
      out.unknown.push(`${call.verb}: ${call.opaque}`);

      continue;
    }

    if (call.verb === "git clean" && !out.notes.includes(GIT_CLEAN_NOTE)) {
      out.notes.push(GIT_CLEAN_NOTE);
    }

    const base = call.cwd === undefined ? cwd : resolve(cwd, toolPath(call.cwd) ?? call.cwd);

    for (const target of call.targets) {
      if (late()) {
        break;
      }

      if (SAFE_DEVICES.has(target.toLowerCase())) {
        continue;
      }

      const expanded = toolPath(target);

      if (expanded === undefined || isUncOrDevicePath(expanded)) {
        out.unknown.push(`${call.verb}: ${target} cannot be listed`);

        continue;
      }

      const abs = resolve(base, expanded);
      let paths = [abs];

      if (/[*?[{]/.test(target)) {
        const pattern = (isAbsolute(expanded) ? abs : relative(base, abs) || ".").replace(/\\/g, "/");

        try {
          const found = await within(
            host.glob(pattern, base, { ignore: [], limit: countLimit }),
            deadline - Date.now(),
          );

          if (found === undefined) {
            out.atLeast = true;
            break;
          }

          paths = found.map((f) => resolve(base, f));
        } catch (err) {
          out.unknown.push(`${call.verb}: ${target} cannot be listed (${(err as Error).message})`);

          continue;
        }

        if (!paths.length) {
          out.missing.push(abs);

          continue;
        }
      }

      for (const p of paths) {
        if (late()) {
          break;
        }

        await addPath(p, call, host, out, add, deadline, countLimit);
      }
    }
  }

  return out;
}

const GIT_CLEAN_NOTE = "git clean removes only the untracked files among these";

async function addPath(
  p: string,
  call: DeleteCall,
  host: Pick<ToolHost, "stat" | "walk">,
  out: DeleteList,
  add: (path: string, bytes?: number) => void,
  deadline: number,
  countLimit: number,
): Promise<void> {
  let info: Awaited<ReturnType<ToolHost["stat"]>>;

  try {
    info = await host.stat(p);
  } catch (err) {
    if (isMissing(err)) {
      out.missing.push(p);
    } else {
      out.unknown.push(`${call.verb}: ${p} cannot be read (${(err as Error).message})`);
    }

    return;
  }

  if (!info.dir) {
    add(p, info.size);

    return;
  }

  const folder = p.endsWith("/") || p.endsWith("\\") ? p : `${p}${p.includes("\\") ? "\\" : "/"}`;

  add(folder);

  if (!call.recursive) {
    return;
  }

  try {
    const files = await within(host.walk(p, { ignore: [], limit: countLimit }), deadline - Date.now());

    if (files === undefined) {
      out.atLeast = true;

      return;
    }

    for (const f of files) {
      add(f.path, f.size);
    }

    if (files.length >= countLimit) {
      out.atLeast = true;
    }
  } catch (err) {
    out.unknown.push(`${call.verb}: ${p} cannot be listed (${(err as Error).message})`);
  }
}

/** `1.2 MB` */
export function formatBytes(n: number): string {
  if (n < 1024) {
    return `${n} B`;
  }

  const units = ["KB", "MB", "GB", "TB"];
  let v       = n / 1024;
  let i       = 0;

  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }

  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

/** "3 files and folders (1.2 MB)", "at least 5000 files and folders". */
export function deleteSummary(list: DeleteList): string {
  const count = `${list.atLeast ? "at least " : ""}${list.total} ${list.total === 1 ? "file or folder" : "files and folders"}`;

  return list.bytes ? `${count} (${formatBytes(list.bytes)})` : count;
}

/** A path as the list shows it: relative to the agent's folder when inside it, else absolute. */
export function displayPath(p: string, cwd: string): string {
  const rel = relative(cwd, p);

  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel + (/[\\/]$/.test(p) ? p.slice(-1) : "") : p;
}

/** The whole list as transcript text. */
export function deleteReport(toolName: string, list: DeleteList, cwd: string): string {
  const lines = [`${toolName} would delete ${deleteSummary(list)}:`];

  for (const f of list.files) {
    lines.push(`  ${cleanLabel(displayPath(f, cwd))}`);
  }

  if (list.total > list.files.length) {
    lines.push(`  … and ${list.atLeast ? "at least " : ""}${list.total - list.files.length} more`);
  }

  for (const m of list.missing) {
    lines.push(`  ${cleanLabel(displayPath(m, cwd))} (does not exist)`);
  }

  for (const u of list.unknown) {
    lines.push(`  could not list the files: ${cleanLabel(u)}`);
  }

  for (const n of list.notes) {
    lines.push(`  note: ${n}`);
  }

  return lines.join("\n");
}
