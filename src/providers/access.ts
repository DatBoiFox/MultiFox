import type { PermissionMode } from "../core/types";
import { isProtectedPath, mentionsProtectedPath, type ProtectedRoots } from "../core/path-guard";
import {
  argsReachOutside,
  SAFE_DEVICES,
  commandReachesOutside,
  commandTouchesReadOnly,
  insideRoots,
  readOnlyRoot,
  patternReachesOutside,
  type WorkRoots,
} from "../core/workspace";
import { deleteReachesOutside, findDeletes, type DeleteCall } from "../core/delete-check";
import { findInstalls, installSummary, nodeBinIn, type InstallCall } from "../core/install-check";
import { insecureInCommand, insecureSummary, insecureUrl, type InsecureHit } from "../core/insecure-url";
import { categoryFor, decide, denyReason, pathFromInput, type ToolCategory } from "./policy";
import type { ProviderContext } from "./provider";

export type Verdict = "allow" | "deny" | "ask";

export interface AccessContext {
  cwd: string;
  permissions: PermissionMode;

  /** Folders agents may not write (MultiFox/Claude/Copilot config, .git); `extra` = added working directories. */
  protectedRoots?: ProtectedRoots;

  /**
   * Names of user-defined tools (YAML shell, scripts): they run code whatever they are called, so a
   * custom `run_tests` or `search` is checked like an unknown tool (every path argument), never by
   * its name.
   */
  customTools?: string[];

  /** Ask before installs, downloads and clones (config `security.askInstalls`; default on). */
  askInstalls?: boolean;

  /** Ask before addresses without https (config `security.askInsecureUrls`; default on). */
  askInsecureUrls?: boolean;
}

/**
 * A shell command that runs MultiFox's own `config` command: it could turn a protection off
 * (`multifox config set security.scan off --global`), so it is asked even in yolo. The same goes for
 * a `capabilities` command: switches and verdicts are the user's alone.
 */
