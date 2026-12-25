import { spawn } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { glob, lstat, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { z, type ZodRawShape } from "zod";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import { namedEnv, scrubbedEnv, envOptions, type BashSettings } from "../core/env";
import { shellKind } from "../core/shell-args";
import type { ExecOptions, Mount, SandboxProcess } from "./backend";
import type { GuestLayout } from "./manager";
import { CallCancelled, RunnerError, SandboxRunner, runnerArgv } from "./runner";

/**
 * Where agent tools do their work: the file and shell tools of the BYOM
 * loop, YAML shell tools, script tools, workflow `run:` steps and stdio MCP servers.
 *
 * - `LocalToolHost`: on this machine (the default, when sandbox mode is off).
 * - `SandboxToolHost`: inside the project's sandbox, through the tool runner (runner.ts).
 *
 * Callers keep working with host paths: path-guard, approvals and file locks stay on the host, and
 * the sandbox host maps each path into the guest at the boundary.
 */

export interface DirEntry {
  name: string;
  dir: boolean;
  file: boolean;
  link: boolean;
}

export interface FileInfo {
  size: number;
  file: boolean;
  dir: boolean;
}

/** A file found by `walk` (host path). */
export interface WalkEntry {
  path: string;
  size: number;
}

export interface ShellRun {
  command: string;

  /** Host folder to run in. */
  cwd: string;

  /** From `shellFor`. */
  shell: string;
  timeoutMs: number;

  /** The `bash` config: which host variables pass. */
  bash?: Pick<BashSettings, "passSecrets" | "env">;

  /** Variables set on top (custom tool arguments, workflow values). */
  extra?: Record<string, string>;

  /** Ends the command (and what it started) early, e.g. when a workflow run is cancelled. */
  signal?: AbortSignal;
}

export interface ShellResult {
  /** stdout and stderr together, at most the last 200k characters. */
  output: string;

  /** Exit code (null when killed). */
  code: number | null;
  timedOut: boolean;

  /** The shell could not be started. */
  error?: string;
}

export interface ScriptTool {
  description: string;
  shape: ZodRawShape;

  /** Aborting `signal` ends the call at once; the script itself only stops if it obeys `ctx.signal`. */
  run(args: unknown, ctx: { cwd: string; agent: string }, signal?: AbortSignal): Promise<string>;
}

export interface StdioServer {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface ToolHost {
  readonly kind: "local" | "sandbox";

  /** The shell that runs agent commands and custom tools (`agent`) or workflow `run:` steps (`step`). */
  shellFor(configured: string | undefined, purpose: "agent" | "step"): string;

  /** One sentence for the bash tool's description about where commands run (undefined: here). */
  shellNote(cwd: string): string | undefined;

  /** A path the model wrote, as a host path (in the sandbox it may use guest paths it saw in shell output). */
  hostPath(path: string): string;
  readFile(path: string): Promise<string>;

  /** Writes the file, creating its folder. */
  writeFile(path: string, content: string): Promise<void>;
  readdir(path: string): Promise<DirEntry[]>;
  stat(path: string): Promise<FileInfo>;

  /** Files under `dir`, without following links or entering `ignore` folders. */
  walk(dir: string, opts: { ignore: string[]; limit: number }): Promise<WalkEntry[]>;

  /** Matches of `pattern` relative to `cwd`, with `/` separators. */
  glob(pattern: string, cwd: string, opts: { ignore: string[]; limit: number }): Promise<string[]>;
  shell(run: ShellRun): Promise<ShellResult>;

  /** Load a script tool (a module exporting `description`, `run` and optionally `inputSchema`). */
  loadScript(file: string): Promise<ScriptTool>;

  /** A transport for a stdio MCP server; undefined means the default (spawned on this machine). */
  stdioTransport?(server: StdioServer, cwd: string): Transport;
}

const MAX_OUTPUT = 200_000;

/** The result of a command that was cancelled before it ran. */
const CANCELLED: ShellResult = { output: "", code: null, timedOut: false };

/** The arguments that make `shell` run one command line. */
export function shellArgs(shell: string, command: string): { args: string[]; verbatim: boolean } {
  const kind = shellKind(shell);

  if (kind === "powershell") {
    return { args: ["-NoProfile", "-NonInteractive", "-Command", command], verbatim: false };
  }

  if (kind === "cmd") {
    // As child_process.exec does it: cmd.exe parses the line itself.
    return { args: ["/d", "/s", "/c", `"${command}"`], verbatim: true };
  }

  // A plain sh runs the line as it is; bash and the like get a login shell (the user's PATH).
  return { args: [/^(sh|dash)(\.exe)?$/i.test(basename(shell)) ? "-c" : "-lc", command], verbatim: false };
}

/**
 * A script tool's `inputSchema` is either a zod object, or a plain map of
 * `{ arg: "string" | "number" | "boolean" }` where a trailing `?` makes the argument optional.
 */
export function scriptShape(schema: unknown): ZodRawShape {
  if (!schema || typeof schema !== "object") {
    return {};
  }

  const s = schema as { shape?: unknown };

  if (s.shape && typeof s.shape === "object") {
    return s.shape as ZodRawShape;
  }

  const shape: Record<string, z.ZodTypeAny> = {};

  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (typeof v === "string") {
      const optional = v.endsWith("?");
      const type     = v.replace(/\?$/, "");

      if (!["string", "number", "boolean"].includes(type)) {
        throw new Error(`inputSchema.${k}: unknown type '${v}'`);
      }

      const base = type === "number" ? z.number() : type === "boolean" ? z.boolean() : z.string();

      shape[k] = optional ? base.optional() : base;
    } else if (v && typeof (v as { safeParse?: unknown }).safeParse === "function") {
      shape[k] = v as z.ZodTypeAny;
    } else {
      throw new Error(`inputSchema.${k}: use a zod type or "string" | "number" | "boolean"`);
    }
  }

  return shape;
}

/** What the runner reports about a script tool's arguments, as a zod shape. */
export function shapeFromInfo(
  schema: Record<string, { type?: string; optional?: boolean; description?: string }>,
): ZodRawShape {
  const shape: Record<string, z.ZodTypeAny> = {};

  for (const [k, v] of Object.entries(schema ?? {})) {
    if (!["string", "number", "boolean"].includes(v.type ?? "")) {
      throw new Error(`inputSchema.${k}: unknown type '${v.type}'`);
    }

    let s: z.ZodTypeAny = v.type === "number" ? z.number() : v.type === "boolean" ? z.boolean() : z.string();

    if (v.description) {
      s = s.describe(v.description);
    }

    shape[k] = v.optional ? s.optional() : s;
  }

  return shape;
}

function scriptOutput(out: unknown): string {
  return typeof out === "string" ? out : (JSON.stringify(out ?? "") ?? "");
}

/** Tools run on this machine. */
export class LocalToolHost implements ToolHost {
  readonly kind = "local" as const;

  shellFor(configured: string | undefined, purpose: "agent" | "step"): string {
    if (purpose === "step") {
      return process.platform === "win32" ? "cmd.exe" : "/bin/sh";
    }

    return configured ?? (process.platform === "win32" ? "powershell.exe" : "/bin/bash");
  }

  shellNote(): undefined {
    return undefined;
  }

  hostPath(path: string): string {
    return path;
  }

  readFile(path: string): Promise<string> {
    return readFile(path, "utf8");
  }

  async writeFile(path: string, content: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, "utf8");
  }

  async readdir(path: string): Promise<DirEntry[]> {
    return (await readdir(path, { withFileTypes: true })).map((e) => ({
      name: e.name,
      dir:  e.isDirectory(),
      file: e.isFile(),
      link: e.isSymbolicLink(),
    }));
  }

  async stat(path: string): Promise<FileInfo> {
    const s = await stat(path);

    return { size: s.size, file: s.isFile(), dir: s.isDirectory() };
  }

  async walk(dir: string, opts: { ignore: string[]; limit: number }): Promise<WalkEntry[]> {
    const out: WalkEntry[] = [];

    const visit = async (d: string): Promise<void> => {
      for (const e of await readdir(d, { withFileTypes: true })) {
        if (out.length >= opts.limit) {
          return;
        }

        if (e.isSymbolicLink()) {
          continue;
        }

        const full = join(d, e.name);

        if (e.isDirectory()) {
          if (!opts.ignore.includes(e.name)) {
            await visit(full);
          }

          continue;
        }

        if (e.isFile()) {
          out.push({ path: full, size: (await lstat(full)).size });
        }
      }
    };

    await visit(dir);

    return out;
  }

  async glob(pattern: string, cwd: string, opts: { ignore: string[]; limit: number }): Promise<string[]> {
    const out: string[] = [];

    for await (const f of glob(pattern, {
      cwd,
      exclude: (p: string) => opts.ignore.includes(p.split(/[\\/]/).pop()!),
    })) {
      out.push(String(f).replace(/\\/g, "/"));

      if (out.length >= opts.limit) {
        break;
      }
    }

    return out;
  }

  shell(run: ShellRun): Promise<ShellResult> {
    if (run.signal?.aborted) {
      return Promise.resolve(CANCELLED);
    }

    return new Promise((resolvePromise) => {
      const { args, verbatim } = shellArgs(run.shell, run.command);
      let out                  = "";
      let timedOut             = false;
      let done                 = false;

      const finish = (r: ShellResult) => {
        if (!done) {
          done = true;
          run.signal?.removeEventListener("abort", stop);
          resolvePromise(r);
        }
      };

      const child = spawn(run.shell, args, {
        cwd:                      run.cwd,
        env:                      shellEnvFor(run),
        windowsHide:              true,
        windowsVerbatimArguments: verbatim,

        // Its own process group on POSIX, so a timeout ends what the command started too.
        detached: process.platform !== "win32",
      });

      track(child);

      const onData = (d: Buffer) => {
        out += d.toString();

        if (out.length > MAX_OUTPUT) {
          out = out.slice(-MAX_OUTPUT);
        }
      };

      child.stdout.on("data", onData);
      child.stderr.on("data", onData);

      const stop = () => {
        clearTimeout(timer);
        killTree(child);

        // A grandchild that keeps the output pipe open would hold the call forever: stop waiting.
        setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          finish({ output: out, code: null, timedOut });
        }, KILL_GRACE_MS).unref();
      };

      run.signal?.addEventListener("abort", stop, { once: true });

      const timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, run.timeoutMs);

      child.on("close", (code) => {
        clearTimeout(timer);
        finish({ output: out, code, timedOut });
      });

      child.on("error", (err) => {
        clearTimeout(timer);
        finish({ output: out, code: null, timedOut, error: err.message });
      });
    });
  }

  async loadScript(file: string): Promise<ScriptTool> {
    // The mtime in the URL makes an edited file load fresh instead of the cached module.
    const url = `${pathToFileURL(file).href}?v=${statSync(file).mtimeMs}`;
    const mod = (await import(url)) as Record<string, unknown>;
    const exp = (mod.default && typeof mod.default === "object" ? mod.default : mod) as Record<string, unknown>;

    if (typeof exp.run !== "function") {
      throw new Error("must export `run(args, ctx)` (as default export or named export)");
    }

    if (typeof exp.description !== "string" || !exp.description) {
      throw new Error("must export a `description` so the agent knows when to call it");
    }

    const run = exp.run as ScriptRun;

    return {
      description: exp.description,
      shape:       scriptShape(exp.inputSchema),
      run:         async (args, ctx, signal) => scriptOutput(await runScript(run, args, ctx, SCRIPT_TIMEOUT_MS, signal)),
    };
  }
}

