import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { MultiFoxPaths } from "../config/paths";
import type { McpServerDef } from "../config/schema";
import { projectTrusted } from "../config/trust";
import { BUILTIN_SKILLS } from "./builtin-skills";
import {
  capsOf,
  dedupe,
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
import { allSkillDefs } from "./skills";
import { allToolDefs } from "./tools";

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
}

/** What changed since the last scan, as the log writes it. */
export interface CapabilityChange {
  kind: "new" | "changed" | "removed";
  entry: CapabilityEntry;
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
type Found = Omit<CapabilityEntry, "id" | "caps" | "scannedAt" | "status"> & { status?: ItemStatus };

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
function scriptFiles(file: string): Array<{ name: string; text: string }> {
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
  }));
}

function multifoxTools(paths: MultiFoxPaths, trusted: boolean): Found[] {
  return allToolDefs(paths).map((t) => {
    const project = t.scope === "project";

    if (t.kind === "shell") {
      const text = readText(t.file) ?? "";

      return {
        kind:    "tool" as const,
        owner:   "multifox" as const,
        scope:   t.scope,
        name:    t.name,
        source:  t.file,
        reasons: dedupe([{ cap: "shell", why: "runs a command" }, ...scanShellText(t.command ?? "", basename(t.file))]),
        hash:    sha(text),
        trusted: !project || trusted,
      };
    }

    const files = scriptFiles(t.file);

    return {
      kind:    "script" as const,
      owner:   "multifox" as const,
      scope:   t.scope,
      name:    t.name,
      source:  t.file,
      reasons: scanFiles(files),
      hash:    sha(files.map((f) => `${f.name}\n${f.text}`).join("\n")),
      trusted: !project || trusted,
    };
  });
}

/** A folder item (a skill, a plugin): every scannable file in it. */
function folderItem(dir: string, base: Pick<Found, "kind" | "owner" | "scope" | "name" | "trusted">): Found {
  const { files, truncated } = readFolder(dir);

  return {
    ...base,
    source:  dir,
    reasons: scanFiles(files),
    hash:    sha(files.map((f) => `${f.name}\n${f.text}`).join("\n")),
    ...(truncated ? { note: "a large item: only part of it was read" } : {}),
  };
}

function multifoxSkills(paths: MultiFoxPaths, trusted: boolean): Found[] {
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
      folderItem(s.dir, {
        kind:    "skill",
        owner:   "multifox",
        scope:   s.scope === "project" ? "project" : "global",
        name:    s.name,
        trusted: s.scope !== "project" || trusted,
      }),
    ),
  ];
}

/** Markdown files in a folder (agents, commands), each its own item. */
function markdownItems(
  dir: string,
  base: Pick<Found, "kind" | "owner" | "scope" | "trusted">,
  depth = 0,
  prefix = "",
): Found[] {
  const out: Found[] = [];

  for (const e of listDir(dir)) {
    const full = join(dir, e);

    if (isDir(full)) {
      if (depth < 3) {
        out.push(...markdownItems(full, base, depth + 1, `${prefix}${e}/`));
      }

      continue;
    }

    if (!/\.(md|ya?ml)$/i.test(e)) {
      continue;
    }

    const text = readText(full) ?? "";

    out.push({
      ...base,
      name:    `${prefix}${e.replace(/\.(md|ya?ml)$/i, "")}`,
      source:  full,
      reasons: scanFile(e.replace(/\.ya?ml$/i, ".md"), text),
      hash:    sha(text),
    });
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

  if ("command" in def) {
    const label = programLabel(def.command, def.args);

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
  }

  return {
    kind: "mcp",
    ...base,
    name,
    source,
    reasons,
    hash: mcpDefHash(def),
  };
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

/** `hooks` in a Claude settings file: one item per hook command, with the script it runs if any. */
function hookItems(file: string, base: Pick<Found, "owner" | "scope" | "trusted">): Found[] {
  const raw          = readJsonFile(file) as { hooks?: Record<string, unknown> } | undefined;
  const out: Found[] = [];

  if (!raw?.hooks || typeof raw.hooks !== "object") {
    return out;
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

        // A hook that runs a script file: what the script does counts too.
        for (const m of h.command.matchAll(/["']?([^\s"']+\.(?:js|mjs|cjs|ts|py|sh|ps1))["']?/g)) {
          const script = isAbsolute(m[1]!) ? m[1]! : resolve(dirname(file), m[1]!);
          const text   = readText(script);

          if (text !== undefined) {
            reasons.push(...scanFile(basename(script), text));
            hashText += `\n${text}`;
          }
        }

        out.push({
          kind: "hook",
          ...base,
          name:    `${event}${g.matcher ? `:${g.matcher}` : ""}#${i + 1}`,
          source:  file,
          reasons: dedupe(reasons),
          hash:    sha(hashText),
        });
      }
    }
  }

  return out;
}

