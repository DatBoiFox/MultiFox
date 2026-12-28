import { fromMsys } from "../core/path-guard";
import type { PermissionMode } from "../core/types";

export type ToolCategory = "read" | "edit" | "bash" | "web" | "harness" | "other";

/** Permission levels from strictest to loosest. */
export const PERMISSION_RANK: Record<PermissionMode, number> = { ask: 0, "auto-edits": 1, yolo: 2 };

/** The stricter of the given levels (undefined entries are ignored; an unknown one counts as "ask"). */
export function minPermission(...levels: Array<PermissionMode | undefined>): PermissionMode {
  const set = levels
    .filter((l): l is PermissionMode => l !== undefined)
    .map((l) => (Object.hasOwn(PERMISSION_RANK, l) ? l : "ask"));

  if (!set.length) {
    return "ask";
  }

  return set.reduce((a, b) => (PERMISSION_RANK[b] < PERMISSION_RANK[a] ? b : a));
}

/** A tool name in lower case, without the prefix of MultiFox's own MCP server. */
const bareName = (toolName: string) => toolName.toLowerCase().replace(/^mcp__multifox__/, "");

/** Map provider-specific tool names onto a small set of categories. */
export function categorize(toolName: string): ToolCategory {
  const n = bareName(toolName);

  if (HARNESS_TOOLS.has(n)) {
    return "harness";
  }

  // Web calls can carry anything the agent has read to any host, so they are not plain reads.
  if (WEB_CATEGORY.test(n)) {
    return "web";
  }

  if (/^(read|view|glob|grep|ls|list_dir|list_files|search|find|notebookread|todowrite|read_file)$/.test(n)) {
    return "read";
  }

  if (/^(write|edit|multiedit|create|str_replace|apply_patch|notebookedit|write_file|edit_file)/.test(n)) {
    return "edit";
  }

  if (/^(bash|shell|powershell|run|exec|terminal|run_command)/.test(n)) {
    return "bash";
  }

  return "other";
}

export const HARNESS_TOOLS = new Set([
  "send_message",
  "read_inbox",
  "list_agents",
  "delegate_task",
  "spawn_agent",
  "wait_for_agent",
  "list_tasks",
  "create_task",
  "claim_task",
  "complete_task",
  "report_progress",
  "context_reset",
  "recall",
  "memory_read",
  "memory_write",
  "mcp_load_tools",
  "lock_file",
  "unlock_file",

  // Reads MultiFox's own bundled docs: nothing in the project or outside it.
  "multifox_docs",
]);

/** Friendly names in policy lists (modes use them) and the categories they stand for. */
const CATEGORY_ALIASES: Record<string, ToolCategory> = { shell: "bash", write: "edit" };
const WEB_TOOL = /^(webfetch|websearch|web_fetch|web_search|fetch|browse)/;
const WEB_CATEGORY = /^(webfetch|websearch|web_fetch|web_search)$/;

function matches(list: string[] | undefined, toolName: string, cat: ToolCategory): boolean {
  if (!list?.length) {
    return false;
  }

  const n = bareName(toolName);

  return list.some((p) => {
    const q = p.toLowerCase();

    if (q === "web") {
      return WEB_TOOL.test(n);
    }

    return q === n || q === cat || CATEGORY_ALIASES[q] === cat || (q.endsWith("*") && n.startsWith(q.slice(0, -1)));
  });
}

export interface ToolPolicy {
  allow?: string[];
  deny?: string[];

  /** Mode restriction: tools outside this list are denied, but those inside still follow the permission level. */
  only?: string[];

  /** Mode restriction: edits are only allowed on paths matching this regex. */
  editFiles?: string;

  /** Hosts (and their subdomains) web tools may reach without asking (config `web.allowDomains`). */
  allowDomains?: string[];

  /**
   * Names of user-defined tools (YAML shell, scripts). They count as "other" whatever they are
   * called: a custom `search` or `create_report` runs arbitrary code, so it is never auto-allowed.
   */
  customTools?: string[];

  /** The agent's working directory, for matching `editFiles` against a relative path. */
  cwd?: string;

  /** Ask before installs, downloads and clones (config `security.askInstalls`, global only; default on). */
  askInstalls?: boolean;

  /** Ask before addresses without https (config `security.askInsecureUrls`, global only; default on). */
  askInsecureUrls?: boolean;

  /**
   * Restrictions of the agents that spawned this one (parent first). A helper can never use a tool
   * its parent could not: each layer's deny list applies, and so does its allow / only list.
   */
  inherited?: ToolLayer[];
}

/** The tool lists of one ancestor agent (see ToolPolicy.inherited). */
export interface ToolLayer {
  allow?: string[];
  deny?: string[];
  only?: string[];
}

/** The category used for decisions: custom tools are always "other" (by origin, not by name). */
export function categoryFor(toolName: string, policy: Pick<ToolPolicy, "customTools">): ToolCategory {
  if (policy.customTools?.length) {
    const n = bareName(toolName);

    // A collision with a provider's own tool (custom `read` vs Claude's `Read`) only makes that tool stricter.
    if (policy.customTools.some((c) => c.toLowerCase() === n)) {
      return "other";
    }
  }

  return categorize(toolName);
}