/** The environment of a shell on this machine: the allowlist from core/env.ts plus `extra`. */
function shellEnvFor(run: Pick<ShellRun, "bash" | "extra">): NodeJS.ProcessEnv {
  if (run.bash?.passSecrets) {
    return { ...process.env, ...run.extra };
  }

  return scrubbedEnv({ ...envOptions(run.bash), extra: run.extra });
}

export const localToolHost = new LocalToolHost();

/** How long a script tool may run before its call fails (10 minutes, like the longest shell command). */
const SCRIPT_TIMEOUT_MS = 600_000;

type ScriptRun = (args: unknown, ctx: { cwd: string; agent: string; signal: AbortSignal }) => unknown;

/** The error of a script tool's call that the user interrupted. */
const SCRIPT_STOPPED = "stopped: the user interrupted the turn";

/**
 * Run a script tool. The call fails after `ms`, or when `signal` aborts. The script runs in this
 * process and cannot be killed: it gets a signal of its own (`ctx.signal`) to stop its work by.
 */
async function runScript(
  run: ScriptRun,
  args: unknown,
  ctx: { cwd: string; agent: string },
  ms: number,
  signal?: AbortSignal,
): Promise<unknown> {
  if (signal?.aborted) {
    throw new Error(SCRIPT_STOPPED);
  }

  const own = new AbortController();
  let end   = (_message: string) => {};

  const ended = new Promise<never>((_, reject) => {
    end = (message) => {
      own.abort();
      reject(new Error(message));
    };
  });

  const onAbort = () => end(SCRIPT_STOPPED);
  const timer   = setTimeout(() => end(`the script tool did not finish within ${ms / 1000} s`), ms);

  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    return await Promise.race([run(args, { ...ctx, signal: own.signal }), ended]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

/** How long a timed-out command's output pipe may stay open after it was killed. */
const KILL_GRACE_MS = 2000;

/** Shells still running; they have their own process group, so MultiFox ends them when it exits. */
const running = new Set<ReturnType<typeof spawn>>();
let exitHook  = false;

function track(child: ReturnType<typeof spawn>): void {
  running.add(child);
  child.once("close", () => running.delete(child));

  if (!exitHook) {
    exitHook = true;

    process.once("exit", () => {
      for (const c of running) {
        killTree(c);
      }
    });
  }
}

/** End a shell and everything it started: its process group on POSIX, `taskkill /T` on Windows. */
function killTree(child: ReturnType<typeof spawn>): void {
  if (child.pid === undefined) {
    return;
  }

  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on(
        "error",
        () => child.kill(),
      );
    } else {
      process.kill(-child.pid, "SIGKILL");
    }
  } catch {
    child.kill("SIGKILL");
  }
}

