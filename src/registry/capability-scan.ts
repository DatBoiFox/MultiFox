import { readdirSync, readFileSync, statSync, type Stats } from "node:fs";
import { extname, join, relative } from "node:path";
import { findDeletes } from "../core/delete-check";

/**
 * What a tool, MCP tool, skill, script or plugin can do, read from its text: the files it ships,
 * the command it runs, or what an MCP server says about its tools. Best effort and never run:
 * the tags are for the user to see (/capabilities, the approval box), not a sandbox.
 */
export type Capability = "read" | "write" | "delete" | "shell" | "network";

export const CAPABILITIES: Capability[] = ["read", "write", "delete", "shell", "network"];

export interface CapabilityReason {
  cap: Capability;

  /** Why, in a few words: "runs rm", "calls fs.rmSync", "server marks it destructive". */
  why: string;

  /** Where it was found: `file:line`, relative to the item's folder when it has one. */
  where?: string;
}

/** The capabilities `reasons` name, in a fixed order. */
export function capsOf(reasons: CapabilityReason[]): Capability[] {
  return CAPABILITIES.filter((c) => reasons.some((r) => r.cap === c));
}

/** One reason per capability and wording (the first place it was found). */
export function dedupe(reasons: CapabilityReason[]): CapabilityReason[] {
  const seen = new Set<string>();

  return reasons.filter((r) => {
    const key = `${r.cap}|${r.why}`;

    if (seen.has(key)) {
      return false;
    }

    seen.add(key);

    return true;
  });
}

interface Pattern {
  cap: Capability;
  re: RegExp;
  why: string;
}

