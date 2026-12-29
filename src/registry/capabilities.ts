import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { MultiFoxPaths } from "../config/paths";
import type { McpServerDef } from "../config/schema";
import { packageScanOn, scanLevel, SECURITY_DEFAULTS, type SecuritySettings } from "../config/security";
import { projectKey, projectTrusted } from "../config/trust";
import { plain } from "../mcp/client";
import { BUILTIN_SKILLS } from "./builtin-skills";
import {
  capsOf,
  fileStamp,
  folderStamp,
  programLabel,
  scanFile,
  scanMcpTool,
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
import { findingLine, isFlagged, scanLaunch, scanText, scanToolDescription, type Finding } from "./security-scan";
import { deleteItem, deletePlan, type DeletePlan } from "./item-delete";
import {
  decisionKey,
  loadDecisions,
  offIn,
  saveDecisions,
  setOffIn,
  type Decisions,
  type OffWhere,
  type Verdict,
  type VerdictLevel,
} from "./decisions";
import { allSkillDefs } from "./skills";
import { offEntryFor } from "./switches";
import { allToolDefs } from "./tools";
import { writeText } from "./fs-utils";
import { isDir, listDir, readJsonFile, sha, type Found, type ReadResult, type ReadTask } from "./item-scan";
import { readTasks } from "./scan-runner";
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

/**
 * Whether it was read: `flagged` and `allowed` come with the security scan, or with the user's
 * verdict (`block` flags it, `warn` lets a flagged item load); `reviewed` is a verdict of `safe` on
 * an item the scan found something in.
 */
export type ItemStatus = "clean" | "flagged" | "allowed" | "reviewed" | "not-scanned";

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

  /** The user's verdict, for this version (a verdict for another hash is not set here). */
  verdict?: Verdict;

  /** Turned off by the user: everywhere, or in this project. */
  off?: OffWhere;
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
  kind: "new" | "changed" | "removed" | "allowed" | "blocked" | "deleted" | "verdict" | "off" | "on";
  entry: CapabilityEntry;
}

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