// ── sandbox ───────────────────────────────────────────────────────────

/** A path inside (or equal to) a folder: no case on Windows and macOS. */
export function within(path: string, folder: string): boolean {
  const fold = (p: string) => {
    const r = resolve(p);

    return process.platform === "win32" || process.platform === "darwin" ? r.toLowerCase() : r;
  };

  const p = fold(path);
  const f = fold(folder).replace(/[\\/]+$/, "");

  return p === f || p.startsWith(f + sep);
}

export interface SandboxToolHostOptions {
  /** Make sure the sandbox runs (first use, or after it was stopped) and return its guest layout. */
  start(): Promise<GuestLayout>;

  /** Start a process inside the sandbox. */
  spawn(argv: string[], opts?: ExecOptions): SandboxProcess;

  /** The folders the sandbox has (host paths). */
  mounts(): Mount[];
  toGuest(hostPath: string): string | undefined;
  toHost(guestPath: string): string | undefined;

  /** How a guest command is made to find the provisioned Node (`npx`, `node`); identity in tests. */
  withNodePath?: (nodeBin: string, argv: string[]) => string[];
}

/** The PATH folders of the guest's provisioned tools (Node, and Claude Code with the docker backend). */
export function guestBinPath(g: { node: string; path?: string }): string {
  return g.path ?? posix.dirname(g.node);
}

