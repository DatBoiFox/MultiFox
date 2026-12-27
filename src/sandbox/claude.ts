import { EventEmitter } from "node:events";
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { basename, join } from "node:path";
import { namesOnly, type ExecOptions, type ExecResult, type SandboxProcess } from "./backend";
import type { GuestLayout } from "./manager";
import { guestIfHostPath } from "./paths";
import { guestBinPath, withGuestPath } from "./tool-host";
import { readClaudeCredentials } from "../usage/probes/claude";

/**
 * Claude Code inside the sandbox. The Agent SDK stays on the host and
 * talks to the `claude` CLI in the guest over `sbx exec -i` stdio, through `spawnClaudeCodeProcess`.
 * `canUseTool`, hooks and the in-process `multifox` MCP server keep running on the host: they are
 * carried over the same stdio.
 *
 * - The guest runs the provisioned `claude` (the version the Agent SDK is built for), with the
 *   provisioned Node first on PATH (for MCP servers started with `node`/`npx`).
 * - Host paths in the CLI arguments (cwd, `--add-dir`, `--project-config-root`, stdio MCP servers)
 *   become guest paths.
 * - Only an allowlist of the SDK's environment crosses into the guest; the login is passed by name.
 */

/** What the Claude adapter needs from the sandbox. */
export interface SandboxAgentHost {
  /** The sandbox name, for messages. */
  readonly name: string;

  /** Guest paths, once the sandbox was started (it is, before a session opens). */
  guest(): GuestLayout | undefined;

  /** The guest path of a host path inside the sandbox's folders; undefined otherwise. */
  toGuest(hostPath: string): string | undefined;

  /** The host path of a guest path inside the sandbox's folders; anything else comes back unchanged. */
  hostPath(guestPath: string): string;

  /** Start a process inside the sandbox (it ends with the sandbox, or when MultiFox exits). */
  spawn(argv: string[], opts?: ExecOptions): SandboxProcess;

  /**
   * The host command line that runs `argv` inside the sandbox with stdio piped, for a library that
   * spawns its process itself (the Copilot SDK). `env` names are passed by name from the
   * environment that command gets, plus the sandbox's own `sandbox.env`.
   */
  command(argv: string[], opts?: Pick<ExecOptions, "cwd" | "env">): { command: string; args: string[] };

  /** Run a short command inside the sandbox. */
  exec(argv: string[], opts?: ExecOptions): Promise<ExecResult>;
}

/** Environment the SDK sets that the guest CLI may see (no host paths, no host session tokens). */
const GUEST_ENV =
  /^(CLAUDE_CODE_ENTRYPOINT|CLAUDE_CODE_SDK_\w+|CLAUDE_AGENT_SDK_\w+|CLAUDE_CODE_MAX_OUTPUT_TOKENS|CLAUDE_CODE_EFFORT_LEVEL|CLAUDE_CODE_DISABLE_\w+|DISABLE_\w+|MAX_THINKING_TOKENS|MAX_MCP_OUTPUT_TOKENS|MCP_TIMEOUT|MCP_TOOL_TIMEOUT|BASH_DEFAULT_TIMEOUT_MS|BASH_MAX_TIMEOUT_MS|ANTHROPIC_BASE_URL|ANTHROPIC_MODEL|ANTHROPIC_SMALL_FAST_MODEL|ANTHROPIC_DEFAULT_\w+_MODEL|ANTHROPIC_BETAS|DEBUG)$/;

/** How Claude Code signs in, by priority. Each is passed by name, never on a command line. */
const LOGIN_VARS = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] as const;

export interface ClaudeLogin {
  /** Variables to pass in by name. */
  env: Record<string, string>;

  /** For messages: "Claude login (Max 20x)", "API key", … */
  source: string;

  /** When the token stops working (subscription logins only). */
  expiresAt?: number;

  /** Changes when the login changes: a running session then restarts with the new one. */
  key: string;
}

/**
 * The host's Claude login, for a CLI that cannot read the host's credentials file: a token or key
 * from the environment, else the access token of the Claude Code login (`/login claude`). The guest
 * cannot refresh that token, so a session gets the current one each time it (re)starts.
 */