/** What a shell command line does, besides deleting (findDeletes covers that). */
const SHELL_PATTERNS: Pattern[] = [
  { cap: "write", re: /(^|[^<>&\d-])>{1,2}\s*(?!&|\/dev\/null|\$null|nul\b)[^\s|&;>]/i, why: "writes a file (>)" },
  { cap: "write", re: /\b(tee|touch|mkdir|cp|mv|install|ln)\s/, why: "writes files" },
  { cap: "write", re: /\bsed\s+(-[a-z]*i|--in-place)/, why: "edits files in place (sed -i)" },
  {
    cap: "write",
    re:  /\s-OutFile\b|\s--output\b|\bcurl\b[^|;&\n]*\s-o\s|\bwget\b[^|;&\n]*\s-O\s/i,
    why: "saves a download to a file",
  },
  {
    cap: "write",
    re:  /\b(out-file|set-content|add-content|new-item|copy-item|move-item|rename-item)\b/i,
    why: "writes files",
  },
  {
    cap: "network",
    re:  /\b(curl|wget|invoke-webrequest|invoke-restmethod|iwr|irm|ssh|scp|rsync|ftp|nc|ncat|telnet)\b/i,
    why: "uses the network",
  },
  { cap: "network", re: /\bgit\s+(clone|pull|push|fetch)\b/, why: "uses the network (git)" },
  {
    cap: "network",
    re:  /\b(npx|bunx|uvx|pipx|(npm|pnpm|yarn|bun)\s+(i|install|add)|pip3?\s+install|uv\s+(add|pip)|go\s+install|cargo\s+install)\b/,
    why: "downloads packages",
  },
  { cap: "network", re: /\b(https?|ftp|wss?):\/\//i, why: "names a web address" },
  { cap: "read", re: /\b(cat|type|get-content|gc|less|head|tail|grep|rg|find|ls|dir)\b/i, why: "reads files" },
];

/** What a shell command line can do. `shell` itself is the caller's to add (a hook or tool runs one). */
export function scanShellText(text: string, where?: string): CapabilityReason[] {
  const out: CapabilityReason[] = [];

  for (const d of findDeletes(text)) {
    out.push({ cap: "delete", why: `runs ${d.verb}`, ...(where ? { where } : {}) });
  }

  for (const p of SHELL_PATTERNS) {
    if (p.re.test(text)) {
      out.push({ cap: p.cap, why: p.why, ...(where ? { where } : {}) });
    }
  }

  return dedupe(out);
}

/** Calls in JavaScript / TypeScript code. */
const JS_PATTERNS: Pattern[] = [
  {
    cap: "delete",
    re:  /\b(rmSync|rmdirSync|unlinkSync|rimraf|del\.sync|deleteSync)\b|\b(fs|fsp|promises)\.(rm|rmdir|unlink)\b|\.(rm|rmdir|unlink)\s*\(/,
    why: "removes files",
  },
  {
    cap: "write",
    re:  /\b(writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|copyFile|copyFileSync|cpSync|renameSync|mkdirSync|symlinkSync)\b|\b(fs|fsp|promises)\.(writeFile|appendFile|rename|mkdir|cp)\b/,
    why: "writes files",
  },
  {
    cap: "read",
    re:  /\b(readFile|readFileSync|createReadStream|readdir|readdirSync)\b/,
    why: "reads files",
  },
  {
    cap: "shell",
    re:  /\bchild_process\b|\b(execSync|execFileSync|spawnSync|execa)\b|\b(exec|execFile|spawn|fork)\s*\(|\bBun\.spawn\b|\bDeno\.(Command|run)\b/,
    why: "runs programs",
  },
  {
    cap: "network",
    re:  /\bfetch\s*\(|\b(https?|http2|net|tls|dgram)\.(request|get|connect|createConnection)\b|\b(axios|undici|got|node-fetch|WebSocket|XMLHttpRequest)\b/,
    why: "uses the network",
  },
];

/** Calls in Python code. */
const PY_PATTERNS: Pattern[] = [
  {
    cap: "delete",
    re:  /\b(os\.(remove|unlink|rmdir|removedirs)|shutil\.rmtree|send2trash)\b|\.unlink\s*\(|\.rmdir\s*\(/,
    why: "removes files",
  },
  {
    cap: "write",
    re:  /\bopen\s*\([^)]*['"](w|a|x|wb|ab|xb|w\+|a\+)['"]|\.(write_text|write_bytes|mkdir|touch|rename|replace)\s*\(|\bshutil\.(copy\w*|move)\b|\bos\.(rename|makedirs|mkdir)\b/,
    why: "writes files",
  },
  { cap: "read", re: /\bopen\s*\(|\.(read_text|read_bytes)\s*\(|\bos\.(listdir|walk|scandir)\b/, why: "reads files" },
  { cap: "shell", re: /\b(subprocess|os\.system|os\.popen|os\.exec\w*|pty\.spawn)\b/, why: "runs programs" },
  {
    cap: "network",
    re:  /\b(requests|urllib|httpx|aiohttp|socket|http\.client|ftplib|paramiko)\b/,
    why: "uses the network",
  },
];

const SCRIPT_EXT = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".jsx", ".tsx"]);
const PY_EXT     = new Set([".py"]);
const SHELL_EXT  = new Set([".sh", ".bash", ".zsh", ".ps1", ".psm1", ".bat", ".cmd"]);
const MD_EXT     = new Set([".md", ".markdown", ".mdx"]);

/** Files a scan reads (scripts, shell scripts, markdown and the JSON/YAML that may hold commands). */
export function isScannable(file: string): boolean {
  const ext = extname(file).toLowerCase();

  return (
    SCRIPT_EXT.has(ext) ||
    PY_EXT.has(ext) ||
    SHELL_EXT.has(ext) ||
    MD_EXT.has(ext) ||
    ext === ".json" ||
    ext === ".yaml" ||
    ext === ".yml" ||
    ext === ""
  );
}

/** The first line `re` matches in `text` (1-based), for `file:line`. */
function lineOf(text: string, re: RegExp): number {
  const m = re.exec(text);

  return m ? text.slice(0, m.index).split("\n").length : 0;
}

function scanWith(patterns: Pattern[], text: string, file: string): CapabilityReason[] {
  return patterns
    .filter((p) => p.re.test(text))
    .map((p) => ({ cap: p.cap, why: p.why, where: `${file}:${lineOf(text, p.re)}` }));
}

/** Shell code in markdown: fenced blocks (```bash, ```powershell, untagged) and `!command` lines. */
export function shellBlocks(markdown: string): Array<{ text: string; line: number }> {
  const out: Array<{ text: string; line: number }> = [];
  const re = /^```[ \t]*(sh|bash|shell|zsh|console|powershell|pwsh|ps1|ps|cmd|bat)?[ \t]*\r?\n([\s\S]*?)^```/gim;

  for (const m of markdown.matchAll(re)) {
    // An untagged block is read as commands too; a block in another language is not.
    out.push({ text: m[2]!, line: markdown.slice(0, m.index).split("\n").length + 1 });
  }

  for (const m of markdown.matchAll(/^[ \t]*!`?([^`\r\n]+)`?\s*$/gm)) {
    out.push({ text: m[1]!, line: markdown.slice(0, m.index).split("\n").length });
  }

  return out;
}

/** What one file of an item can do, by its kind. `name` is how it is shown (relative path). */
export function scanFile(name: string, text: string): CapabilityReason[] {
  const ext = extname(name).toLowerCase();

  if (SCRIPT_EXT.has(ext)) {
    return scanWith(JS_PATTERNS, text, name);
  }

  if (PY_EXT.has(ext)) {
    return scanWith(PY_PATTERNS, text, name);
  }

  if (SHELL_EXT.has(ext)) {
    return [{ cap: "shell", why: "is a shell script", where: name }, ...scanShellText(text, name)];
  }

  if (MD_EXT.has(ext) || ext === "") {
    return shellBlocks(text).flatMap((b) => scanShellText(b.text, `${name}:${b.line}`));
  }

  return [];
}

/** Folders a scan never enters. */
const SKIP_DIRS = new Set([".git", "node_modules", "__pycache__", ".venv", "venv", "dist-cache"]);

/** At most this many files of one item, and this many bytes of each, are read. */
const MAX_FILES = 400;
const MAX_BYTES = 512 * 1024;

export interface FolderFile {
  /** Relative to the folder, with `/`. */
  name: string;
  text: string;
}

/**
 * Walk the scannable files of a folder the way readFolder reads them: SKIP_DIRS left out, in name
 * order. `full()` stops the walk (returns true: some were left out).
 */
function walkFolder(dir: string, full: () => boolean, onFile: (path: string, st: Stats) => void): boolean {
  let truncated = false;

  const visit = (d: string): void => {
    let entries: string[];

    try {
      entries = readdirSync(d).sort();
    } catch {
      return;
    }

    for (const e of entries) {
      if (full()) {
        truncated = true;

        return;
      }

      const path = join(d, e);
      let st: Stats | undefined;

      try {
        st = statSync(path, { throwIfNoEntry: false });
      } catch {
        continue;
      }

      if (!st) {
        continue;
      }

      if (st.isDirectory()) {
        if (!SKIP_DIRS.has(e)) {
          visit(path);
        }

        continue;
      }

      if (st.isFile() && isScannable(e)) {
        onFile(path, st);
      }
    }
  };

  visit(dir);

  return truncated;
}

/**
 * The scannable files of a folder (a skill, a plugin), without following links: at most MAX_FILES,
 * each cut at MAX_BYTES. `truncated` says some were left out.
 */
export function readFolder(dir: string): { files: FolderFile[]; truncated: boolean } {
  const files: FolderFile[] = [];
  let cut                   = false;

  const truncated = walkFolder(
    dir,
    () => files.length >= MAX_FILES,
    (path) => {
      try {
        const buf = readFileSync(path);

        if (buf.length > MAX_BYTES) {
          cut = true;
        }

        files.push({
          name: relative(dir, path).replace(/\\/g, "/"),
          text: buf.subarray(0, MAX_BYTES).toString("utf8"),
        });
      } catch {
        // unreadable: skipped
      }
    },
  );

  return { files, truncated: truncated || cut };
}

/** How a file looks on disk without reading it: a change in content changes it (ctime can't be set back). */
export function fileStamp(path: string, st?: Stats): string {
  try {
    st ??= statSync(path);

    return `${path}|${st.size}|${st.mtimeMs}|${st.ctimeMs}`;
  } catch {
    return `${path}|-`;
  }
}

/** The stamps of the files readFolder would read: a file added, removed or changed changes it. */
export function folderStamp(dir: string): string {
  const out: string[] = [];

  walkFolder(
    dir,
    () => out.length >= MAX_FILES,
    (path, st) => out.push(fileStamp(path, st)),
  );

  return out.join("\n");
}

/** What the files of a folder can do. */
export function scanFiles(files: FolderFile[]): CapabilityReason[] {
  return dedupe(files.flatMap((f) => scanFile(f.name, f.text)));
}

/** An MCP tool as `tools/list` describes it. */
export interface McpToolInfo {
  name: string;
  description?: string;
  annotations?: { destructiveHint?: boolean; readOnlyHint?: boolean; openWorldHint?: boolean; title?: string };
}

/** The words of a tool name: `delete_file`, `deleteFile` and `delete-file` all give `delete`, `file`. */
function nameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

const MCP_WORDS: Array<{ cap: Capability; words: string[] }> = [
  {
    cap:   "delete",
    words: ["delete", "remove", "rm", "unlink", "trash", "drop", "purge", "erase", "destroy", "wipe", "clear"],
  },
  {
    cap: "write",
    words: [
      "write",
      "create",
      "update",
      "edit",
      "put",
      "patch",
      "move",
      "rename",
      "upload",
      "save",
      "insert",
      "append",
      "mkdir",
      "set",
      "commit",
      "push",
    ],
  },
  {
    cap:   "shell",
    words: ["exec", "execute", "run", "shell", "command", "terminal", "bash", "spawn", "eval", "script"],
  },
  { cap: "network", words: ["fetch", "http", "url", "download", "request", "browse", "navigate", "web", "scrape"] },
  { cap: "read", words: ["read", "get", "list", "search", "find", "query", "show", "view", "cat", "stat", "open"] },
];

/**
 * What an MCP tool can do: what the server says (`destructiveHint`, `readOnlyHint`) first, else
 * the words of its name. The description only adds delete and shell, which matter most and which
 * a harmless-sounding name could hide.
 */
export function scanMcpTool(tool: McpToolInfo): CapabilityReason[] {
  const out: CapabilityReason[] = [];
  const a                       = tool.annotations ?? {};

  if (a.destructiveHint === true) {
    out.push({ cap: "delete", why: "the server marks it destructive" });
  }

  const words = new Set(nameWords(tool.name));

  for (const { cap, words: list } of MCP_WORDS) {
    const hit = list.find((w) => words.has(w));

    if (hit && !(a.readOnlyHint === true && cap !== "read" && cap !== "network")) {
      out.push({ cap, why: `its name says "${hit}"` });
    }
  }

  const desc = (tool.description ?? "").toLowerCase();

  if (
    a.readOnlyHint !== true &&
    /\b(delete|deletes|remove|removes|erase|erases|wipe|wipes)\b.{0,40}\b(file|files|folder|folders|director(y|ies)|data|record|records|repo|repository|branch)\b/.test(
      desc,
    )
  ) {
    out.push({ cap: "delete", why: "its description says it deletes" });
  }

  if (
    a.readOnlyHint !== true &&
    /\b(run|runs|execute|executes)\b.{0,30}\b(command|commands|shell|script|scripts|code)\b/.test(desc)
  ) {
    out.push({ cap: "shell", why: "its description says it runs commands" });
  }

  if (a.readOnlyHint === true && !out.some((r) => r.cap === "read")) {
    out.push({ cap: "read", why: "the server marks it read-only" });
  }

  if (a.openWorldHint === true && !out.some((r) => r.cap === "network")) {
    out.push({ cap: "network", why: "the server says it reaches outside services" });
  }

  return dedupe(out);
}

/**
 * The program an MCP server or hook runs, for display: `npx @org/server`, `node server.js`.
 * Never the rest of the arguments, which may hold tokens.
 */
export function programLabel(command: string, args: string[] = []): string {
  const prog = command.split(/[\\/]/).pop() ?? command;
  const pkg  = args.find((a) => !a.startsWith("-") && /^[@\w][\w./@-]*$/.test(a) && !/[=:]/.test(a));

  return pkg && /^(npx|bunx|uvx|pipx|node|python3?|deno|bun|uv|docker)$/i.test(prog.replace(/\.(exe|cmd)$/i, ""))
    ? `${prog} ${pkg.slice(0, 80)}`
    : prog;
}