/** Plugins Claude Code has installed (`plugins/installed_plugins.json`), each a folder. */
function claudePlugins(claudeHome: string): Found[] {
  const raw = readJsonFile(join(claudeHome, "plugins", "installed_plugins.json")) as
    { plugins?: Record<string, unknown> } | undefined;

  const out: Found[] = [];

  for (const [name, v] of Object.entries(raw?.plugins ?? {})) {
    const installs = (Array.isArray(v) ? v : [v]) as Array<{ installPath?: string }>;

    for (const inst of installs) {
      if (inst?.installPath && isDir(inst.installPath)) {
        out.push(
          folderItem(inst.installPath, { kind: "plugin", owner: "claude", scope: "global", name, trusted: true }),
        );

        break;
      }
    }
  }

  return out;
}

/** Skill folders under `dir` (each with a SKILL.md). */
function skillFolders(dir: string, base: Pick<Found, "owner" | "scope" | "trusted">): Found[] {
  return listDir(dir)
    .filter((e) => existsSync(join(dir, e, "SKILL.md")))
    .map((e) => folderItem(join(dir, e), { kind: "skill", ...base, name: e }));
}

export interface ScanOptions {
  /** The user's home (where ~/.claude and ~/.copilot are). Tests pass their own. */
  home?: string;
}

/** Everything there is to know about, read from disk now. MCP tools come from the stored lists. */
function inventory(
  paths: MultiFoxPaths,
  o: ScanOptions,
): { found: Found[]; servers: Map<string, ServerSource & { def: McpServerDef; id: string }> } {
  const home           = o.home ?? homedir();
  const trusted        = projectTrusted(paths);
  const root           = paths.projectRoot;
  const found: Found[] = [...builtinEntries(), ...multifoxTools(paths, trusted), ...multifoxSkills(paths, trusted)];
  const servers        = new Map<string, ServerSource & { def: McpServerDef; id: string }>();

  for (const [scope, dir] of [
    ["global", paths.global.agents],
    ["project", paths.project.agents],
  ] as const) {
    found.push(
      ...markdownItems(dir, { kind: "agent", owner: "multifox", scope, trusted: scope === "global" || trusted }),
    );
  }

  const mcpSources: ServerSource[] = [
    { owner: "multifox", scope: "global", file: paths.global.mcp, trusted: true },
    { owner: "multifox", scope: "project", file: paths.project.mcp, trusted },
    { owner: "claude", scope: "global", file: join(home, ".claude.json"), trusted: true },
    { owner: "claude", scope: "project", file: join(root, ".mcp.json"), trusted },
    { owner: "copilot", scope: "global", file: join(home, ".copilot", "mcp-config.json"), trusted: true },
  ];

  for (const src of mcpSources) {
    for (const [name, def] of Object.entries(mcpServersIn(src.file))) {
      const item = mcpServerItem(name, def, src, src.file);

      found.push(item);
      servers.set(entryId(item), { ...src, def, id: entryId(item) });
    }
  }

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
      found.push(folderItem(join(dir, e), { kind: "plugin", ...copilot, name: e }));
    }
  }

  return { found, servers };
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

/** One log line: when, what happened, what it is, what it can do and why. */
export function logLine(change: CapabilityChange, now = new Date()): string {
  const e    = change.entry;
  const what = `${e.owner} ${e.kind} ${e.name} (${e.scope}${e.trusted ? "" : ", not trusted"})`;
  const caps = change.kind === "removed" ? "" : `: ${e.caps.length ? e.caps.join(", ") : "nothing found"}`;
  const why  = change.kind === "removed" ? "" : e.reasons.length ? ` (${e.reasons.map((r) => r.why).join("; ")})` : "";
  const note = e.note ? ` [${e.note}]` : "";

  return `${now.toISOString()} ${change.kind} ${what}${caps}${why}${note}`;
}

export class CapabilityRegistry {
  private current: CapabilityEntry[] = [];
  private running?: Promise<CapabilityChange[]>;

  constructor(
    private readonly getPaths: () => MultiFoxPaths,
    private readonly opts: ScanOptions = {},
  ) {}