export function claudeLogin(
  env: NodeJS.ProcessEnv = process.env,
  home: string = process.env.USERPROFILE ?? process.env.HOME ?? "",
  now = Date.now(),
): ClaudeLogin {
  for (const name of LOGIN_VARS) {
    const v = env[name];

    if (v) {
      return { env: { [name]: v }, source: name, key: `${name}:${v.slice(-12)}` };
    }
  }

  if (env.CLAUDE_CODE_USE_BEDROCK || env.CLAUDE_CODE_USE_VERTEX) {
    throw new Error(
      "Claude through Bedrock or Vertex is not supported in the sandbox yet. Turn the sandbox off for this project, or use a Claude login or API key.",
    );
  }

  const c = readClaudeCredentials(env, home);

  if (!c?.accessToken) {
    throw new Error(
      "Claude is not logged in: run /login claude (or set ANTHROPIC_API_KEY), then start the agent again.",
    );
  }

  if (c.expiresAt && c.expiresAt <= now) {
    throw new Error(
      "The Claude login has expired and the sandbox cannot refresh it. Run any Claude Code command on this machine (or /login claude) to refresh it, then try again.",
    );
  }

  return {
    env:       { CLAUDE_CODE_OAUTH_TOKEN: c.accessToken },
    source:    "Claude login",
    expiresAt: c.expiresAt,
    key:       `oauth:${c.accessToken.slice(-12)}`,
  };
}

/** Flags whose value is a host folder. */
const PATH_FLAGS = new Set(["--add-dir", "--project-config-root", "--plugin-dir", "--plugin-dir-no-mcp"]);

export interface GuestArgs {
  args: string[];

  /** Things left out, for a notice. */
  dropped: string[];
}

/**
 * The CLI arguments for the guest. The SDK puts the executable (and, for the JS build, the script)
 * first: those are host paths and are dropped. Folder flags get guest paths, or are left out when
 * the sandbox does not have that folder. `--mcp-config` gets guest paths for its stdio servers.
 */
export function guestClaudeArgs(args: string[], toGuest: (host: string) => string | undefined): GuestArgs {
  const dropped: string[] = [];
  const out: string[]     = [];
  let i                   = 0;

  while (i < args.length && !args[i]!.startsWith("-")) {
    i++;
  }

  for (; i < args.length; i++) {
    const a    = args[i]!;
    const eq   = a.indexOf("=");
    const flag = eq > 0 ? a.slice(0, eq) : a;

    if (PATH_FLAGS.has(flag)) {
      const value = eq > 0 ? a.slice(eq + 1) : args[++i];
      const g     = value === undefined ? undefined : toGuest(value);

      if (g) {
        out.push(`${flag}=${g}`);
      } else {
        dropped.push(`${flag} ${value ?? ""}`.trim());
      }

      continue;
    }

    if (flag === "--mcp-config") {
      const value = eq > 0 ? a.slice(eq + 1) : args[++i];

      out.push("--mcp-config", value === undefined ? "" : guestMcpConfig(value, toGuest));

      continue;
    }

    out.push(a);
  }

  return { args: out, dropped };
}

/** An `--mcp-config` value with host paths of stdio servers turned into guest paths. */
export function guestMcpConfig(value: string, toGuest: (host: string) => string | undefined): string {
  let cfg: { mcpServers?: Record<string, { type?: string; command?: string; args?: string[] }> };

  try {
    cfg = JSON.parse(value);
  } catch {
    // a file path rather than JSON
    return guestIfHostPath(value, toGuest);
  }

  const map = (s: string) => guestIfHostPath(s, toGuest);

  for (const def of Object.values(cfg.mcpServers ?? {})) {
    if (typeof def.command === "string") {
      def.command = map(def.command);
      def.args    = (def.args ?? []).map((x) => (typeof x === "string" ? map(x) : x));
    }
  }

  return JSON.stringify(cfg);
}