export function changesMultiFoxConfig(command: string): boolean {
  return /\b(?:multifox|mfox)(?:\.cmd|\.js)?\b[^|;&\n]*\b(?:config|capabilities|caps)\b/i.test(
    command.replace(/['"`^\\]/g, ""),
  );
}

/** The category the access checks use: by origin for custom tools (see categoryFor). */
function accessCategory(toolName: string, ctx: Pick<AccessContext, "customTools">): ToolCategory {
  return categoryFor(toolName, { customTools: ctx.customTools });
}

/** The message a model gets when it tries to write in a read-only workspace. */
export function readOnlyMessage(root: string): string {
  return `Denied: ${root} is a read-only workspace. You may read files there but not change them. Ask the user if a change there is needed.`;
}

/** The working folders of a call, as the workspace checks take them. */
function rootsOf(ctx: Pick<AccessContext, "cwd" | "protectedRoots">): WorkRoots & { projectRoot?: string } {
  return {
    cwd:         ctx.cwd,
    extra:       ctx.protectedRoots?.extra,
    readOnly:    ctx.protectedRoots?.readOnly,
    projectRoot: ctx.protectedRoots?.projectRoot,
  };
}

/**
 * Where a call would write into a read-only workspace: the read-only folder for a file tool, the
 * word naming it for a shell command (best effort, see commandTouchesReadOnly). Undefined otherwise.
 */
export function readOnlyReach(
  toolName: string,
  input: unknown,
  ctx: Pick<AccessContext, "cwd" | "protectedRoots" | "customTools">,
  cat: ToolCategory = accessCategory(toolName, ctx),
): { root?: string; word?: string } | undefined {
  if (!ctx.protectedRoots?.readOnly?.length) {
    return undefined;
  }

  const w = rootsOf(ctx);

  if (cat === "edit") {
    const p    = pathFromInput(input);
    const root = p === undefined ? undefined : readOnlyRoot(w, p);

    return root ? { root } : undefined;
  }

  if (cat === "bash") {
    const cmd  = commandOf(input);
    const word = cmd === undefined ? undefined : commandTouchesReadOnly(cmd, w);

    return word ? { word } : undefined;
  }

  return undefined;
}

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
  ctx: Pick<AccessContext, "cwd" | "protectedRoots" | "customTools">,
  cat: ToolCategory = accessCategory(toolName, ctx),
): string | undefined {
  const w = rootsOf(ctx);
  const o = (input ?? {}) as Record<string, unknown>;

  if (cat === "harness" || cat === "web") {
    return undefined;
  }

  if (cat === "bash") {
    const cmd = commandOf(input);

    // A delete also counts when its target only gets outside through a link or a `cd` first, or
    // cannot be known from the text (`rm -rf $X`, `… | xargs rm`).
    const hit = cmd === undefined ? undefined : (commandReachesOutside(cmd, w) ?? deleteReachesOutside(cmd, w));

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
 * The deletes a tool call makes: those in a shell command line, and Copilot write requests whose
 * file edits have no new content (Copilot's way of deleting a file).
 */
export function deletesIn(toolName: string, input: unknown, ctx: Pick<AccessContext, "customTools">): DeleteCall[] {
  const cat   = accessCategory(toolName, ctx);
  const cmd   = commandOf(input);
  const out   = cat === "bash" || (cat === "other" && cmd !== undefined) ? findDeletes(cmd ?? "") : [];
  const edits = (input as { fileEdits?: unknown } | undefined)?.fileEdits;

  if (Array.isArray(edits)) {
    for (const e of edits as Array<{ after?: unknown; before?: { path?: unknown } } | undefined>) {
      if (e && e.after === undefined && typeof e.before?.path === "string") {
        out.push({ verb: "delete", targets: [e.before.path], recursive: false });
      }
    }
  }

  return out;
}

/**
 * The installs, downloads and clones a tool call makes: those in a shell command line (also of a
 * tool of no known kind that takes one). `npx x` counts only when x is not installed in the project.
 */
export function installsIn(
  toolName: string,
  input: unknown,
  ctx: Pick<AccessContext, "cwd" | "customTools">,
  cat: ToolCategory = accessCategory(toolName, ctx),
): InstallCall[] {
  const cmd = commandOf(input);

  if (cmd === undefined || (cat !== "bash" && cat !== "other")) {
    return [];
  }

  return findInstalls(cmd, { localBin: nodeBinIn(ctx.cwd) });
}

/** Every string in a tool's input, nested ones too. */
function stringsOf(v: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 6) {
    return out;
  }

  if (typeof v === "string") {
    out.push(v);
  } else if (Array.isArray(v)) {
    v.forEach((x) => stringsOf(x, out, depth + 1));
  } else if (v && typeof v === "object") {
    Object.values(v).forEach((x) => stringsOf(x, out, depth + 1));
  }

  return out;
}

/**
 * The addresses without https a tool call would reach: a web tool's address, an argument of an MCP
 * or custom tool that is itself such an address, the network commands of a shell command line (and
 * the addresses Copilot lists for it), and options that turn certificate checks off. File tools
 * are not read: a file may mention `http://` without anything being fetched.
 */
export function insecureIn(
  toolName: string,
  input: unknown,
  ctx: Pick<AccessContext, "customTools">,
  cat: ToolCategory = accessCategory(toolName, ctx),
): InsecureHit[] {
  const out: InsecureHit[] = [];
  const cmd                = commandOf(input);

  if (cat === "web" || cat === "other") {
    for (const s of stringsOf(input)) {
      const hit = insecureUrl(s);

      if (hit) {
        out.push(hit);
      }
    }
  }

  if (cmd !== undefined && (cat === "bash" || cat === "other")) {
    out.push(...insecureInCommand(cmd));

    // Copilot lists the addresses a shell command may reach.
    const listed = (input as { possibleUrls?: unknown }).possibleUrls;

    for (const u of Array.isArray(listed) ? listed : []) {
      const url = typeof u === "string" ? u : (u as { url?: unknown } | undefined)?.url;
      const hit = typeof url === "string" ? insecureUrl(url) : undefined;

      if (hit) {
        out.push(hit);
      }
    }
  }

  const seen = new Set<string>();

  return out.filter((h) => !seen.has(h.address) && Boolean(seen.add(h.address)));
}

/**
 * Tighten a policy verdict by where the call reaches, the same way for every provider:
 * - writes to protected paths are refused, whatever the permission level;
 * - anything that reaches outside the working folders (read, write, delete, list, search, a shell
 *   command naming such a path) needs approval every time, even in yolo;
 * - writes into a read-only workspace are refused;
 * - shell commands that mention a protected folder or a read-only workspace need approval, even in yolo;
 * - installs, downloads and clones need approval every time, even in yolo;
 * - so does every address without https (a web tool on an allow list included), and every option
 *   that turns certificate checks off (both unless the user's global config turned that off);
 * - so does a shell command that runs `multifox config`.
 * The verdict is never loosened. `outside`, `install` and `insecure` tell the caller not to offer "always".
 */
export function guardAccess(toolName: string, input: unknown, verdict: Verdict, ctx: AccessContext): Guarded {
  if (verdict === "deny") {
    return { verdict };
  }

  const cat = accessCategory(toolName, ctx);

  if (cat === "edit") {
    const p = pathFromInput(input);

    if (p && ctx.protectedRoots && isProtectedPath(p, ctx.protectedRoots)) {
      return { verdict: "deny", message: PROTECTED_MESSAGE };
    }

    const ro = readOnlyReach(toolName, input, ctx, cat);

    if (ro?.root) {
      return { verdict: "deny", message: readOnlyMessage(ro.root) };
    }
  }

  // A tool of no known kind that takes a command line (Claude's Monitor, a custom tool) gets the
  // shell checks as well as the argument checks.
  const shellLike = cat === "bash" || (cat === "other" && commandOf(input) !== undefined);

  const outside =
    outsideReach(toolName, input, ctx, cat) ??
    (cat === "other" && shellLike ? outsideReach(toolName, input, ctx, "bash") : undefined);

  const installs = shellLike && ctx.askInstalls !== false ? installsIn(toolName, input, ctx, cat) : [];
  const install  = installs.length ? installSummary(installs) : undefined;
  const hits     = ctx.askInsecureUrls === false ? [] : insecureIn(toolName, input, ctx, cat);
  const insecure = hits.length ? insecureSummary(hits) : undefined;

  if (outside !== undefined || install !== undefined || insecure !== undefined) {
    return {
      verdict: "ask",
      ...(outside === undefined ? {} : { outside }),
      ...(install === undefined ? {} : { install }),
      ...(insecure === undefined ? {} : { insecure }),
    };
  }

  if (shellLike) {
    const cmd = commandOf(input);

    if (verdict === "allow" && cmd && (mentionsProtectedPath(cmd) || changesMultiFoxConfig(cmd))) {
      return { verdict: "ask" };
    }

    // A shell can write anywhere: a command naming a read-only workspace is asked, even in yolo.
    if (verdict === "allow" && readOnlyReach(toolName, input, ctx, "bash")) {
      return { verdict: "ask" };
    }
  }

  return { verdict };
}

/** A verdict of `guardAccess`: why it asks, or the message a model gets when it is denied. */
export interface Guarded {
  verdict: Verdict;
  message?: string;

  /** The call reaches outside the working folders: the path or command part that does. */
  outside?: string;

  /** The call installs, downloads or clones: what, in one line. */
  install?: string;

  /** The call reaches an address without https, or turns certificate checks off: which, in one line. */
  insecure?: string;
}

/**
 * The verdict for an agent's tool call: its permission policy, tightened by `guardAccess`. A deny
 * always carries the message to give the model.
 */
export function gate(
  ctx: Pick<ProviderContext, "cwd" | "permissions" | "protectedRoots" | "toolPolicy" | "modeName"> &
    Partial<Pick<ProviderContext, "isOff">>,
  name: string,
  input: unknown,
): Guarded {
  // An item the user turned off in /capabilities: refused in every mode, yolo included.
  const off = ctx.isOff?.(name, input);

  if (off) {
    return { verdict: "deny", message: `Denied: ${off}. Only the user can turn it on again` };
  }

  const guarded = guardAccess(name, input, decide(name, ctx.permissions, ctx.toolPolicy, input), {
    cwd:             ctx.cwd,
    permissions:     ctx.permissions,
    protectedRoots:  ctx.protectedRoots,
    customTools:     ctx.toolPolicy.customTools,
    askInstalls:     ctx.toolPolicy.askInstalls,
    askInsecureUrls: ctx.toolPolicy.askInsecureUrls,
  });

  return guarded.verdict === "deny"
    ? { ...guarded, message: guarded.message ?? denyReason(name, ctx.toolPolicy, ctx.modeName) }
    : guarded;
}

/** What the model is told when another agent holds the lock on a file. */
export const lockedMessage = (holder: string | undefined): string =>
  `File is locked by agent '${holder}'. Message them or pick another file.`;
