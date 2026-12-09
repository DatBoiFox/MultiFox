import type { PermissionMode } from "../core/types";
import { isProtectedPath, mentionsProtectedPath, type ProtectedRoots } from "../core/path-guard";
import {
  argsReachOutside,
  SAFE_DEVICES,
  commandReachesOutside,
  insideRoots,
  patternReachesOutside,
  type WorkRoots,
} from "../core/workspace";
import { categorize, pathFromInput, type ToolCategory } from "./policy";

export type Verdict = "allow" | "deny" | "ask";

export interface AccessContext {
  cwd: string;
  permissions: PermissionMode;

  /** Folders agents may not write (MultiFox/Claude/Copilot config, .git); `extra` = added working directories. */
  protectedRoots?: ProtectedRoots;
}

/** Tell the user, and the model, why a call outside the working folders needs approval each time. */
export const OUTSIDE_NOTE = "outside the working folders: asked every time";

/** The message a model gets when it tries to write a protected path. */
export const PROTECTED_MESSAGE =
  "Denied: agents may not change MultiFox, Claude or Copilot configuration or .git/ (tools, hooks, settings). Ask the user to make this change themselves.";

/** The command line of a shell tool call (BYOM, Claude Bash, Copilot shell requests). */
export function commandOf(input: unknown): string | undefined {
  if (!input || typeof input !== "object") {
    return undefined;
  }

  const o = input as Record<string, unknown>;

  for (const k of ["command", "fullCommandText", "cmd", "script"]) {
    if (typeof o[k] === "string") {
      return o[k] as string;
    }
  }

  return undefined;
}

/**
 * Where a tool call reaches outside the agent's working folders (its cwd plus the directories the
 * user added), or undefined when it stays inside. Reads, writes, deletes, listings, searches,
 * shell commands and the path-like arguments of unknown tools (MCP, custom) all count.
 */
export function outsideReach(
  toolName: string,
  input: unknown,
  ctx: Pick<AccessContext, "cwd" | "protectedRoots">,
  cat: ToolCategory = categorize(toolName),
): string | undefined {
  const w: WorkRoots = { cwd: ctx.cwd, extra: ctx.protectedRoots?.extra };
  const o            = (input ?? {}) as Record<string, unknown>;

  if (cat === "harness" || cat === "web") {
    return undefined;
  }

  if (cat === "bash") {
    const cmd = commandOf(input);
    const hit = cmd === undefined ? undefined : commandReachesOutside(cmd, w);

    if (hit) {
      return hit;
    }

    // Copilot lists the paths a command may touch.
    const listed = Array.isArray(o.possiblePaths) ? o.possiblePaths.filter((p) => typeof p === "string") : [];

    return (listed as string[]).find((p) => !SAFE_DEVICES.has(p.toLowerCase()) && !insideRoots(w, p));
  }

  if (cat === "read" || cat === "edit") {
    const p = pathFromInput(input);

    if (p !== undefined && !insideRoots(w, p)) {
      return p;
    }

    // Glob tools take a path pattern; grep tools take a regex, which is not a path.
    if (typeof o.pattern === "string" && cat === "read" && /glob/i.test(toolName)) {
      if (patternReachesOutside(o.pattern, p, w)) {
        return o.pattern;
      }
    }

    return cat === "edit" ? argsReachOutside(input, w) : undefined;
  }

  return argsReachOutside(input, w);
}

/**
 * Tighten a policy verdict by where the call reaches, the same way for every provider:
 * - writes to protected paths are refused, whatever the permission level;
 * - anything that reaches outside the working folders (read, write, delete, list, search, a shell
 *   command naming such a path) needs approval every time, even in yolo;
 * - shell commands that mention a protected folder need approval, even in yolo.
 * The verdict is never loosened. `outside` tells the caller not to offer "always".
 */
export function guardAccess(
  toolName: string,
  input: unknown,
  verdict: Verdict,
  ctx: AccessContext,
): { verdict: Verdict; message?: string; outside?: string } {
  if (verdict === "deny") {
    return { verdict };
  }

  const cat = categorize(toolName);

  if (cat === "edit") {
    const p = pathFromInput(input);

    if (p && ctx.protectedRoots && isProtectedPath(p, ctx.protectedRoots)) {
      return { verdict: "deny", message: PROTECTED_MESSAGE };
    }
  }

  const outside = outsideReach(toolName, input, ctx, cat);

  if (outside !== undefined) {
    return { verdict: "ask", outside };
  }

  if (cat === "bash") {
    const cmd = commandOf(input);

    if (verdict === "allow" && cmd && mentionsProtectedPath(cmd)) {
      return { verdict: "ask" };
    }
  }

  return { verdict };
}
