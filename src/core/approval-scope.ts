import { dirname, isAbsolute, relative, resolve } from "node:path";
import { categoryFor, pathFromInput, urlHost, type ToolPolicy } from "../providers/policy";
import { commandOf } from "../providers/access";
import { isInside, mentionsProtectedPath } from "./path-guard";

/**
 * What an "always" answer to an approval covers for the rest of the session. It is narrower than
 * the tool name, so approving `git status` once does not approve every shell command:
 * - shell: the command's first word, or its first two for tools with subcommands (`git status`,
 *   `npm test`). Command lines with operators, redirection or substitution are never covered.
 * - edits: the folder of the approved file and everything under it.
 * - web: the host.
 * - anything else: the tool name.
 * Scopes are kept per agent (agent-manager.ts), so they never apply to another agent.
 */
export interface ApprovalScope {
  kind: "bash" | "edit" | "web" | "tool";
  value: string;

  /** For the approval prompt: "always `git status …`". */
  label: string;
}

/** Commands whose second word picks what they do. */
const SUBCOMMAND_TOOLS = new Set([
  "git",
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "bun",
  "deno",
  "cargo",
  "go",
  "dotnet",
  "docker",
  "kubectl",
  "pip",
  "pip3",
  "uv",
  "poetry",
  "gh",
  "make",
  "mvn",
  "gradle",
  "terraform",
  "helm",
]);

/** Shell syntax that chains, redirects or substitutes: a prefix says nothing about such a line. */
const SHELL_SYNTAX = /[;&|`$<>(){}\r\n]/;

function commandPrefix(command: string): string | undefined {
  const cmd = command.trim();

  if (!cmd || SHELL_SYNTAX.test(cmd) || mentionsProtectedPath(cmd)) {
    return undefined;
  }

  const words = cmd.split(/\s+/);
  const first = words[0]!;

  // `NODE_ENV=test npm test`: an "always" would cover `NODE_ENV=test <anything>`.
  if (/^["']/.test(first) || first.includes("=")) {
    return undefined;
  }

  const base = first
    .replace(/^.*[\\/]/, "")
    .replace(/\.(exe|cmd|bat)$/i, "")
    .toLowerCase();

  if (!SUBCOMMAND_TOOLS.has(base)) {
    return first;
  }

  // `git --version` or `git -C x …` says nothing about which git command comes later: no "always".
  if (words[1]?.startsWith("-")) {
    return undefined;
  }

  return words[1] ? `${first} ${words[1]}` : first;
}

/** The scope an "always" would grant for this call; undefined when it cannot be narrowed safely. */
export function approvalScope(
  toolName: string,
  input: unknown,
  cwd: string,
  policy: Pick<ToolPolicy, "customTools"> = {},
  extra: string[] = [],
): ApprovalScope | undefined {
  const cat = categoryFor(toolName, policy);

  if (cat === "bash") {
    const cmd    = commandOf(input);
    const prefix = cmd === undefined ? undefined : commandPrefix(cmd);

    return prefix ? { kind: "bash", value: `${toolName}\0${prefix}`, label: `\`${prefix} …\`` } : undefined;
  }

  if (cat === "edit") {
    const p = pathFromInput(input);

    if (!p) {
      return undefined;
    }

    const full = isAbsolute(p) ? p : resolve(cwd, p);

    if (!isInside(cwd, full)) {
      // In an added working folder: scoped to that folder by absolute path.
      if (!extra.some((root) => isInside(root, full))) {
        return undefined;
      }

      const abs = dirname(full).replace(/\\/g, "/");
      const key = process.platform === "win32" ? abs.toLowerCase() : abs;

      return { kind: "edit", value: `abs:${key}`, label: `edits under ${abs}/` };
    }

    const dir = relative(cwd, dirname(full)).replace(/\\/g, "/") || ".";

    return { kind: "edit", value: dir, label: dir === "." ? "edits anywhere in this folder" : `edits under ${dir}/` };
  }

  if (cat === "web") {
    const host = urlHost(input);

    return host ? { kind: "web", value: host, label: `web access to ${host}` } : undefined;
  }

  return { kind: "tool", value: toolName, label: toolName };
}

/** Whether an earlier "always" covers this call. */
export function scopeCovers(granted: ApprovalScope, wanted: ApprovalScope): boolean {
  if (granted.kind !== wanted.kind) {
    return false;
  }

  if (granted.kind === "edit") {
    // "Anywhere in this folder" is this folder only, not the other working folders (`abs:` scopes).
    if (granted.value === ".") {
      return !wanted.value.startsWith("abs:");
    }

    return wanted.value === granted.value || wanted.value.startsWith(`${granted.value}/`);
  }

  return granted.value === wanted.value;
}