/** The SDK's environment, cut down to what may enter the guest (`allow`: names the user chose to pass). */
export function guestClaudeEnv(env: Record<string, string | undefined>, allow: readonly string[] = []): string[] {
  const names = new Set(allow);

  return Object.entries(env)
    .filter(
      ([k, v]) =>
        v !== undefined && (GUEST_ENV.test(k) || names.has(k)) && !(LOGIN_VARS as readonly string[]).includes(k),
    )
    .map(([k, v]) => `${k}=${v}`);
}

/** The process the SDK drives, backed by a process inside the sandbox. */
class GuestClaudeProcess extends EventEmitter {
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  constructor(private readonly proc: SandboxProcess) {
    super();

    void proc.exited.then((code) => {
      this.exitCode = code;

      if (code === null) {
        this.signalCode = "SIGTERM";
      }

      this.emit("exit", code, this.signalCode);
    });
  }

  get stdin(): Writable {
    return this.proc.stdin;
  }

  get stdout(): Readable {
    return this.proc.stdout;
  }

  kill(_signal?: NodeJS.Signals): boolean {
    if (this.killed) {
      return false;
    }

    this.killed = true;
    void this.proc.kill().catch(() => undefined);

    return true;
  }
}

type SpawnOptions = import("@anthropic-ai/claude-agent-sdk").SpawnOptions;
type SpawnedProcess = import("@anthropic-ai/claude-agent-sdk").SpawnedProcess;

export interface SpawnerOptions {
  host: SandboxAgentHost;
  login: ClaudeLogin;

  /** Names from `bash.env.allow`. */
  allow?: readonly string[];

  /** Arguments that could not be carried into the sandbox. */
  onDropped?: (what: string[]) => void;

  /** The guest CLI's stderr, line by line (for errors). */
  onStderr?: (line: string) => void;
}

/** A `spawnClaudeCodeProcess` that runs the guest's `claude` with the SDK's arguments. */
export function sandboxClaudeSpawner(o: SpawnerOptions): (options: SpawnOptions) => SpawnedProcess {
  return (options) => {
    const guest = o.host.guest();

    if (!guest) {
      throw new Error(`the sandbox ${o.host.name} is not running`);
    }

    const cwd = options.cwd ? o.host.toGuest(options.cwd) : undefined;

    if (options.cwd && !cwd) {
      throw new Error(`${options.cwd} is not a folder of the sandbox ${o.host.name}`);
    }

    const { args, dropped } = guestClaudeArgs(options.args, (p) => o.host.toGuest(p));

    if (dropped.length) {
      o.onDropped?.(dropped);
    }

    const dirs   = writableDirs(options.cwd, options.args);
    const before = placeholderSnapshot(dirs);

    // Values go to the host-side process by name, never onto its command line.
    const passed = namesOnly([
      ...guestClaudeEnv(options.env, o.allow),

      // Keeps the login out of Claude's Bash tool, hooks and MCP servers.
      "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1",
    ]);

    const proc = o.host.spawn(withGuestPath(guestBinPath(guest), ["claude", ...args]), {
      cwd,
      env:     passed.env,
      hostEnv: { ...passed.hostEnv, ...o.login.env },
    });

    if (o.onStderr) {
      let buf = "";

      proc.stderr.on("data", (d: Buffer) => {
        buf += d.toString("utf8");

        let nl: number;

        while ((nl = buf.indexOf("\n")) >= 0) {
          o.onStderr!(buf.slice(0, nl).replace(/\r$/, ""));
          buf = buf.slice(nl + 1);
        }
      });
    } else {
      proc.stderr.resume();
    }

    // The placeholders are mount points while it runs; once it has ended they can go.
    void proc.exited.then(() => removePlaceholders(dirs, before));

    const child = new GuestClaudeProcess(proc);

    options.signal?.addEventListener("abort", () => child.kill("SIGTERM"), { once: true });

    return child as unknown as SpawnedProcess;
  };
}

