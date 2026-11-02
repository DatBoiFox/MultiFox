import { isAbsolute } from "node:path";
import type { PermissionMode } from "../core/types";
import {
  isInside,
  isProtectedPath,
  isUncOrDevicePath,
  mentionsProtectedPath,
  type ProtectedRoots,
} from "../core/path-guard";
import { categorize, pathFromInput } from "./policy";

export type Verdict = "allow" | "deny" | "ask";

export interface AccessContext {
  cwd: string;
  permissions: PermissionMode;

  /** Folders agents may not write (MultiFox/Claude/Copilot config, .git). */
  protectedRoots?: ProtectedRoots;
}

/** The message a model gets when it tries to write a protected path. */
export const PROTECTED_MESSAGE =
  "Denied: agents may not change MultiFox, Claude or Copilot configuration or .git/ (tools, hooks, settings). Ask the user to make this change themselves.";

/** A glob pattern that reaches outside the folder it runs in. */
function patternOutside(pattern: unknown): boolean {
  if (typeof pattern !== "string") {
    return false;
  }

  // Any `..` counts (braces, classes, odd separators): cheaper to ask than to parse every glob dialect.
  return isAbsolute(pattern) || isUncOrDevicePath(pattern) || pattern.includes("..") || /^~/.test(pattern);
}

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
 * Tighten a policy verdict by where the call reaches, the same way for every provider:
 * - writes to protected paths are refused, whatever the permission level;
 * - reads and writes outside the workspace need approval (unless yolo);
 * - shell commands that mention a protected folder need approval, even in yolo.
 * The verdict is never loosened.
 */
export function guardAccess(
  toolName: string,
  input: unknown,
  verdict: Verdict,
  ctx: AccessContext,
): { verdict: Verdict; message?: string } {
  if (verdict === "deny") {
    return { verdict };
  }

  const cat = categorize(toolName);

  if (cat === "edit") {
    const p = pathFromInput(input);

    if (p && ctx.protectedRoots && isProtectedPath(p, ctx.protectedRoots)) {
      return { verdict: "deny", message: PROTECTED_MESSAGE };
    }

    if (verdict === "allow" && ctx.permissions !== "yolo" && p && !isInside(ctx.cwd, p)) {
      return { verdict: "ask" };
    }

    return { verdict };
  }

  if (cat === "read") {
    if (verdict !== "allow" || ctx.permissions === "yolo") {
      return { verdict };
    }

    const p = pathFromInput(input);
    const o = (input ?? {}) as Record<string, unknown>;

    if ((p && !isInside(ctx.cwd, p)) || patternOutside(o.pattern)) {
      return { verdict: "ask" };
    }

    return { verdict };
  }

  if (cat === "bash") {
    const cmd = commandOf(input);

    if (verdict === "allow" && cmd && mentionsProtectedPath(cmd)) {
      return { verdict: "ask" };
    }
  }

  return { verdict };
}
