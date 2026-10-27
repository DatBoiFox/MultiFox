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
  "wait_for_agent",
  "list_tasks",
  "create_task",
  "claim_task",
  "complete_task",
  "report_progress",
  "lock_file",
  "unlock_file",
]);

function matches(list: string[] | undefined, toolName: string, cat: ToolCategory): boolean {
  if (!list?.length) {
    return false;
  }

  const n = toolName.toLowerCase();

  return list.some((p) => {
    const q = p.toLowerCase();

    return q === n || q === cat || (q.endsWith("*") && n.startsWith(q.slice(0, -1)));
  });
}

/**
 * Decide what to do with a tool call: allow, deny, or ask the user.
 * deny list > allow list > permission mode defaults.
 */
export function decide(
  toolName: string,
  mode: PermissionMode,
  policy: { allow?: string[]; deny?: string[] },
): "allow" | "deny" | "ask" {
  const cat = categorize(toolName);

  if (matches(policy.deny, toolName, cat)) {
    return "deny";
  }

  if (cat === "harness") {
    return "allow";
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
