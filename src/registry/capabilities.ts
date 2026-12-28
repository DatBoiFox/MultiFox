import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { MultiFoxPaths } from "../config/paths";
import type { McpServerDef } from "../config/schema";
import { packageScanOn, scanLevel, SECURITY_DEFAULTS, type SecuritySettings } from "../config/security";
import { projectKey, projectTrusted } from "../config/trust";
import { plain } from "../mcp/client";
import { BUILTIN_SKILLS } from "./builtin-skills";
import {
  capsOf,
  dedupe,
  fileStamp,
  folderStamp,
  programLabel,
  readFolder,
  scanFile,
  scanFiles,
  scanMcpTool,
  scanShellText,
  type Capability,
  type CapabilityReason,
  type McpToolInfo,
} from "./capability-scan";
import { mcpServersIn } from "./mcp";
import {
  exactVersion,
  npxPackage,
  scanPackage,
  type FetchPackage,
  type PackageCreated,
  type PackageScan,
} from "./package-scan";
import {
  findingLine,
  isFlagged,
  scanItem,
  scanLaunch,
  scanText,
  scanToolDescription,
  type Finding,
} from "./security-scan";
import { deleteItem, deletePlan, type DeletePlan } from "./item-delete";
import { allSkillDefs } from "./skills";
import { allToolDefs } from "./tools";
import { writeText } from "./fs-utils";
import { VERSION } from "../version";

/**
 * The capability registry: every tool, MCP tool, skill, script, agent, command, hook and plugin
 * MultiFox, Claude Code or Copilot may use, with what each can do (read, write, delete, run
 * programs, use the network) and why. Kept in `capabilities.json` (global and per project), with a
 * dated line in `capabilities.log` whenever something new appears or what it can do changes.
 */

export type ItemKind =
  "builtin" | "tool" | "script" | "mcp" | "mcp-tool" | "skill" | "plugin" | "agent" | "command" | "hook";

export type ItemOwner = "multifox" | "claude" | "copilot";

/** Whether it was read: `flagged` and `allowed` come with the security scan. */
export type ItemStatus = "clean" | "flagged" | "allowed" | "not-scanned";

export interface CapabilityEntry {
  /** `owner:kind:scope:name`, unique. */
  id: string;
  kind: ItemKind;
  owner: ItemOwner;
  scope: "builtin" | "global" | "project";
  name: string;

  /** The file or folder it comes from, or the MCP server it belongs to. */
  source: string;
  caps: Capability[];
  reasons: CapabilityReason[];

  /** Hash of what was read; a change means a new scan. */
  hash: string;
  scannedAt: number;

  /** Project items are only used once the project is trusted; until then this is false. */
  trusted: boolean;
  status: ItemStatus;

  /** Why it is not scanned, or what to know about the scan. */
  note?: string;

  /** What the security scan found (security-scan.ts). A high finding makes it `flagged`. */
  findings: Finding[];

  /** A model's explanation of a flagged item, for the version with `hash`. It never clears a flag. */
  review?: { text: string; hash: string; at: number };
}

/** An MCP server's tools as last listed, for the definition with this hash. */
interface McpCache {
  defHash: string;
  tools: McpToolInfo[];
  scannedAt: number;
  error?: string;
}

interface StoreFile {
  version: 1;
  items: Record<string, CapabilityEntry>;
  mcp: Record<string, McpCache>;

  /** npm packages of MCP servers, checked before they first start (`name@version`; user's store only). */
  packages?: Record<string, PackageScan>;

  /** The latest version seen of a package started without a version, and when it was looked up. */
  latest?: Record<string, { version: string; checkedAt: number }>;
}

/** What changed since the last scan, as the log writes it. */
export interface CapabilityChange {
  kind: "new" | "changed" | "removed" | "allowed" | "blocked" | "deleted";
  entry: CapabilityEntry;
}

/** Versions the user allowed after a review: id → the hash allowed. Only in the user's own folder. */
interface AllowedFile {
  version: 1;
  items: Record<string, { hash: string; at: number }>;
}

const sha = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 32);