/** argv run through `sh` with the provisioned Node first on PATH. */
export function withGuestPath(nodeBin: string, argv: string[]): string[] {
  return ["sh", "-c", 'PATH="$1:$PATH"; shift; exec "$@"', "sh", nodeBin, ...argv];
}

/** Error codes worth a plain explanation when they come back from the guest. */
const GUEST_ERRORS: Record<string, string> = {
  EROFS: "read-only inside the sandbox",
};

/** Tools run inside the project's sandbox, through the tool runner. */
export class SandboxToolHost implements ToolHost {
  readonly kind = "sandbox" as const;
  private readonly runner: SandboxRunner;

  constructor(private readonly opts: SandboxToolHostOptions) {
    this.runner = new SandboxRunner(async () => {
      const g = await opts.start();

      return opts.spawn(runnerArgv(g.node));
    });
  }

  shellFor(_configured: string | undefined, purpose: "agent" | "step"): string {
    // The guest is Linux: a host shell setting (PowerShell, zsh, …) does not apply there.
    return purpose === "step" ? "/bin/sh" : "/bin/bash";
  }

  shellNote(cwd: string): string {
    const g = this.opts.toGuest(cwd);

    return `Commands run in a Linux sandbox (bash) that only sees the working folders${g ? `; this folder is ${g} there` : ""}.`;
  }