  private get paths(): MultiFoxPaths {
    return this.getPaths();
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
    const mcp = /^mcp__(.+?)__(.+)$/.exec(toolName);

    if (mcp) {
      return this.current.find((e) => e.kind === "mcp-tool" && e.name === `${mcp[1]}/${mcp[2]}`);
    }

    return (
      this.current.find((e) => (e.kind === "tool" || e.kind === "script") && e.name === toolName) ??
      this.current.find((e) => e.kind === "builtin" && e.name === toolName)
    );
  }

  /**
   * Read everything again, compare with what was stored, write the changes to the log. A scan
   * already under way is shared, not run twice.
   */
  refresh(): Promise<CapabilityChange[]> {
    this.running ??= Promise.resolve()
      .then(() => this.scanNow())
      .finally(() => {
        this.running = undefined;
      });

    return this.running;
  }

  private scanNow(): CapabilityChange[] {
    const { found, servers } = inventory(this.paths, this.opts);
    const stores             = new Map<string, StoreFile>();

    const store = (file: string) => {
      if (!stores.has(file)) {
        stores.set(file, loadStore(file));
      }

      return stores.get(file)!;
    };

    const now                         = Date.now();
    const changes: CapabilityChange[] = [];
    const next: CapabilityEntry[]     = [];

    const keep = (f: Found): void => {
      const id   = entryId(f);
      const caps = capsOf(f.reasons);

      const entry: CapabilityEntry = {
        ...f,
        id,
        caps,
        scannedAt: now,
        status:    f.status ?? (f.trusted || f.kind !== "mcp-tool" ? "clean" : "not-scanned"),
      };

      if (f.scope === "builtin") {
        next.push(entry);

        return;
      }

      const s    = store(this.fileFor(f.scope));
      const prev = s.items[id];

      if (prev && prev.hash === entry.hash && prev.trusted === entry.trusted) {
        next.push({
          ...entry,
          scannedAt: prev.scannedAt,
          status:    prev.status === "allowed" ? "allowed" : entry.status,
        });

        return;
      }

      if (!prev) {
        changes.push({ kind: "new", entry });
      } else if (prev.caps.join() !== caps.join() || prev.trusted !== entry.trusted) {
        changes.push({ kind: "changed", entry });
      }

      s.items[id] = entry;
      next.push(entry);
    };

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
          server.status = "not-scanned";

          server.note = !src.trusted
            ? "project not trusted: its tools are not listed"
            : cache?.error && fresh
              ? `its tools could not be listed: ${cache.error}`
              : "its tools are listed when it is first used, or with a rescan";
        }

        continue;
      }

      for (const t of cache.tools) {
        keep({
          kind:    "mcp-tool",
          owner:   src.owner,
          scope:   src.scope,
          name:    `${name}/${t.name}`,
          source:  `${name} (${src.file})`,
          reasons: scanMcpTool(t),
          hash:    sha(JSON.stringify(t)),
          trusted: src.trusted,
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

    return changes;
  }

  /**
   * Save a store and append its changes to the log next to it. Nothing is written when nothing
   * changed, nor in a folder that is not a MultiFox project yet (no `.multifox/`).
   */
  private write(file: string, s: StoreFile, changes: CapabilityChange[]): void {
    if (file === this.projectFile() && !existsSync(this.paths.project.root)) {
      return;
    }

    if (!changes.length && existsSync(file)) {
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
   * The MCP servers whose tools are not known for their current definition: trusted ones only
   * (an untrusted project's servers are never started).
   */
  unlistedServers(): Array<{ name: string; def: McpServerDef; owner: ItemOwner; scope: "global" | "project" }> {
    const { servers } = inventory(this.paths, this.opts);
    const out: Array<{ name: string; def: McpServerDef; owner: ItemOwner; scope: "global" | "project" }> = [];

    for (const [id, src] of servers) {
      const cache = loadStore(this.fileFor(src.scope)).mcp[id];

      if (
        src.trusted &&
        !(src.def as { disabled?: boolean }).disabled &&
        (!cache || cache.defHash !== mcpDefHash(src.def))
      ) {
        out.push({ name: id.split(":").slice(3).join(":"), def: src.def, owner: src.owner, scope: src.scope });
      }
    }

    return out;
  }

  /**
   * List the tools of every server not listed yet (in the background, at start and after a
   * change). `list` starts one server and lists its tools; it is given by the caller so this file
   * does not start programs itself.
   */
  async scanMcp(list: (def: McpServerDef) => Promise<McpToolInfo[]>): Promise<void> {
    for (const s of this.unlistedServers()) {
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