/**
 * What Claude Code's Bash sandbox (bubblewrap, on with CLAUDE_CODE_SUBPROCESS_ENV_SCRUB) creates in
 * each folder it may write to: an empty file or folder as the mount point that keeps these paths
 * read-only for its commands. In the sandbox those folders are the host's, so the placeholders
 * would stay in the user's project (an empty package.json breaks npm there). Seen with Claude Code
 * 2.1.316 under both sbx and docker.
 */
const CLAUDE_PLACEHOLDERS = [
  ".env",
  ".env.local",
  ".env.development",
  ".env.development.local",
  ".env.production",
  ".env.production.local",
  ".env.test",
  ".env.test.local",
  ".gitmodules",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  "bunfig.toml",
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "node_modules",

  // In a repository's git folder (seen with Claude Code 2.1.354): `commondir` holds `.`, which
  // names the git folder itself, so git reads it as if it were not there.
  ".git/commondir",
  ".git/config.worktree",
  ".git/branches",
  ".git/glab-cli",
  ".git/lfs",
  ".git/modules",
  ".git/NOTES_MERGE_WORKTREE",
  ".git/remotes",
  ".git/worktrees",
];

/** A folder that holds nothing but empty folders (Claude makes `node_modules/.bin`). */
function emptyTree(dir: string): boolean {
  return readdirSync(dir, { withFileTypes: true }).every((e) => e.isDirectory() && emptyTree(join(dir, e.name)));
}

/** A file as Claude leaves it: empty, or a `commondir` that names its own folder. */
function emptyFile(path: string, size: number): boolean {
  return size === 0 || (basename(path) === "commondir" && size <= 2 && readFileSync(path, "utf8").trim() === ".");
}

function placeholderPaths(dirs: string[]): string[] {
  return dirs.flatMap((d) => CLAUDE_PLACEHOLDERS.map((n) => join(d, n)));
}

/** Which of the placeholder names exist in these host folders now. */
export function placeholderSnapshot(dirs: string[]): Set<string> {
  return new Set(placeholderPaths(dirs).filter((p) => existsSync(p)));
}

/**
 * Remove the placeholders a Claude process left: only names from the list that did not exist
 * before it started and are still empty (a 0-byte file, a folder of empty folders). Anything with content
 * stays. Returns what was removed.
 */
export function removePlaceholders(dirs: string[], before: Set<string>): string[] {
  const removed: string[] = [];

  for (const p of placeholderPaths(dirs)) {
    if (before.has(p)) {
      continue;
    }

    try {
      const st = lstatSync(p);

      if (st.isFile() && emptyFile(p, st.size)) {
        unlinkSync(p);
        removed.push(p);
      } else if (st.isDirectory() && emptyTree(p)) {
        rmSync(p, { recursive: true });
        removed.push(p);
      }
    } catch {
      // missing, or in use: left alone
    }
  }

  return removed;
}

/** The host folders a Claude process may write to: its cwd and its `--add-dir` folders. */
function writableDirs(cwd: string | undefined, args: string[]): string[] {
  const dirs = cwd ? [cwd] : [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;

    if (a === "--add-dir" && args[i + 1]) {
      dirs.push(args[++i]!);
    } else if (a.startsWith("--add-dir=")) {
      dirs.push(a.slice("--add-dir=".length));
    }
  }

  return dirs;
}

/** Input fields that carry a file or folder path. */
const PATH_KEYS = ["file_path", "path", "filePath", "notebook_path"];

/**
 * A tool call as the host-side checks read it: guest paths in its path fields become host paths.
 * The call itself goes back to Claude unchanged (it runs in the guest). Shell commands are not
 * rewritten: on Windows the checks already read `/d/x` as `D:\x`, elsewhere guest and host paths
 * are the same.
 */
export function hostView(input: unknown, hostPath: (guest: string) => string): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return input;
  }

  const o = input as Record<string, unknown>;
  let out: Record<string, unknown> | undefined;

  for (const k of PATH_KEYS) {
    const v = o[k];

    if (typeof v === "string" && v.startsWith("/")) {
      const h = hostPath(v);

      if (h !== v) {
        out ??= { ...o };
        out[k] = h;
      }
    }
  }

  return out ?? input;
}