  hostPath(path: string): string {
    if (!path.startsWith("/")) {
      return path;
    }

    const h = this.opts.toHost(path);

    return h && this.mount(h) ? h : path;
  }

  /** Whether a host path lies in one of the sandbox's folders. */
  has(hostPath: string): boolean {
    return this.mount(hostPath) !== undefined;
  }

  private mount(hostPath: string): Mount | undefined {
    return this.opts.mounts().find((m) => within(hostPath, m.host));
  }

  /** The guest path of a host path; refused when the sandbox does not have that folder. */
  guest(hostPath: string): string {
    const m = this.mount(hostPath);

    // The mount's own spelling for the part it covers: on Windows `c:\work\x` lies in the mount
    // `C:\Work`, but the guest (Linux) only knows `/c/Work/x`.
    const base = m ? resolve(m.host) : "";
    const g    = m ? this.opts.toGuest(base + resolve(hostPath).slice(base.length)) : undefined;

    if (!g) {
      throw new RunnerError(
        `${hostPath} is outside the sandbox: a sandboxed agent only sees its working folders`,
        "EOUTSIDE",
      );
    }

    return g;
  }

  /** A runner call whose error message names host paths, not guest ones. */
  private async call<T>(
    method: string,
    params: object,
    paths: string[],
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<T> {
    try {
      return await this.runner.call<T>(method, params, timeoutMs, signal);
    } catch (err) {
      if (!(err instanceof RunnerError)) {
        throw err;
      }

      let message = err.message;

      for (const p of paths) {
        const g = this.opts.toGuest(p);

        if (g) {
          message = message.split(g).join(p);
        }
      }

      const hint = err.code ? GUEST_ERRORS[err.code] : undefined;

      throw new RunnerError(hint ? `${message} (${hint})` : message, err.code);
    }
  }

  async readFile(path: string): Promise<string> {
    return this.call("read", { path: this.guest(path) }, [path], 60_000);
  }

  async writeFile(path: string, content: string): Promise<void> {
    await this.call("write", { path: this.guest(path), content }, [path], 60_000);
  }

  async readdir(path: string): Promise<DirEntry[]> {
    return this.call("readdir", { path: this.guest(path) }, [path], 60_000);
  }

  async stat(path: string): Promise<FileInfo> {
    return this.call("stat", { path: this.guest(path) }, [path], 60_000);
  }

  async walk(dir: string, opts: { ignore: string[]; limit: number }): Promise<WalkEntry[]> {
    const found = await this.call<WalkEntry[]>(
      "walk",
      { path: this.guest(dir), ignore: opts.ignore, limit: opts.limit },
      [dir],
      120_000,
    );

    // Only what lies in the sandbox's folders: the guest decides what it reports.
    return found.flatMap((f) => {
      const h = this.opts.toHost(f.path);

      return h && this.mount(h) ? [{ path: h, size: f.size }] : [];
    });
  }

  async glob(pattern: string, cwd: string, opts: { ignore: string[]; limit: number }): Promise<string[]> {
    let p = pattern;

    if (isAbsolute(pattern) && !pattern.startsWith("/")) {
      p = this.opts.toGuest(pattern) ?? pattern; // an approved absolute host pattern (Windows)
    } else if (process.platform === "win32") {
      p = pattern.replace(/\\/g, "/");
    }

    const found = await this.call<string[]>(
      "glob",
      { pattern: p, cwd: this.guest(cwd), ignore: opts.ignore, limit: opts.limit },
      [cwd],
      120_000,
    );

    // Relative matches stay relative; absolute ones (from an absolute pattern) become host paths,
    // and only those in the sandbox's folders are kept.
    return found.flatMap((f) => {
      if (!f.startsWith("/")) {
        return [f];
      }

      const h = this.opts.toHost(f);

      return h && this.mount(h) ? [h] : [];
    });
  }

  async shell(run: ShellRun): Promise<ShellResult> {
    const shell = shellKind(run.shell) === "posix" ? run.shell : "/bin/bash";

    return this.call<ShellResult>(
      "shell",
      {
        command: run.command,
        cwd:     this.guest(run.cwd),
        shell,

        // `bash.passSecrets` hands over the host environment, which means nothing in the guest:
        // only names from `bash.env.allow` (and `sandbox.env`, given to the runner) are passed.
        env:       { ...namedEnv(run.bash?.env?.allow), ...run.extra },
        timeoutMs: run.timeoutMs,
        maxOutput: MAX_OUTPUT,
      },
      [run.cwd],
      run.timeoutMs + 30_000,
      run.signal,
    ).catch((err: unknown) => {
      if (err instanceof CallCancelled) {
        return CANCELLED;
      }

      throw err;
    });
  }

  async loadScript(file: string): Promise<ScriptTool> {
    // A tool in a mounted folder (the project's .multifox/tools, read-only in the guest) is
    // imported where it is; one from elsewhere (global tools) is sent in as source.
    const where = this.mount(file) ? { file: this.guest(file) } : { file, source: readFileSync(file, "utf8") };

    const info = await this.call<{ description: string; schema: Parameters<typeof shapeFromInfo>[0] }>(
      "scriptInfo",
      where,
      [file],
      60_000,
    );

    return {
      description: info.description,
      shape:       shapeFromInfo(info.schema),
      run: async (args, ctx, signal) =>
        this.call<string>(
          "scriptRun",
          { ...where, args: args ?? {}, ctx: { ...ctx, cwd: this.opts.toGuest(ctx.cwd) ?? ctx.cwd } },
          [file, ctx.cwd],
          SCRIPT_TIMEOUT_MS,
          signal,
        ).catch((err: unknown) => {
          throw err instanceof CallCancelled ? new Error(SCRIPT_STOPPED) : err;
        }),
    };
  }

  stdioTransport(server: StdioServer, cwd: string): Transport {
    return new SandboxStdioTransport(async () => {
      const g    = await this.opts.start();
      const wrap = this.opts.withNodePath ?? withGuestPath;

      // Config names host paths (a server script in the repo, say): those inside the mounts are
      // given as guest paths, anything else is passed as written.
      const argv = [server.command, ...(server.args ?? [])].map((a) =>
        isAbsolute(a) && !a.startsWith("/") && this.mount(a) ? (this.opts.toGuest(a) ?? a) : a,
      );

      // Values (tokens) go to the host-side process by name, never onto its command line.
      return this.opts.spawn(wrap(guestBinPath(g), argv), {
        cwd:     this.guest(cwd),
        hostEnv: { ...(server.env ?? {}) },
      });
    });
  }

  /** End the runner (the sandbox stops, or the session ends). */
  close(): Promise<void> {
    return this.runner.close();
  }
}

/** An MCP stdio connection to a server running inside the sandbox. */
export class SandboxStdioTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private proc?: SandboxProcess;
  private readonly buffer = new ReadBuffer();
  private closed = false;

  constructor(private readonly start_: () => Promise<SandboxProcess>) {}

  async start(): Promise<void> {
    const proc = await this.start_();

    this.proc = proc;
    proc.stdin.on("error", (err: Error) => this.onerror?.(err));

    proc.stdout.on("data", (d: Buffer) => {
      this.buffer.append(d);

      for (;;) {
        try {
          const msg = this.buffer.readMessage();

          if (!msg) {
            break;
          }

          this.onmessage?.(msg);
        } catch (err) {
          this.onerror?.(err as Error);
        }
      }
    });

    proc.stderr.resume();
    void proc.exited.then(() => this.finish());
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (!this.proc) {
      throw new Error("not connected");
    }

    const proc = this.proc;

    await new Promise<void>((r) => {
      if (proc.stdin.write(serializeMessage(message))) {
        r();
      } else {
        proc.stdin.once("drain", () => r());
      }
    });
  }

  async close(): Promise<void> {
    const proc = this.proc;

    if (proc) {
      proc.stdin.end();

      await proc.kill().catch(() => undefined);
    }

    this.finish();
  }

  private finish(): void {
    if (!this.closed) {
      this.closed = true;
      this.buffer.clear();
      this.onclose?.();
    }
  }
}
