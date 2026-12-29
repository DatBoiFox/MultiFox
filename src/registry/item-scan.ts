import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { CapabilityEntry, ItemStatus } from "./capabilities";
import {
  dedupe,
  programLabel,
  readFolder,
  scanFile,
  scanFiles,
  scanShellText,
  type CapabilityReason,
} from "./capability-scan";
import { scanItem, type Finding } from "./security-scan";

/**
 * Reading one item of the capability registry (a skill folder, an agent file, a tool, the hooks of
 * a Claude settings file) and checking it. Plain data in, plain data out, and nothing from the
 * registry itself: the scan worker (scan-worker.ts) runs this off the main thread.
 */

export const sha = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 32);

export function readText(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

export function readJsonFile(file: string): unknown {
  const text = readText(file);

  if (text === undefined) {
    return undefined;
  }

  try {
    // Claude and Copilot files may carry comments at the top.
    return JSON.parse(text.replace(/^\s*\/\/.*$/gm, ""));
  } catch {
    return undefined;
  }
}

export function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function listDir(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

/** An item before it is compared with the store. */
export type Found = Omit<CapabilityEntry, "id" | "caps" | "scannedAt" | "status" | "findings"> & {
  status?: ItemStatus;
  findings?: Finding[];
};

/** Local files a script imports (`./x`, `../y`), followed a few levels, inside its own folder. */
function scriptFiles(file: string): Array<{ name: string; text: string; path: string }> {
  const root = dirname(file);
  const out  = new Map<string, string>();
  const todo = [file];

  while (todo.length && out.size < 50) {
    const f    = todo.pop()!;
    const text = readText(f);

    if (text === undefined || out.has(f)) {
      continue;
    }

    out.set(f, text);

    for (const m of text.matchAll(/\b(?:from\s*|import\s*\(?\s*|require\s*\(\s*)(['"])(\.{1,2}\/[^'"]+)\1/g)) {
      const base = resolve(dirname(f), m[2]!);

      for (const cand of [
        base,
        `${base}.ts`,
        `${base}.js`,
        `${base}.mjs`,
        join(base, "index.ts"),
        join(base, "index.js"),
      ]) {
        if (cand.startsWith(root) && existsSync(cand) && !isDir(cand)) {
          todo.push(cand);
          break;
        }
      }
    }
  }

  return [...out].map(([f, text]) => ({
    name: f === file ? basename(f) : f.slice(root.length + 1).replace(/\\/g, "/"),
    text,
    path: f,
  }));
}

/** A MultiFox tool: a shell tool (one YAML file) or a script with the local files it imports. */
function toolItem(t: Extract<ReadTask, { type: "shell-tool" | "script-tool" }>): ReadResult {
  if (t.type === "shell-tool") {
    const text = readText(t.file) ?? "";

    return {
      files: [t.file],
      found: [
        {
          kind:     "tool",
          owner:    "multifox",
          scope:    t.scope,
          name:     t.name,
          source:   t.file,
          reasons:  dedupe([{ cap: "shell", why: "runs a command" }, ...scanShellText(t.command, basename(t.file))]),
          findings: scanItem([{ name: basename(t.file), text }]),
          hash:     sha(text),
          trusted:  t.trusted,
        },
      ],
    };
  }

  const files = scriptFiles(t.file);

  return {
    files: [t.file, ...files.map((f) => f.path)],
    found: [
      {
        kind:     "script",
        owner:    "multifox",
        scope:    t.scope,
        name:     t.name,
        source:   t.file,
        reasons:  scanFiles(files),
        findings: scanItem(files),
        hash:     sha(files.map((f) => `${f.name}\n${f.text}`).join("\n")),
        trusted:  t.trusted,
      },
    ],
  };
}

/** A folder item (a skill, a plugin): every scannable file in it. */
function folderItem(dir: string, base: Pick<Found, "kind" | "owner" | "scope" | "name" | "trusted">): Found {
  const { files, truncated } = readFolder(dir);

  return {
    ...base,
    source:   dir,
    reasons:  scanFiles(files),
    findings: scanItem(files),
    hash:     sha(files.map((f) => `${f.name}\n${f.text}`).join("\n")),
    ...(truncated ? { note: "a large item: only part of it was read" } : {}),
  };
}

function markdownItem(t: Extract<ReadTask, { type: "markdown" }>): Found {
  const e    = basename(t.file);
  const text = readText(t.file) ?? "";

  return {
    ...t.base,
    name:     t.name,
    source:   t.file,
    reasons:  scanFile(e.replace(/\.ya?ml$/i, ".md"), text),
    findings: scanItem([{ name: e, text }]),
    hash:     sha(text),
  };
}

/**
 * `hooks` in a Claude settings file: one item per hook command, with the script it runs if any.
 * `files` are the settings file and every script looked for, found or not.
 */
function readHooks(file: string, base: Pick<Found, "owner" | "scope" | "trusted">): ReadResult {
  const raw            = readJsonFile(file) as { hooks?: Record<string, unknown> } | undefined;
  const out: Found[]   = [];
  const read: string[] = [file];

  if (!raw?.hooks || typeof raw.hooks !== "object") {
    return { found: out, files: read };
  }

  for (const [event, groups] of Object.entries(raw.hooks)) {
    if (!Array.isArray(groups)) {
      continue;
    }

    for (const g of groups as Array<{ matcher?: string; hooks?: Array<{ type?: string; command?: string }> }>) {
      for (const [i, h] of (g?.hooks ?? []).entries()) {
        if (typeof h?.command !== "string") {
          continue;
        }

        const reasons: CapabilityReason[] = [
          { cap: "shell", why: `runs ${programLabel(h.command.trim().split(/\s+/)[0]!.replace(/^"|"$/g, ""))}` },
          ...scanShellText(h.command, basename(file)),
        ];

        let hashText = h.command;
        const files  = [{ name: `${event} hook.sh`, text: h.command }];

        // A hook that runs a script file: what the script does counts too.
        for (const m of h.command.matchAll(/["']?([^\s"']+\.(?:js|mjs|cjs|ts|py|sh|ps1))["']?/g)) {
          const script = isAbsolute(m[1]!) ? m[1]! : resolve(dirname(file), m[1]!);
          const text   = readText(script);

          read.push(script);

          if (text !== undefined) {
            reasons.push(...scanFile(basename(script), text));
            files.push({ name: basename(script), text });
            hashText += `\n${text}`;
          }
        }

        out.push({
          kind: "hook",
          ...base,
          name:     `${event}${g.matcher ? `:${g.matcher}` : ""}#${i + 1}`,
          source:   file,
          reasons:  dedupe(reasons),
          findings: scanItem(files),
          hash:     sha(hashText),
        });
      }
    }
  }

  return { found: out, files: read };
}

/** What one item (or one settings file of hooks) is read from. Plain data: it can go to a worker. */
export type ReadTask =
  | { type: "folder"; dir: string; base: Pick<Found, "kind" | "owner" | "scope" | "name" | "trusted"> }
  | { type: "markdown"; file: string; name: string; base: Pick<Found, "kind" | "owner" | "scope" | "trusted"> }
  | { type: "shell-tool"; file: string; command: string; name: string; scope: "global" | "project"; trusted: boolean }
  | { type: "script-tool"; file: string; name: string; scope: "global" | "project"; trusted: boolean }
  | { type: "hooks"; file: string; base: Pick<Found, "owner" | "scope" | "trusted"> };

/** What reading a task found, and the files read (a folder's are walked again instead). */
export interface ReadResult {
  found: Found[];
  files: string[];
}

/** Read and check what a task names. */
export function readTask(t: ReadTask): ReadResult {
  switch (t.type) {
    case "folder":
      return { found: [folderItem(t.dir, t.base)], files: [] };
    case "markdown":
      return { found: [markdownItem(t)], files: [t.file] };
    case "hooks":
      return readHooks(t.file, t.base);
    default:
      return toolItem(t);
  }
}