function readText(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

function readJsonFile(file: string): unknown {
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

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

/** An item before it is compared with the store. */
type Found = Omit<CapabilityEntry, "id" | "caps" | "scannedAt" | "status" | "findings"> & {
  status?: ItemStatus;
  findings?: Finding[];
};

function entryId(f: Pick<Found, "owner" | "kind" | "scope" | "name">): string {
  return `${f.owner}:${f.kind}:${f.scope}:${f.name}`;
}

// ---------------------------------------------------------------------------------------------
// Built-in tools: fixed tables.

const shellReasons = (who: string): CapabilityReason[] => [
  { cap: "shell", why: `${who} runs any command` },
  { cap: "write", why: "a command can write files" },
  { cap: "delete", why: "a command can delete files" },
  { cap: "network", why: "a command can use the network" },
];

const BUILTINS: Array<{ owner: ItemOwner; name: string; reasons: CapabilityReason[] }> = [
  { owner: "multifox", name: "read_file", reasons: [{ cap: "read", why: "reads a file" }] },
  { owner: "multifox", name: "list_dir", reasons: [{ cap: "read", why: "lists a folder" }] },
  { owner: "multifox", name: "glob", reasons: [{ cap: "read", why: "finds files" }] },
  { owner: "multifox", name: "grep", reasons: [{ cap: "read", why: "searches files" }] },
  { owner: "multifox", name: "write_file", reasons: [{ cap: "write", why: "writes a file" }] },
  { owner: "multifox", name: "edit_file", reasons: [{ cap: "write", why: "edits a file" }] },
  { owner: "multifox", name: "bash", reasons: shellReasons("bash") },
  { owner: "claude", name: "Read", reasons: [{ cap: "read", why: "reads a file" }] },
  { owner: "claude", name: "Glob", reasons: [{ cap: "read", why: "finds files" }] },
  { owner: "claude", name: "Grep", reasons: [{ cap: "read", why: "searches files" }] },
  { owner: "claude", name: "Write", reasons: [{ cap: "write", why: "writes a file" }] },
  { owner: "claude", name: "Edit", reasons: [{ cap: "write", why: "edits a file" }] },
  { owner: "claude", name: "MultiEdit", reasons: [{ cap: "write", why: "edits a file" }] },
  { owner: "claude", name: "NotebookEdit", reasons: [{ cap: "write", why: "edits a notebook" }] },
  { owner: "claude", name: "Bash", reasons: shellReasons("Bash") },
  { owner: "claude", name: "Monitor", reasons: shellReasons("Monitor") },
  { owner: "claude", name: "WebFetch", reasons: [{ cap: "network", why: "fetches web pages" }] },
  { owner: "claude", name: "WebSearch", reasons: [{ cap: "network", why: "searches the web" }] },
  { owner: "copilot", name: "shell", reasons: shellReasons("shell") },
  {
    owner: "copilot",
    name:  "write",
    reasons: [
      { cap: "write", why: "writes files" },
      { cap: "delete", why: "can delete a file" },
    ],
  },
  { owner: "copilot", name: "read", reasons: [{ cap: "read", why: "reads files" }] },
  { owner: "copilot", name: "url", reasons: [{ cap: "network", why: "fetches web pages" }] },
];

function builtinEntries(): Found[] {
  return BUILTINS.map((b) => ({
    kind:    "builtin" as const,
    owner:   b.owner,
    scope:   "builtin" as const,
    name:    b.name,
    source:  b.owner === "multifox" ? "MultiFox" : b.owner === "claude" ? "Claude Code" : "Copilot",
    reasons: b.reasons,
    hash:    "builtin",
    trusted: true,
  }));
}

// ---------------------------------------------------------------------------------------------
// MultiFox's own items.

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

function multifoxTools(paths: MultiFoxPaths, trusted: boolean): Item[] {
  return allToolDefs(paths).map((t) => {
    const base = { name: t.name, scope: t.scope, trusted: t.scope !== "project" || trusted };

    return {
      task:
        t.kind === "shell"
          ? { type: "shell-tool" as const, file: t.file, command: t.command ?? "", ...base }
          : { type: "script-tool" as const, file: t.file, ...base },
    };
  });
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

function multifoxSkills(paths: MultiFoxPaths, trusted: boolean): Item[] {
  const builtin = BUILTIN_SKILLS.map((s) => ({
    kind:    "skill" as const,
    owner:   "multifox" as const,
    scope:   "builtin" as const,
    name:    s.name,
    source:  "MultiFox",
    reasons: scanFile("SKILL.md", s.body),
    hash:    "builtin",
    trusted: true,
  }));

  return [
    ...builtin,
    ...allSkillDefs(paths).map((s) =>
      folderTask(s.dir, {
        kind:    "skill",
        owner:   "multifox",
        scope:   s.scope === "project" ? "project" : "global",
        name:    s.name,
        trusted: s.scope !== "project" || trusted,
      }),
    ),
  ];
}

function folderTask(dir: string, base: Pick<Found, "kind" | "owner" | "scope" | "name" | "trusted">): Item {
  return { task: { type: "folder", dir, base } };
}

/** Markdown files in a folder (agents, commands), each its own item. */
function markdownItems(
  dir: string,
  base: Pick<Found, "kind" | "owner" | "scope" | "trusted">,
  depth = 0,
  prefix = "",
): Item[] {
  const out: Item[] = [];

  for (const e of listDir(dir)) {
    const full = join(dir, e);

    if (isDir(full)) {
      if (depth < 3) {
        out.push(...markdownItems(full, base, depth + 1, `${prefix}${e}/`));
      }

      continue;
    }

    if (/\.(md|ya?ml)$/i.test(e)) {
      out.push({ task: { type: "markdown", file: full, name: `${prefix}${e.replace(/\.(md|ya?ml)$/i, "")}`, base } });
    }
  }

  return out;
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

/** Hide everything after the program and package of an MCP server: arguments may hold tokens. */
function mcpServerItem(
  name: string,
  def: McpServerDef,
  base: Pick<Found, "owner" | "scope" | "trusted">,
  source: string,
): Found {
  const reasons: CapabilityReason[] = [];
  let findings: Finding[]           = [];

  if ("command" in def) {
    const label = programLabel(def.command, def.args);

    findings = scanLaunch(def.command, def.args ?? [], label);

    reasons.push({ cap: "shell", why: `runs a program on this machine: ${label}` });

    if (/^(npx|bunx|uvx|pipx|docker)\b/i.test(label)) {
      reasons.push({ cap: "network", why: `${label.split(" ")[0]} may download the server when it starts` });
    }
  } else {
    let host = def.url;

    try {
      host = new URL(def.url).host;
    } catch {
      // shown as written
    }

    reasons.push({ cap: "network", why: `connects to ${host}` });
    findings = scanText("url", def.url).map((f) => ({ ...f, line: 0, excerpt: host }));
  }

  return {
    kind: "mcp",
    ...base,
    name,
    source,
    reasons,
    findings,
    hash: mcpDefHash(def),
  };
}

/**
 * The name an agent calls an MCP tool by (`server/tool` → `mcp__server__tool`), in the form MultiFox
 * and Claude Code give it: other characters become `_`, at most 64 long.
 */
function mcpToolName(entryName: string): string {
  const slash = entryName.indexOf("/");

  return callName(`mcp__${entryName.slice(0, slash)}__${entryName.slice(slash + 1)}`);
}

/** A tool name as agents send it, made comparable: Copilot sends MCP names unchanged. */
function callName(name: string): string {
  return plain(name).slice(0, 64);
}

/** The hash of what starts an MCP server: a change in it means its tools are listed again. */
export function mcpDefHash(def: McpServerDef): string {
  const { disabled: _off, ...rest } = def as McpServerDef & { disabled?: boolean };

  return sha(JSON.stringify(rest));
}

interface ServerSource {
  owner: ItemOwner;
  scope: "global" | "project";
  file: string;
  trusted: boolean;
}

// ---------------------------------------------------------------------------------------------
// Claude Code's and Copilot's own items.

/** A Claude settings file whose hooks are read (when it exists). */
function hookItems(file: string, base: Pick<Found, "owner" | "scope" | "trusted">): Item[] {
  return existsSync(file) ? [{ task: { type: "hooks", file, base } }] : [];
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

/** Folders under `root` (a few levels down) that hold a plugin (`.claude-plugin/`). Dot folders are skipped. */
function pluginDirs(root: string, depth = 3): string[] {
  const out: string[] = [];

  for (const e of listDir(root)) {
    const full = join(root, e);

    if (e.startsWith(".") || !isDir(full)) {
      continue;
    }

    if (isDir(join(full, ".claude-plugin"))) {
      out.push(full);
    } else if (depth > 1) {
      out.push(...pluginDirs(full, depth - 1));
    }
  }

  return out;
}

/**
 * Plugins Claude Code has installed: those `plugins/installed_plugins.json` names, and the plugin
 * folders it keeps in `plugins/cache` and `plugins/synced` (each a folder with `.claude-plugin/`).
 */
function claudePlugins(claudeHome: string): Item[] {
  const raw = readJsonFile(join(claudeHome, "plugins", "installed_plugins.json")) as
    { plugins?: Record<string, unknown> } | undefined;

  const out: Item[] = [];
  const seen        = new Set<string>();

  const add = (dir: string, name: string) => {
    const key = resolve(dir).toLowerCase();

    if (!seen.has(key)) {
      seen.add(key);
      out.push(folderTask(dir, { kind: "plugin", owner: "claude", scope: "global", name, trusted: true }));
    }
  };

  for (const [name, v] of Object.entries(raw?.plugins ?? {})) {
    const installs = (Array.isArray(v) ? v : [v]) as Array<{ installPath?: string }>;
    const inst     = installs.find((i) => i?.installPath && isDir(i.installPath));

    if (inst) {
      add(inst.installPath!, name);
    }
  }

  for (const group of ["cache", "synced"]) {
    for (const dir of pluginDirs(join(claudeHome, "plugins", group), 4)) {
      add(dir, basename(dir).replace(/~g\d+$/, ""));
    }
  }

  return out;
}

/** Skill folders under `dir` (each with a SKILL.md), and in synced buckets one level down (`synced/<bucket>/<skill>`). */
function skillFolders(dir: string, base: Pick<Found, "owner" | "scope" | "trusted">, depth = 2): Item[] {
  const out: Item[] = [];

  for (const e of listDir(dir)) {
    const full = join(dir, e);

    if (e.startsWith(".") || !isDir(full)) {
      continue;
    }

    if (existsSync(join(full, "SKILL.md"))) {
      out.push(folderTask(full, { kind: "skill", ...base, name: e }));
    } else if (depth > 0) {
      out.push(...skillFolders(full, base, depth - 1));
    }
  }

  return out;
}

export interface ScanOptions {
  /** The user's home (where ~/.claude and ~/.copilot are). Tests pass their own. */
  home?: string;

  /** How packages are downloaded and dated (tests pass their own; default npm). */
  packages?: { fetch?: FetchPackage; created?: PackageCreated };

  /** The security settings in effect (`security:` in the global config); the defaults when not given. */
  security?: () => SecuritySettings;
}

/** A package started without a version is looked up again after this long. */
const LATEST_TTL = 24 * 60 * 60 * 1000;

/** A package that could not be checked (offline) is tried again after this long (r in /capabilities: at once). */
const RETRY_TTL = 10 * 60 * 1000;

/** The rule of the finding that blocks an MCP server whose package could not be checked. */
export const UNCHECKED_RULE = "package-unchecked";

/** The server's npm package could not be checked: it stays blocked until a check works, and can't be allowed. */
export function needsCheck(e: Pick<CapabilityEntry, "findings">): boolean {
  return e.findings.some((f) => f.rule === UNCHECKED_RULE);
}

function uncheckedFinding(pkg: string, error: string): Finding {
  return {
    rule:     UNCHECKED_RULE,
    group:    "package",
    severity: "high",
    why:      "its package could not be checked, so the server stays blocked until a check works (r in /capabilities)",
    file:     pkg,
    line:     0,
    excerpt:  error.replace(/\s+/g, " ").slice(0, 120),
  };
}

/** The MCP servers of the scan, by entry id, with where each is defined. */
type ServerMap = Map<string, ServerSource & { def: McpServerDef; id: string }>;

/**
 * Every MCP server MultiFox, Claude Code and Copilot would start, read from their MCP config files
 * only (nothing else is read): what the package check and the tool listing need.
 */
function mcpServerList(
  paths: MultiFoxPaths,
  o: ScanOptions,
  trusted = projectTrusted(paths),
): { items: Found[]; servers: ServerMap } {
  const home               = o.home ?? homedir();
  const items: Found[]     = [];
  const servers: ServerMap = new Map();

  const mcpSources: ServerSource[] = [
    { owner: "multifox", scope: "global", file: paths.global.mcp, trusted: true },
    { owner: "multifox", scope: "project", file: paths.project.mcp, trusted },
    { owner: "claude", scope: "global", file: join(home, ".claude.json"), trusted: true },
    { owner: "claude", scope: "project", file: join(paths.projectRoot, ".mcp.json"), trusted },
    { owner: "copilot", scope: "global", file: join(home, ".copilot", "mcp-config.json"), trusted: true },
  ];

  for (const src of mcpSources) {
    for (const [name, def] of Object.entries(mcpServersIn(src.file))) {
      const item = mcpServerItem(name, def, src, src.file);

      items.push(item);
      servers.set(entryId(item), { ...src, def, id: entryId(item) });
    }
  }

  return { items, servers };
}

/**
 * Everything there is to know about, listed from disk now: items that need reading come as read
 * tasks (ScanCache reads only the changed ones). MCP tools come from the stored lists.
 */
function inventory(paths: MultiFoxPaths, o: ScanOptions): { found: Item[]; servers: ServerMap } {
  const home          = o.home ?? homedir();
  const trusted       = projectTrusted(paths);
  const root          = paths.projectRoot;
  const found: Item[] = [...builtinEntries(), ...multifoxTools(paths, trusted), ...multifoxSkills(paths, trusted)];

  for (const [scope, dir] of [
    ["global", paths.global.agents],
    ["project", paths.project.agents],
  ] as const) {
    found.push(
      ...markdownItems(dir, { kind: "agent", owner: "multifox", scope, trusted: scope === "global" || trusted }),
    );
  }

  const { items, servers } = mcpServerList(paths, o, trusted);

  found.push(...items);

  // Claude Code: the user's own items, and the project's once it is trusted (Claude loads them then).
  const claudeHome = join(home, ".claude");
  const user       = { owner: "claude" as const, scope: "global" as const, trusted: true };

  found.push(
    ...skillFolders(join(claudeHome, "skills"), user),
    ...markdownItems(join(claudeHome, "agents"), { kind: "agent", ...user }),
    ...markdownItems(join(claudeHome, "commands"), { kind: "command", ...user }),
    ...hookItems(join(claudeHome, "settings.json"), user),
    ...claudePlugins(claudeHome),
  );

  const claudeProject = { owner: "claude" as const, scope: "project" as const, trusted };
  const dotClaude     = join(root, ".claude");

  found.push(
    ...skillFolders(join(dotClaude, "skills"), claudeProject),
    ...markdownItems(join(dotClaude, "agents"), { kind: "agent", ...claudeProject }),
    ...markdownItems(join(dotClaude, "commands"), { kind: "command", ...claudeProject }),
    ...hookItems(join(dotClaude, "settings.json"), claudeProject),
    ...hookItems(join(dotClaude, "settings.local.json"), claudeProject),
  );

  // Copilot: the user's skills, agents and installed plugins.
  const copilotHome = join(home, ".copilot");
  const copilot     = { owner: "copilot" as const, scope: "global" as const, trusted: true };

  found.push(
    ...skillFolders(join(copilotHome, "skills"), copilot),
    ...markdownItems(join(copilotHome, "agents"), { kind: "agent", ...copilot }),
  );

  for (const group of ["plugins", "external_plugins"]) {
    const dir = join(copilotHome, "installed-plugins", group);

    for (const e of listDir(dir).filter((x) => isDir(join(dir, x)))) {
      found.push(folderTask(join(dir, e), { kind: "plugin", ...copilot, name: e }));
    }
  }

  return { found, servers };
}

// ---------------------------------------------------------------------------------------------
// Reading items, and the cache that skips unchanged ones.

/** What one item (or one settings file of hooks) is read from. Plain data: it can go to a worker. */
type ReadTask =
  | { type: "folder"; dir: string; base: Pick<Found, "kind" | "owner" | "scope" | "name" | "trusted"> }
  | { type: "markdown"; file: string; name: string; base: Pick<Found, "kind" | "owner" | "scope" | "trusted"> }
  | { type: "shell-tool"; file: string; command: string; name: string; scope: "global" | "project"; trusted: boolean }
  | { type: "script-tool"; file: string; name: string; scope: "global" | "project"; trusted: boolean }
  | { type: "hooks"; file: string; base: Pick<Found, "owner" | "scope" | "trusted"> };

/** What reading a task found, and the files read (a folder's are walked again instead). */
interface ReadResult {
  found: Found[];
  files: string[];
}

/** A listed item: known already (built-ins, MCP servers), or still to be read. */
type Item = Found | { task: ReadTask };

/** Read and check what a task names. */
function readTask(t: ReadTask): ReadResult {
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

const taskTrusted = (t: ReadTask): boolean => ("base" in t ? t.base.trusted : t.trusted);
const taskScope   = (t: ReadTask): Found["scope"] => ("base" in t ? t.base.scope : t.scope);

/** A task's cache key: everything but trust, which can change without the files changing. */
function taskKey(t: ReadTask): string {
  return JSON.stringify("base" in t ? { ...t, base: { ...t.base, trusted: undefined } } : { ...t, trusted: undefined });
}

/** How the files of a task look on disk, without reading them: a folder is walked, files are stat'ed. */
function taskStamp(t: ReadTask, files: string[]): string {
  if (t.type === "folder") {
    return sha(folderStamp(t.dir));
  }

  return sha([...new Set([t.file, ...files])].map((f) => fileStamp(f)).join("\n"));
}

/**
 * Bumped when what a scan finds changes (new rules), so every item is read again. A new MultiFox
 * version reads everything again too.
 */
const SCAN_RULES = 1;

/** Everything is read again at least this often, whatever the stamps say. */
const FULL_SCAN_TTL = 24 * 60 * 60 * 1000;

interface ScanCacheFile {
  version: string;

  /** When everything was last read. */
  fullAt: number;
  items: Record<string, { stamp: string; files: string[]; found: Found[] }>;
}

/**
 * The raw results of reading items, by task, with the stamp of their files: an item whose files
 * did not change is not read again. Kept in the user's own MultiFox folder, never in a project (a
 * repo could ship a cache that says its items are clean).
 */
class ScanCache {
  private files = new Map<string, { prev: ScanCacheFile["items"]; next: ScanCacheFile; raw?: string }>();

  /** Items read in this scan, and items taken from the cache. */
  read = 0;
  reused = 0;

  constructor(
    private readonly fileOf: (scope: Found["scope"]) => string,
    private readonly full: boolean,
    private readonly now: number,
  ) {}

  private open(file: string) {
    let c = this.files.get(file);

    if (!c) {
      let raw: string | undefined;

      try {
        raw = readFileSync(file, "utf8");
      } catch {
        // no cache yet
      }

      let old: ScanCacheFile | undefined;

      try {
        old = raw ? (JSON.parse(raw) as ScanCacheFile) : undefined;
      } catch {
        // damaged: read everything again
      }

      const valid =
        !this.full &&
        old?.version === `${VERSION}:${SCAN_RULES}` &&
        typeof old.items === "object" &&
        this.now - old.fullAt < FULL_SCAN_TTL;

      c = {
        prev: valid ? old!.items : {},
        next: { version: `${VERSION}:${SCAN_RULES}`, fullAt: valid ? old!.fullAt : this.now, items: {} },
        raw,
      };

      this.files.set(file, c);
    }

    return c;
  }

  /** What a task finds: from the cache while its files are unchanged, read again otherwise. */
  get(t: ReadTask): Found[] {
    const c     = this.open(this.fileOf(taskScope(t)));
    const key   = taskKey(t);
    const prev  = c.prev[key];
    const files = prev?.files ?? [];
    const stamp = taskStamp(t, files);

    if (prev && prev.stamp === stamp) {
      c.next.items[key] = prev;
      this.reused++;

      return prev.found.map((f) => ({ ...f, trusted: taskTrusted(t) }));
    }

    const res = readTask(t);

    this.read++;

    // Changed while it was read: not kept, so the next scan reads it again.
    if (taskStamp(t, files) === stamp) {
      c.next.items[key] = { stamp: taskStamp(t, res.files), files: res.files, found: res.found };
    }

    return res.found;
  }

  /** Write the caches that changed; items no longer listed are dropped. */
  save(): void {
    for (const [file, c] of this.files) {
      const text = JSON.stringify(c.next);

      if (text !== c.raw) {
        try {
          writeText(file, text);
        } catch {
          // read-only home: everything is read again next time
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// The store.

function emptyStore(): StoreFile {
  return { version: 1, items: {}, mcp: {} };
}

function loadStore(file: string): StoreFile {
  const raw = readJsonFile(file) as StoreFile | undefined;

  return raw && raw.version === 1 && raw.items && raw.mcp ? raw : emptyStore();
}

function loadAllowed(file: string): AllowedFile {
  const raw = readJsonFile(file) as AllowedFile | undefined;

  return raw && raw.version === 1 && raw.items && typeof raw.items === "object" ? raw : { version: 1, items: {} };
}

/** The findings of two scans are the same (same rules at the same places). */
function sameFindings(a: Finding[] | undefined, b: Finding[]): boolean {
  const key = (l: Finding[]) => l.map((f) => `${f.rule}@${f.file}:${f.line}`).join("|");

  return key(a ?? []) === key(b);
}

/** One log line: when, what happened, what it is, what it can do and why, and what the scan found. */
export function logLine(change: CapabilityChange, now = new Date()): string {
  const e    = change.entry;
  const what = `${e.owner} ${e.kind} ${e.name} (${e.scope}${e.trusted ? "" : ", not trusted"})`;
  const gone = change.kind !== "new" && change.kind !== "changed";
  const caps = gone ? "" : `: ${e.caps.length ? e.caps.join(", ") : "nothing found"}`;
  const why  = gone ? "" : e.reasons.length ? ` (${e.reasons.map((r) => r.why).join("; ")})` : "";
  const note = e.note ? ` [${e.note}]` : "";

  const scan =
    change.kind === "removed" || change.kind === "deleted" || !e.findings?.length
      ? ""
      : ` ${e.status === "flagged" ? "FLAGGED" : e.status === "allowed" ? "ALLOWED" : "WARNINGS"}: ${e.findings
          .slice(0, 5)
          .map((f) => `${f.severity} ${f.rule} at ${f.line ? `${f.file}:${f.line}` : f.file}`)
          .join("; ")}`;

  return `${now.toISOString()} ${change.kind} ${what}${caps}${why}${note}${scan}`;
}

/**
 * The flagged items in full, for a notice: why each is blocked, every finding, and the model's
 * explanation when there is one.
 */
export function flaggedReport(entries: CapabilityEntry[], blocked = true): string {
  const one = entries.length === 1;

  const lines = [
    blocked
      ? `✖ The security scan blocked ${one ? "an item" : `${entries.length} items`}; ${one ? "it is" : "they are"} not loaded until you review ${one ? "it" : "them"} in /capabilities.`
      : `⚠ The security scan flagged ${one ? "an item" : `${entries.length} items`}; security is set to warn, so ${one ? "it loads" : "they load"} anyway. Review ${one ? "it" : "them"} in /capabilities.`,
  ];

  for (const e of entries) {
    lines.push("", `${e.owner} ${e.kind} ${e.name} (${e.scope}) · ${e.source}`);
    lines.push(...e.findings.slice(0, 10).map((f) => `  ${findingLine(f)}`));

    if (e.findings.length > 10) {
      lines.push(`  … ${e.findings.length - 10} more`);
    }

    if (e.review) {
      lines.push(`  Model's view (it can't clear the flag): ${e.review.text}`);
    }
  }

  return lines.join("\n");
}

export class CapabilityRegistry {
  private current: CapabilityEntry[] = [];
  private running?: Promise<CapabilityChange[]>;

  /** How many items the last scan read, and how many it took from the cache (unchanged files). */
  lastScan = { read: 0, reused: 0 };

  /** Told the items a scan found flagged that were not flagged before (new, or changed). */
  onFlagged?: (entries: CapabilityEntry[]) => void;

  constructor(
    private readonly getPaths: () => MultiFoxPaths,
    private readonly opts: ScanOptions = {},
  ) {}

  /** The versions the user allowed: in the user's own MultiFox folder, which a project can't reach. */
  private allowedFile(): string {
    return join(this.paths.global.root, "state", "allowed-items.json");
  }

  private get paths(): MultiFoxPaths {
    return this.getPaths();
  }

  /** The security settings in effect. */
  private settings(): SecuritySettings {
    return this.opts.security?.() ?? SECURITY_DEFAULTS;
  }

  private globalFile(): string {
    return join(this.paths.global.root, "state", "capabilities.json");
  }

  private projectFile(): string {
    return join(this.paths.project.state, "capabilities.json");
  }

  /** Where an entry is kept: project items in the project, everything else in the user's folder. */
  private fileFor(scope: CapabilityEntry["scope"]): string {
    return scope === "project" ? this.projectFile() : this.globalFile();
  }

  /** The entries of the last scan (empty before the first). */
  entries(): CapabilityEntry[] {
    return this.current;
  }

  /** The entry for a tool an agent calls: an MCP tool (`mcp__server__tool`), a custom tool, a built-in. */
  lookup(toolName: string): CapabilityEntry | undefined {
    // Claude Code calls MultiFox's own tools through the harness server: `mcp__multifox__<name>`.
    const name = toolName.startsWith("mcp__multifox__") ? toolName.slice("mcp__multifox__".length) : toolName;

    if (name.startsWith("mcp__")) {
      const call = callName(name);

      return this.current.find((e) => e.kind === "mcp-tool" && mcpToolName(e.name) === call);
    }

    return (
      this.current.find((e) => (e.kind === "tool" || e.kind === "script") && e.name === name) ??
      this.current.find((e) => e.kind === "builtin" && e.name === name)
    );
  }

  /**
   * For the approval box: why a custom tool, script tool or MCP tool can delete files, or nothing.
   * Built-in tools are left out: their deletes are looked at per call (delete-check.ts).
   */
  deleteNote(toolName: string): string | undefined {
    const entry = this.lookup(toolName);

    if (!entry || entry.kind === "builtin" || !entry.caps.includes("delete")) {
      return undefined;
    }

    const reason = entry.reasons.find((r) => r.cap === "delete");

    return reason ? (reason.where ? `${reason.why} at ${reason.where}` : reason.why) : "it is tagged delete";
  }

  /**
   * List everything again, read what changed (`full`: everything, r in /capabilities), compare
   * with what was stored, write the changes to the log. A scan already under way is shared, not
   * run twice.
   */
  refresh(full = false): Promise<CapabilityChange[]> {
    // A full scan asked for while one runs (which may have used the cache): once it ends.
    if (full && this.running) {
      return this.running.catch(() => undefined).then(() => this.refresh(true));
    }

    this.running ??= Promise.resolve()
      .then(() => this.scanNow(full))
      .finally(() => {
        this.running = undefined;
      });

    return this.running;
  }

  /** Where read results are cached: the user's own MultiFox folder, one file per project. */
  private cacheFile(scope: Found["scope"]): string {
    const dir = join(this.paths.global.root, "state", "scan-cache");

    return join(dir, scope === "project" ? `${sha(projectKey(this.paths))}.json` : "global.json");
  }

  private scanNow(full = false): CapabilityChange[] {
    const listed      = inventory(this.paths, this.opts);
    const cache       = new ScanCache((scope) => this.cacheFile(scope), full, Date.now());
    const found       = listed.found.flatMap((i) => ("task" in i ? cache.get(i.task) : [i]));
    const { servers } = listed;

    cache.save();
    this.lastScan = { read: cache.read, reused: cache.reused };

    const stores = new Map<string, StoreFile>();

    const store = (file: string) => {
      if (!stores.has(file)) {
        stores.set(file, loadStore(file));
      }

      return stores.get(file)!;
    };

    const now                         = Date.now();
    const changes: CapabilityChange[] = [];
    const next: CapabilityEntry[]     = [];
    const allowed                     = loadAllowed(this.allowedFile()).items;
    const settings                    = this.settings();

    // Only items that are used count: an untrusted project's flagged items wait in /capabilities,
    // and raise the warning once the project is trusted.
    const wasFlagged = new Set(this.current.filter((e) => e.status === "flagged" && e.trusted).map((e) => e.id));

    const keep = (f: Found): void => {
      const id   = entryId(f);
      const caps = capsOf(f.reasons);

      // The scan turned off: what the item can do is still recorded, what the scan found is not.
      const off      = f.scope !== "builtin" && scanLevel(settings, f.owner) === "off";
      const findings = off ? [] : (f.findings ?? []);

      if (off) {
        const note =
          f.owner === "multifox" ? "security.scan is off" : "the scan of Claude Code and Copilot items is off";

        f = { ...f, status: "not-scanned", note: `not scanned: ${note}` };
      }

      // A high finding blocks the item, unless the user allowed exactly this version.
      const status: ItemStatus = isFlagged(findings)
        ? allowed[id]?.hash === f.hash
          ? "allowed"
          : "flagged"
        : (f.status ?? (f.trusted || f.kind !== "mcp-tool" ? "clean" : "not-scanned"));

      const entry: CapabilityEntry = { ...f, id, caps, findings, scannedAt: now, status };

      if (f.scope === "builtin") {
        next.push(entry);

        return;
      }

      const s    = store(this.fileFor(f.scope));
      const prev = s.items[id];

      // A model's explanation stays with the version it was written for.
      if (prev?.review && prev.review.hash === entry.hash) {
        entry.review = prev.review;
      }

      if (
        prev &&
        prev.hash === entry.hash &&
        prev.trusted === entry.trusted &&
        prev.status === entry.status &&
        sameFindings(prev.findings, findings)
      ) {
        next.push({ ...entry, scannedAt: prev.scannedAt });

        return;
      }

      if (!prev) {
        changes.push({ kind: "new", entry });
      } else if (
        prev.caps.join() !== caps.join() ||
        prev.trusted !== entry.trusted ||
        prev.status !== entry.status ||
        !sameFindings(prev.findings, findings)
      ) {
        changes.push({ kind: "changed", entry });
      }

      s.items[id] = entry;
      next.push(entry);
    };

    // npx MCP servers: what the check of their package found counts as theirs, and the version
    // checked is part of what an allow covers.
    const g = store(this.globalFile());

    for (const [id, src] of servers) {
      const spec = npxPackage(src.def);
      const item = spec && found.find((f) => entryId(f) === id);

      if (!spec || !item) {
        continue;
      }

      if (!packageScanOn(settings)) {
        item.note = "its package is not checked: security.npmPackageScan is off";

        continue;
      }

      const ver  = spec.version ?? g.latest?.[spec.name]?.version;
      const scan = ver ? g.packages?.[`${spec.name}@${ver}`] : undefined;

      if (scan && !scan.error) {
        item.findings = [...(item.findings ?? []), ...scan.findings];
        item.hash     = sha(`${item.hash}|${scan.name}@${scan.version}`);
        item.note     = `package ${scan.name}@${scan.version} checked`;
      } else if (scan?.error) {
        // A package that could not be checked (offline, npm missing) is blocked until a check works.
        item.findings = [...(item.findings ?? []), uncheckedFinding(spec.name, scan.error)];
        item.note     = "its package could not be checked: r in /capabilities checks again";
      } else {
        item.note = "its package is checked before it first starts";
      }
    }

    for (const f of found) {
      keep(f);
    }

    // MCP tools: from the last listing of each server, while its definition is unchanged.
    for (const [serverId, src] of servers) {
      const name  = serverId.split(":").slice(3).join(":");
      const cache = store(this.fileFor(src.scope)).mcp[serverId];
      const fresh = cache && cache.defHash === mcpDefHash(src.def);

      if (!fresh || cache.error) {
        const server = next.find((e) => e.id === serverId);

        if (server) {
          // A flagged launch line stays flagged; only a clean server waits for its tools.
          server.status = server.status === "clean" ? "not-scanned" : server.status;

          const tools = !src.trusted
            ? "project not trusted: its tools are not listed"
            : cache?.error && fresh
              ? `its tools could not be listed: ${cache.error}`
              : "its tools are listed when it is first used, or with a rescan";

          // Keep what the package check said.
          server.note = server.note ? `${server.note}; ${tools}` : tools;
        }

        continue;
      }

      for (const t of cache.tools) {
        keep({
          kind:     "mcp-tool",
          owner:    src.owner,
          scope:    src.scope,
          name:     `${name}/${t.name}`,
          source:   `${name} (${src.file})`,
          reasons:  scanMcpTool(t),
          findings: scanToolDescription(name, t),
          hash:     sha(JSON.stringify(t)),
          trusted:  src.trusted,
        });
      }
    }

    // What is gone: stored entries no scan found any more.
    const ids = new Set(next.map((e) => e.id));

    for (const file of [this.globalFile(), this.projectFile()]) {
      const st = store(file);

      for (const [id, e] of Object.entries(st.items)) {
        if (!ids.has(id)) {
          changes.push({ kind: "removed", entry: e });
          delete st.items[id];
        }
      }

      this.write(
        file,
        st,
        changes.filter((c) => this.fileFor(c.entry.scope) === file),
      );
    }

    this.current = next;

    const flagged = next.filter((e) => e.status === "flagged" && e.trusted && !wasFlagged.has(e.id));

    if (flagged.length) {
      try {
        this.onFlagged?.(flagged);
      } catch {
        // the listener's trouble
      }
    }

    return changes;
  }

  // -------------------------------------------------------------------------------------------
  // The security scan: what is blocked, and the user's review.

  /** Items the scan blocked, an untrusted project's included (/capabilities shows them, greyed). */
  flagged(): CapabilityEntry[] {
    return this.current.filter((e) => e.status === "flagged");
  }

  /**
   * Flagged items that would be used: the banner and the warnings count these. An untrusted
   * project's items are never loaded, so they wait in /capabilities until the project is trusted.
   */
  blocking(): CapabilityEntry[] {
    return this.current.filter((e) => e.status === "flagged" && e.trusted);
  }

  /** An untrusted project's flagged items: the warning when the user trusts it. */
  projectFlagged(): CapabilityEntry[] {
    return this.current.filter((e) => e.status === "flagged" && e.scope === "project");
  }

  /**
   * Why an entry is blocked, in one line naming the file and the first high finding. `blocked:
   * false` says it is flagged but loads anyway (`security.scan: warn`).
   */
  static blockReason(e: CapabilityEntry, blocked = true): string {
    const f = e.findings.find((x) => x.severity === "high") ?? e.findings[0];

    const verb = blocked
      ? "is blocked by the security scan"
      : "was flagged by the security scan but loads anyway (security set to warn)";

    return `${e.owner === "multifox" ? "" : `${e.owner} `}${e.kind} ${e.name} ${verb}${f ? `: ${findingLine(f)}` : ""} (${e.source})`;
  }

  private flaggedAt(path: string): CapabilityEntry | undefined {
    const want = resolve(path).toLowerCase();

    return this.current.find(
      (e) => e.status === "flagged" && e.owner === "multifox" && resolve(e.source).toLowerCase() === want,
    );
  }

  /** Why a MultiFox tool, script, skill or agent file must not load (undefined when it may). */
  blockedFile(path: string): string | undefined {
    const e = this.flaggedAt(path);

    return e ? CapabilityRegistry.blockReason(e) : undefined;
  }

  /** Why one of MultiFox's MCP servers must not start: its launch line or one of its tools is flagged. */
  blockedServer(name: string, scope: "global" | "project"): string | undefined {
    const e = this.current.find(
      (x) =>
        x.status === "flagged" &&
        x.owner === "multifox" &&
        x.scope === scope &&
        ((x.kind === "mcp" && x.name === name) || (x.kind === "mcp-tool" && x.name.startsWith(`${name}/`))),
    );

    return e ? CapabilityRegistry.blockReason(e) : undefined;
  }

  /**
   * Why a Claude Code or Copilot agent must not start: one of the items that provider loads by
   * itself is flagged. A project's items count only once it is trusted (Claude loads them then).
   */
  providerBlock(owner: "claude" | "copilot", projectTrusted: boolean): string | undefined {
    const bad = this.current.filter(
      (e) => e.status === "flagged" && e.owner === owner && (e.scope !== "project" || projectTrusted),
    );

    if (!bad.length) {
      return undefined;
    }

    const who = owner === "claude" ? "Claude Code" : "Copilot";

    return `${who} would load ${bad.length === 1 ? "an item" : `${bad.length} items`} the security scan blocked, so the agent was not started. ${CapabilityRegistry.blockReason(bad[0]!)}${bad.length > 1 ? ` (+${bad.length - 1} more)` : ""}. Review it in /capabilities.`;
  }

  /**
   * Whether tools a server just listed may be used (the McpPool asks before an agent sees them):
   * the reason when a description is flagged and that version was not allowed.
   */
  mcpToolsBlock(server: string, tools: McpToolInfo[], scope: "global" | "project" = "global"): string | undefined {
    if (this.settings().scan === "off") {
      return undefined;
    }

    const allowed = loadAllowed(this.allowedFile()).items;

    for (const t of tools) {
      const stored   = { name: t.name, description: t.description?.slice(0, 2000), annotations: t.annotations };
      const findings = scanToolDescription(server, stored);
      const id       = `multifox:mcp-tool:${scope}:${server}/${t.name}`;

      if (isFlagged(findings) && allowed[id]?.hash !== sha(JSON.stringify(stored))) {
        const f = findings.find((x) => x.severity === "high")!;

        return `MCP server ${server} was not connected: its tool ${t.name} is blocked by the security scan: ${findingLine(f)}`;
      }
    }

    return undefined;
  }

  /**
   * Allow this exact version of a flagged item (after the user reviewed it). Kept by hash in the
   * user's own folder: any change to the item means a new scan, and it is blocked again if flagged.
   */
  allow(id: string): CapabilityEntry | undefined {
    const e = this.current.find((x) => x.id === id);

    // A package that could not be checked is not allowed blind: it needs a check that works.
    if (!e || !isFlagged(e.findings) || needsCheck(e)) {
      return undefined;
    }

    const file = this.allowedFile();
    const a    = loadAllowed(file);

    a.items[id] = { hash: e.hash, at: Date.now() };
    this.saveAllowed(file, a);
    e.status = "allowed";
    this.record(e, "allowed");

    return e;
  }

  /** Take back an allow: the item is blocked again. */
  revoke(id: string): CapabilityEntry | undefined {
    const file = this.allowedFile();
    const a    = loadAllowed(file);
    const e    = this.current.find((x) => x.id === id);

    if (!a.items[id]) {
      return undefined;
    }

    delete a.items[id];
    this.saveAllowed(file, a);

    if (e && isFlagged(e.findings)) {
      e.status = "flagged";
      this.record(e, "blocked");
    }

    return e;
  }

  /** Keep a model's explanation of a flagged item. It is shown, never used to clear the flag. */
  setReview(id: string, text: string): void {
    const e = this.current.find((x) => x.id === id);

    if (!e) {
      return;
    }

    e.review = { text, hash: e.hash, at: Date.now() };

    if (e.scope === "builtin") {
      return;
    }

    const file = this.fileFor(e.scope);
    const s    = loadStore(file);

    if (s.items[id]) {
      s.items[id] = { ...s.items[id]!, review: e.review };
      this.write(file, s, [], true);
    }
  }

  /**
   * What deleting an item would remove (shown in full before the user says yes), or why it can't
   * be deleted. An MCP tool is deleted through its server.
   */
  deletePlan(id: string): DeletePlan | { error: string } {
    const e = this.current.find((x) => x.id === id);

    return e ? deletePlan(e, this.deleteContext()) : { error: "It is no longer in the registry" };
  }

  /**
   * Delete an item the user reviewed, if it is still exactly what `plan` showed, then scan again.
   * Written to the log as deleted. Returns what was done.
   */
  async deleteItem(id: string, plan: DeletePlan): Promise<string> {
    const e = this.current.find((x) => x.id === id);

    if (!e) {
      throw new Error("It is no longer in the registry");
    }

    const done = deleteItem(e, plan, this.deleteContext());

    const target =
      e.kind === "mcp-tool"
        ? this.current.find((x) => x.id === `${e.owner}:mcp:${e.scope}:${e.name.split("/")[0]}`)
        : e;

    if (target && target.scope !== "builtin") {
      const file = this.fileFor(target.scope);
      const s    = loadStore(file);

      delete s.items[target.id];
      this.write(file, s, [{ kind: "deleted", entry: target }], true);
    }

    await this.refresh();

    return done;
  }

  private deleteContext() {
    return { paths: this.paths, home: this.opts.home ?? homedir(), entries: this.current };
  }

  private saveAllowed(file: string, a: AllowedFile): void {
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(a, null, 2));
    } catch {
      // a read-only home: the allow holds for this session only
    }
  }

  /** Write an allow or block to the store and the log next to it. */
  private record(e: CapabilityEntry, kind: "allowed" | "blocked"): void {
    if (e.scope === "builtin") {
      return;
    }

    const file = this.fileFor(e.scope);
    const s    = loadStore(file);

    s.items[e.id] = { ...e };
    this.write(file, s, [{ kind, entry: e }], true);
  }

  /**
   * Save a store and append its changes to the log next to it. Nothing is written when nothing
   * changed, nor in a folder that is not a MultiFox project yet (no `.multifox/`).
   */
  private write(file: string, s: StoreFile, changes: CapabilityChange[], force = false): void {
    if (file === this.projectFile() && !existsSync(this.paths.project.root)) {
      return;
    }

    if (!changes.length && existsSync(file) && !force) {
      return;
    }

    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(s, null, 2));

      if (changes.length) {
        appendFileSync(join(dirname(file), "capabilities.log"), changes.map((c) => logLine(c)).join("\n") + "\n");
      }
    } catch {
      // a read-only home or project: the registry still works in memory
    }
  }

  /**
   * Keep the tools a server listed (when an agent connected to it, or a scan started it), then
   * scan again so they show up with what they can do.
   */
  async recordMcpTools(
    server: string,
    def: McpServerDef,
    tools: McpToolInfo[] | { error: string },
    where: { owner?: ItemOwner; scope?: "global" | "project" } = {},
  ): Promise<CapabilityChange[]> {
    const owner = where.owner ?? "multifox";
    const scope = where.scope ?? this.scopeOfServer(server, def) ?? "global";
    const id    = `${owner}:mcp:${scope}:${server}`;
    const file  = this.fileFor(scope);
    const s     = loadStore(file);

    const cache: McpCache = {
      defHash: mcpDefHash(def),
      tools:
        "error" in tools
          ? []
          : tools.map((t) => ({
              name:        t.name,
              description: t.description?.slice(0, 2000),
              annotations: t.annotations,
            })),
      scannedAt: Date.now(),
      ...("error" in tools ? { error: tools.error.slice(0, 300) } : {}),
    };

    const prev = s.mcp[id];

    if (prev && JSON.stringify({ ...prev, scannedAt: 0 }) === JSON.stringify({ ...cache, scannedAt: 0 })) {
      return [];
    }

    s.mcp[id] = cache;

    try {
      if (file !== this.projectFile() || existsSync(this.paths.project.root)) {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify(s, null, 2));
      }
    } catch {
      // kept in memory only
    }

    return this.refresh();
  }

  /** Which of MultiFox's MCP files a server comes from (project first, as listMcp lets it win). */
  private scopeOfServer(server: string, def: McpServerDef): "global" | "project" | undefined {
    const hash = mcpDefHash(def);

    for (const [scope, file] of [
      ["project", this.paths.project.mcp],
      ["global", this.paths.global.mcp],
    ] as const) {
      const d = mcpServersIn(file)[server];

      if (d && mcpDefHash(d) === hash) {
        return scope;
      }
    }

    return undefined;
  }

  /**
   * Check the npm packages of the MCP servers started with npx, before they first start and after
   * a version change (a server without a version is looked up again after a day). Downloads with
   * `npm pack`, runs nothing. Only trusted servers (an untrusted project's are never started).
   * `only` limits it to these server names; `force` checks again at once those that could not be
   * checked (r in /capabilities).
   */
  async scanPackages(only?: string[], force = false): Promise<void> {
    await this.running?.catch(() => undefined);

    if (!packageScanOn(this.settings())) {
      return;
    }

    const { servers } = mcpServerList(this.paths, this.opts);
    const file        = this.globalFile();
    const now         = Date.now();
    const todo        = new Map<string, { name: string; version?: string }>();
    const stored      = loadStore(file);

    for (const [id, src] of servers) {
      const name = id.split(":").slice(3).join(":");
      const spec = npxPackage(src.def);

      if (!spec || !src.trusted || (src.def as { disabled?: boolean }).disabled || (only && !only.includes(name))) {
        continue;
      }

      const ver  = spec.version ?? stored.latest?.[spec.name]?.version;
      const scan = ver ? stored.packages?.[`${spec.name}@${ver}`] : undefined;

      const stale =
        !scan ||
        (scan.error && (force || now - scan.scannedAt > RETRY_TTL)) ||
        (!exactVersion(spec.version) && now - (stored.latest?.[spec.name]?.checkedAt ?? 0) > LATEST_TTL);

      if (stale) {
        todo.set(`${spec.name}@${spec.version ?? ""}`, spec);
      }
    }

    if (!todo.size) {
      return;
    }

    const results = await Promise.all(
      [...todo.values()].map(async (spec) => ({ spec, scan: await scanPackage(spec, this.opts.packages) })),
    );

    const s = loadStore(file);

    s.packages ??= {};
    s.latest ??= {};

    for (const { spec, scan } of results) {
      if (scan.error) {
        // Keep an older good result; remember the failure only when there is none.
        const key = `${spec.name}@${spec.version ?? s.latest[spec.name]?.version ?? "latest"}`;

        if (!s.packages[key] || s.packages[key]!.error) {
          s.packages[key] = scan;
        }

        if (!spec.version && !s.latest[spec.name]) {
          s.latest[spec.name] = { version: "latest", checkedAt: now };
        }

        continue;
      }

      s.packages[`${scan.name}@${scan.version}`] = scan;

      if (spec.version) {
        s.packages[`${spec.name}@${spec.version}`] = scan;
      } else {
        s.latest[spec.name] = { version: scan.version, checkedAt: now };
      }
    }

    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(s, null, 2));
    } catch {
      // read-only home: checked again next time
    }

    await this.refresh();
  }

  /**
   * The MCP servers whose tools are not known for their current definition: trusted ones only
   * (an untrusted project's servers are never started), and none the security scan flagged.
   * `retry` adds those whose last listing failed.
   */
  unlistedServers(
    retry = false,
  ): Array<{ name: string; def: McpServerDef; owner: ItemOwner; scope: "global" | "project" }> {
    const { servers } = mcpServerList(this.paths, this.opts);
    const out: Array<{ name: string; def: McpServerDef; owner: ItemOwner; scope: "global" | "project" }> = [];

    for (const [id, src] of servers) {
      const cache = loadStore(this.fileFor(src.scope)).mcp[id];

      if (
        src.trusted &&
        !(src.def as { disabled?: boolean }).disabled &&
        this.current.find((e) => e.id === id)?.status !== "flagged" &&
        (!cache || cache.defHash !== mcpDefHash(src.def) || (retry && cache.error))
      ) {
        out.push({ name: id.split(":").slice(3).join(":"), def: src.def, owner: src.owner, scope: src.scope });
      }
    }

    return out;
  }

  /**
   * List the tools of every server not listed yet (in the background, at start and after a
   * change). `list` starts one server and lists its tools; it is given by the caller so this file
   * does not start programs itself. `retry` lists again the servers whose last listing failed.
   */
  async scanMcp(list: (def: McpServerDef) => Promise<McpToolInfo[]>, retry = false): Promise<void> {
    for (const s of this.unlistedServers(retry)) {
      let tools: McpToolInfo[] | { error: string };

      try {
        tools = await list(s.def);
      } catch (err) {
        tools = { error: (err as Error).message };
      }

      await this.recordMcpTools(s.name, s.def, tools, { owner: s.owner, scope: s.scope });
    }
  }
}