/**
 * The path an `editFiles` regex is matched against: relative to the working directory, with `/`.
 * Undefined (= refused) when the path climbs out with `..` or lies outside the working directory.
 */
export function editPathForMatch(path: string, cwd?: string): string | undefined {
  const slashed = fromMsys(path).replace(/\\/g, "/");

  if (slashed.split("/").includes("..") || slashed.trimStart().startsWith("~")) {
    return undefined;
  }

  if (!cwd) {
    return slashed;
  }

  const isAbs = /^([A-Za-z]:)?\//.test(slashed);

  if (!isAbs) {
    return slashed.replace(/^(\.\/)+/, "");
  }

  const base = cwd.replace(/\\/g, "/").replace(/\/+$/, "");

  const same =
    process.platform === "win32"
      ? slashed.toLowerCase().startsWith(`${base.toLowerCase()}/`)
      : slashed.startsWith(`${base}/`);

  return same ? slashed.slice(base.length + 1) : undefined;
}

/** The host a web call goes to, when the input names a URL. */
export function urlHost(input: unknown): string | undefined {
  if (!input || typeof input !== "object") {
    return undefined;
  }

  const url = (input as Record<string, unknown>).url;

  if (typeof url !== "string") {
    return undefined;
  }

  try {
    const u = new URL(url);

    return u.protocol === "https:" || u.protocol === "http:" ? u.hostname.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

function domainAllowed(input: unknown, domains: string[] | undefined): boolean {
  const host = urlHost(input);

  if (!host || !domains?.length) {
    return false;
  }

  return domains.some((d) => {
    const want = d.toLowerCase().replace(/^\*?\./, "");

    return host === want || host.endsWith(`.${want}`);
  });
}

/**
 * Decide what to do with a tool call: allow, deny, or ask the user.
 * deny list > allow list > permission mode defaults. An allow list (agent `tools` or mode) only
 * restricts which tools exist: the ones on it still follow the permission level, so listing
 * `bash` never skips the approval an `ask` agent (or one capped by its parent) would need. `input` is the tool's arguments
 * (needed for the `editFiles` restriction of a mode).
 */
export function decide(
  toolName: string,
  mode: PermissionMode,
  policy: ToolPolicy,
  input?: unknown,
): "allow" | "deny" | "ask" {
  const cat = categoryFor(toolName, policy);

  if (matches(policy.deny, toolName, cat)) {
    return "deny";
  }

  for (const layer of policy.inherited ?? []) {
    if (matches(layer.deny, toolName, cat)) {
      return "deny";
    }

    if (cat === "harness") {
      continue;
    }

    for (const list of [layer.allow, layer.only]) {
      if (list?.length && !matches(list, toolName, cat)) {
        return "deny";
      }
    }
  }

  if (cat === "harness") {
    return "allow";
  }

  if (policy.only?.length && !matches(policy.only, toolName, cat)) {
    return "deny";
  }

  if (cat === "edit" && policy.editFiles) {
    const raw = pathFromInput(input);

    // A write whose target is unknown, climbs out with `..` or is outside the working directory
    // cannot be shown to match, so it is refused.
    const p = raw === undefined ? undefined : editPathForMatch(raw, policy.cwd);

    if (p === undefined || !safeRegex(policy.editFiles).test(p)) {
      return "deny";
    }
  }

  if (policy.allow?.length && !matches(policy.allow, toolName, cat)) {
    // An explicit allow list means everything else is denied.
    return "deny";
  }

  if (cat === "web" && domainAllowed(input, policy.allowDomains)) {
    return "allow";
  }

  if (mode === "yolo") {
    return "allow";
  }

  if (cat === "read") {
    return "allow";
  }

  if (cat === "edit" && mode === "auto-edits") {
    return "allow";
  }

  return "ask";
}

function safeRegex(src: string): RegExp {
  try {
    return new RegExp(src);
  } catch {
    return /(?!)/; // never matches: an invalid pattern allows nothing
  }
}

/** Why a call was denied, for the message the model sees. */
export function denyReason(toolName: string, policy: ToolPolicy, modeName?: string): string {
  if (modeName && (policy.only?.length || policy.editFiles || policy.deny?.length)) {
    const cat = categoryFor(toolName, policy);

    if (cat === "edit" && policy.editFiles && !matches(policy.deny, toolName, cat)) {
      return `Denied: ${modeName} mode only allows edits to files matching ${policy.editFiles}`;
    }

    return `Denied: ${toolName} is not available in ${modeName} mode`;
  }

  return "Denied by MultiFox tool policy";
}

/** Find a file path argument in a tool input, for lock checks. */
export function pathFromInput(input: unknown): string | undefined {
  if (!input || typeof input !== "object") {
    return undefined;
  }

  const o = input as Record<string, unknown>;

  for (const k of ["file_path", "path", "filePath", "filename", "fileName", "notebook_path", "target"]) {
    if (typeof o[k] === "string") {
      return o[k] as string;
    }
  }

  return undefined;
}
