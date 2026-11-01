import type { PermissionMode } from "../core/types";

export type ToolCategory = "read" | "edit" | "bash" | "harness" | "other";

/** Map provider-specific tool names onto a small set of categories. */
export function categorize(toolName: string): ToolCategory {
  const n = toolName.toLowerCase().replace(/^mcp__multifox__/, "");

  if (HARNESS_TOOLS.has(n)) {
    return "harness";
  }

  if (
    /^(read|view|glob|grep|ls|list_dir|list_files|search|find|notebookread|webfetch|websearch|todowrite|read_file)$/.test(
      n,
    )
  ) {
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
]);

/** Friendly names in policy lists (modes use them) and the categories they stand for. */
const CATEGORY_ALIASES: Record<string, ToolCategory> = { shell: "bash", write: "edit" };
const WEB_TOOL = /^(webfetch|websearch|web_fetch|web_search|fetch|browse)/;

function matches(list: string[] | undefined, toolName: string, cat: ToolCategory): boolean {
  if (!list?.length) {
    return false;
  }

  const n = toolName.toLowerCase().replace(/^mcp__multifox__/, "");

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
}

/**
 * Decide what to do with a tool call: allow, deny, or ask the user.
 * deny list > allow list > permission mode defaults. `input` is the tool's arguments
 * (needed for the `editFiles` restriction of a mode).
 */
export function decide(
  toolName: string,
  mode: PermissionMode,
  policy: ToolPolicy,
  input?: unknown,
): "allow" | "deny" | "ask" {
  const cat = categorize(toolName);

  if (matches(policy.deny, toolName, cat)) {
    return "deny";
  }

  if (cat === "harness") {
    return "allow";
  }

  if (policy.only?.length && !matches(policy.only, toolName, cat)) {
    return "deny";
  }

  if (cat === "edit" && policy.editFiles) {
    const p = pathFromInput(input);

    // A write whose target is unknown cannot be shown to match, so it is refused.
    if (!p || !safeRegex(policy.editFiles).test(p.replace(/\\/g, "/"))) {
      return "deny";
    }
  }

  if (policy.allow?.length && !matches(policy.allow, toolName, cat)) {
    // An explicit allow list means everything else is denied.
    return "deny";
  }

  if (matches(policy.allow, toolName, cat)) {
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
    const cat = categorize(toolName);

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

  for (const k of ["file_path", "path", "filePath", "filename", "notebook_path", "target"]) {
    if (typeof o[k] === "string") {
      return o[k] as string;
    }
  }

  return undefined;
}