/** A listed item: known already (built-ins, MCP servers), or still to be read. */
type Item = Found | { task: ReadTask };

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

  /** Tasks to read, with how their files looked before: changed while read means not kept. */
  private misses = new Map<string, { stamp: string; files: string[] }>();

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

  /** What a task finds, from the cache while its files are unchanged; undefined when it must be read. */
  cached(t: ReadTask): Found[] | undefined {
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

    this.misses.set(key, { stamp, files });

    return undefined;
  }

  /** What reading a task found, kept for the next scan unless its files changed while they were read. */
  add(t: ReadTask, res: ReadResult): Found[] {
    const c    = this.open(this.fileOf(taskScope(t)));
    const key  = taskKey(t);
    const miss = this.misses.get(key);

    this.read++;

    if (miss && taskStamp(t, miss.files) === miss.stamp) {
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

/**
 * The status an item gets from what the scan found and the user's verdict for this version:
 * `block` flags it whatever the scan found; `warn` lets a flagged item load (allowed); `safe` marks
 * an item with findings as reviewed. A package that could not be checked stays flagged.
 */
export function statusFor(findings: Finding[], verdict: Verdict | undefined, otherwise: ItemStatus): ItemStatus {
  if (verdict?.level === "block") {
    return "flagged";
  }

  if (isFlagged(findings)) {
    if (!verdict || needsCheck({ findings })) {
      return "flagged";
    }

    return verdict.level === "safe" ? "reviewed" : "allowed";
  }

  return verdict?.level === "safe" && findings.length ? "reviewed" : otherwise;
}

/**
 * Why an item can't be turned off on its own (undefined when it can). Claude Code and Copilot run
 * these by themselves and have no switch for a single one.
 */
export function cannotTurnOff(e: Pick<CapabilityEntry, "owner" | "kind">): string | undefined {
  const who = e.owner === "claude" ? "Claude Code" : "Copilot";

  if (e.kind === "hook") {
    return `${who} runs hooks by itself and can't turn off a single one. Block it (the agent then doesn't start) or delete it.`;
  }

  if (e.owner === "copilot" && (e.kind === "plugin" || e.kind === "agent" || e.kind === "command")) {
    return `Copilot loads its ${e.kind}s by itself and has no switch for a single one. Block it (the agent then doesn't start) or delete it.`;
  }

  if (e.owner === "multifox" && (e.kind === "plugin" || e.kind === "command")) {
    return "MultiFox has no switch for this kind of item.";
  }

  return undefined;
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
      : ` ${e.status === "flagged" ? "FLAGGED" : e.status === "allowed" ? "ALLOWED" : e.status === "reviewed" ? "REVIEWED" : "WARNINGS"}: ${e.findings
          .slice(0, 5)
          .map((f) => `${f.severity} ${f.rule} at ${f.line ? `${f.file}:${f.line}` : f.file}`)
          .join("; ")}`;

  const did =
    change.kind === "verdict"
      ? `verdict ${e.verdict?.level ?? "the scan's"}`
      : change.kind === "off"
        ? `off ${e.off === "everywhere" ? "everywhere" : "in this project"}`
        : change.kind;

  return `${now.toISOString()} ${did} ${what}${caps}${why}${note}${scan}`;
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

  /**
   * Where the user's decisions are kept (switches and verdicts): the user's own MultiFox folder,
   * which agents can't write and a project can't reach.
   */
  private stateDir(): string {
    return join(this.paths.global.root, "state");
  }

  private decisions(): Decisions {
    return loadDecisions(this.stateDir());
  }

  private projectKey(): string {
    return projectKey(this.paths);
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

  /** The folders a scan reads and writes: a change means another project or home. */
  private where(): string {
    return `${this.paths.global.root}\n${this.paths.project.state}`;
  }

  /** Where read results are cached: the user's own MultiFox folder, one file per project. */
  private cacheFile(scope: Found["scope"]): string {
    const dir = join(this.paths.global.root, "state", "scan-cache");

    return join(dir, scope === "project" ? `${sha(projectKey(this.paths))}.json` : "global.json");
  }

  private async scanNow(full = false): Promise<CapabilityChange[]> {
    const where  = this.where();
    const listed = inventory(this.paths, this.opts);
    const cache  = new ScanCache((scope) => this.cacheFile(scope), full, Date.now());

    // Unchanged items come from the cache; the rest are read in the scan worker.
    const slots  = listed.found.map((i) => ("task" in i ? cache.cached(i.task) : [i]));
    const misses = listed.found.flatMap((i, n) => ("task" in i && !slots[n] ? [{ n, task: i.task }] : []));
    const read   = await readTasks(misses.map((m) => m.task));

    // Another project opened while the items were read: what was read belongs to the old one.
    if (this.where() !== where) {
      return this.scanNow(full);
    }

    misses.forEach((m, k) => (slots[m.n] = cache.add(m.task, read[k]!)));

    const found       = slots.flatMap((s) => s ?? []);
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

    const now = Date.now();
    const changes: CapabilityChange[] = [];
    const next: CapabilityEntry[] = [];
    const decisions = this.decisions();
    const pk = this.projectKey();
    const settings = this.settings();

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

      // A high finding blocks the item, unless the user's verdict for exactly this version says otherwise.
      const given   = decisions.verdicts[decisionKey({ id, scope: f.scope }, pk)];
      const verdict = given && given.hash === f.hash ? given : undefined;

      const status = statusFor(
        findings,
        verdict,
        f.status ?? (f.trusted || f.kind !== "mcp-tool" ? "clean" : "not-scanned"),
      );

      const offWhere = offIn(decisions, id, pk);

      const entry: CapabilityEntry = {
        ...f,
        id,
        caps,
        findings,
        scannedAt: now,
        status,
        ...(verdict ? { verdict } : {}),
        ...(offWhere ? { off: offWhere } : {}),
      };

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
    return this.current.filter((e) => e.status === "flagged" && e.trusted && !e.off);
  }

  /** Items the user turned off (everywhere or in this project). */
  offItems(): CapabilityEntry[] {
    return this.current.filter((e) => e.off);
  }

  /** Whether an item is kept from loading: flagged, or turned off. */
  private stopped(e: CapabilityEntry): boolean {
    return e.status === "flagged" || !!e.off;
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
    const what = `${e.owner === "multifox" ? "" : `${e.owner} `}${e.kind} ${e.name}`;

    if (e.off) {
      return `${what} is turned off in /capabilities${e.off === "project" ? " for this project" : ""} (${e.source})`;
    }

    if (e.verdict?.level === "block") {
      return `${what} ${blocked ? "is blocked" : "was blocked by you but loads anyway (security set to warn)"}: you blocked it in /capabilities (${e.source})`;
    }

    const f = e.findings.find((x) => x.severity === "high") ?? e.findings[0];

    const verb = blocked
      ? "is blocked by the security scan"
      : "was flagged by the security scan but loads anyway (security set to warn)";

    return `${what} ${verb}${f ? `: ${findingLine(f)}` : ""} (${e.source})`;
  }

  private flaggedAt(path: string): CapabilityEntry | undefined {
    const want = resolve(path).toLowerCase();

    return this.current.find(
      (e) => this.stopped(e) && e.owner === "multifox" && resolve(e.source).toLowerCase() === want,
    );
  }

  /** Why a MultiFox tool, script, skill or agent file must not load (undefined when it may). */
  blockedFile(path: string): string | undefined {
    const e = this.flaggedAt(path);

    return e ? CapabilityRegistry.blockReason(e) : undefined;
  }

  /** Why a MultiFox tool, script, skill or agent file is turned off (undefined when it is on). Not a scan matter. */
  offFile(path: string): string | undefined {
    const e = this.flaggedAt(path);

    return e?.off ? CapabilityRegistry.blockReason(e) : undefined;
  }

  /** Why one of MultiFox's MCP servers is turned off (undefined when it is on). Not a scan matter. */
  offServer(name: string, scope: "global" | "project"): string | undefined {
    const e = this.current.find(
      (x) => x.owner === "multifox" && x.kind === "mcp" && x.scope === scope && x.name === name && x.off,
    );

    return e ? CapabilityRegistry.blockReason(e) : undefined;
  }

  /**
   * Why a tool call of an agent on `provider` would use an item the user turned off, or undefined.
   * Asked at every call, so a switch changed while the agent runs applies at once.
   */
  offCall(provider: ItemOwner, toolName: string, input: unknown): string | undefined {
    const e = offEntryFor(this.current, provider, toolName, input);

    return e ? CapabilityRegistry.blockReason(e) : undefined;
  }

  /**
   * Items turned off that an agent on `provider` would otherwise load: that provider's and MultiFox's
   * own (MultiFox's built-in tools only for the models MultiFox runs itself).
   */
  offFor(provider: ItemOwner): CapabilityEntry[] {
    return this.current.filter(
      (e) =>
        e.off &&
        (e.owner === provider || (e.owner === "multifox" && (e.kind !== "builtin" || provider === "multifox"))),
    );
  }

  /** Why one of MultiFox's MCP servers must not start: its launch line or one of its tools is flagged. */
  blockedServer(name: string, scope: "global" | "project"): string | undefined {
    // A single tool turned off does not stop its server: only that tool is left out (offTools).
    const e = this.current.find(
      (x) =>
        x.owner === "multifox" &&
        x.scope === scope &&
        ((x.kind === "mcp" && x.name === name && this.stopped(x)) ||
          (x.kind === "mcp-tool" && x.name.startsWith(`${name}/`) && x.status === "flagged")),
    );

    return e ? CapabilityRegistry.blockReason(e) : undefined;
  }

  /**
   * Why a Claude Code or Copilot agent must not start: one of the items that provider loads by
   * itself is flagged. A project's items count only once it is trusted (Claude loads them then).
   */
  providerBlock(owner: "claude" | "copilot", projectTrusted: boolean): string | undefined {
    // An item turned off is kept out by the provider's own switch, so it does not stop the agent.
    const bad = this.current.filter(
      (e) =>
        e.status === "flagged" &&
        e.owner === owner &&
        (e.scope !== "project" || projectTrusted) &&
        !(e.off && !cannotTurnOff(e)),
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

    const d  = this.decisions();
    const pk = this.projectKey();

    for (const t of tools) {
      const stored   = { name: t.name, description: t.description?.slice(0, 2000), annotations: t.annotations };
      const findings = scanToolDescription(server, stored);
      const id       = `multifox:mcp-tool:${scope}:${server}/${t.name}`;
      const given    = d.verdicts[decisionKey({ id, scope }, pk)];
      const verdict  = given && given.hash === sha(JSON.stringify(stored)) ? given : undefined;

      // A tool turned off is left out (offTools), so it does not stop the server.
      if (offIn(d, id, pk)) {
        continue;
      }

      if (statusFor(findings, verdict, "clean") === "flagged") {
        const f = findings.find((x) => x.severity === "high");

        return f
          ? `MCP server ${server} was not connected: its tool ${t.name} is blocked by the security scan: ${findingLine(f)}`
          : `MCP server ${server} was not connected: you blocked its tool ${t.name} in /capabilities`;
      }
    }

    return undefined;
  }

  /**
   * The tools of one of MultiFox's MCP servers the user turned off: left out of what agents see,
   * while the server and its other tools stay.
   */
  offTools(server: string, scope: "global" | "project" = "global"): string[] {
    const d      = this.decisions();
    const pk     = this.projectKey();
    const prefix = `multifox:mcp-tool:${scope}:${server}/`;
    const ids    = [...Object.keys(d.off), ...Object.keys(d.projects[pk]?.off ?? {})];

    return [...new Set(ids.filter((id) => id.startsWith(prefix)).map((id) => id.slice(prefix.length)))];
  }

  /**
   * The user's verdict on this exact version of an item, after a review; `undefined` goes back to
   * the scan's verdict. Only the TUI calls this: agents have no way to reach it. A package that could
   * not be checked can't be marked safe or warning-only. Kept by hash: any change to the item means
   * a new scan, and the scan's verdict applies again.
   */
  setVerdict(id: string, level: VerdictLevel | undefined): CapabilityEntry | undefined {
    const e = this.current.find((x) => x.id === id);

    if (!e || (level && level !== "block" && needsCheck(e))) {
      return undefined;
    }

    const d   = this.decisions();
    const key = decisionKey(e, this.projectKey());

    if (level) {
      d.verdicts[key] = { level, hash: e.hash, at: Date.now() };
    } else {
      delete d.verdicts[key];
    }

    saveDecisions(this.stateDir(), d);

    const was = e.status;

    if (level) {
      e.verdict = d.verdicts[key];
    } else {
      delete e.verdict;
    }

    // What the scan alone would say, before any verdict.
    const scanOnly = was === "flagged" || was === "allowed" || was === "reviewed" ? "clean" : was;

    e.status = statusFor(e.findings, e.verdict, scanOnly);
    this.record(e, "verdict");

    return e;
  }

  /** Turn an item on, or off everywhere or in this project. Refused for items that can't be turned off alone. */
  setOff(id: string, where: OffWhere | "on"): CapabilityEntry | undefined {
    const e = this.current.find((x) => x.id === id);

    if (!e || (where !== "on" && cannotTurnOff(e))) {
      return undefined;
    }

    const d  = this.decisions();
    const pk = this.projectKey();

    setOffIn(d, e, where, pk);
    saveDecisions(this.stateDir(), d);

    const off = offIn(d, id, pk);

    if (off) {
      e.off = off;
    } else {
      delete e.off;
    }

    this.record(e, off ? "off" : "on");

    return e;
  }

  /** Let a flagged item load with its warnings (the verdict `warn`), for this exact version. */
  allow(id: string): CapabilityEntry | undefined {
    const e = this.current.find((x) => x.id === id);

    return e && isFlagged(e.findings) ? this.setVerdict(id, "warn") : undefined;
  }

  /** Take back an allow: the scan's verdict applies again. */
  revoke(id: string): CapabilityEntry | undefined {
    return this.current.find((x) => x.id === id)?.verdict ? this.setVerdict(id, undefined) : undefined;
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

  /** Write a decision to the store and the log next to it (built-ins: the user's log). */
  private record(e: CapabilityEntry, kind: CapabilityChange["kind"]): void {
    if (e.scope === "builtin") {
      this.write(this.globalFile(), loadStore(this.globalFile()), [{ kind, entry: e }], true);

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
