import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { PassThrough } from "node:stream";
import type { ExecOptions, ExecResult, SandboxProcess } from "./backend";

/** What the sbx and docker backends share: finding their CLI, running it, and the processes it starts in a sandbox. */

export interface CliOptions {
  input?: string;
  timeoutMs?: number;
}

/**
 * The absolute path of a CLI (`.exe` added on Windows): from PATH, else one of the `known`
 * locations. Relative PATH entries are skipped, so a file in a cloned repo is never picked up.
 */
export function findBinary(name: string, known: string[], env: NodeJS.ProcessEnv = process.env): string | undefined {
  const exe  = process.platform === "win32" ? `${name}.exe` : name;
  const dirs = (env.PATH ?? env.Path ?? "").split(delimiter).filter((d) => d && isAbsolute(d));

  for (const file of [...dirs.map((d) => join(d, exe)), ...known]) {
    try {
      if (existsSync(file) && statSync(file).isFile()) {
        return file;
      }
    } catch {
      // unreadable PATH entry
    }
  }

  return undefined;
}

/** Run a CLI to the end and collect its output. `name` is what messages call it. */
function runCli(name: string, bin: string, args: string[], opts: CliOptions = {}): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout  = "";
    let stderr  = "";

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${name} ${args[0]} timed out`));
    }, opts.timeoutMs ?? 120_000);

    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });

    child.stdin.end(opts.input ?? "");
  });
}

/** Pass a result on, or fail with the CLI's own message when it exited non-zero. */
function mustSucceed(name: string, args: string[], r: ExecResult): ExecResult {
  if (r.code !== 0) {
    const msg = (r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ");

    throw new Error(`${name} ${args[0]} failed (${r.code}): ${msg || "no output"}`);
  }

  return r;
}

/**
 * The part of a backend that runs its CLI (`sbx` or `docker`): the CLI is always spawned by its
 * absolute path and never through a shell. A backend gives its own `exec` arguments, how to stop a
 * sandbox at exit, and the flags of an interactive shell.
 */
export abstract class CliBackend {
  /** The CLI's name, for messages. */
  protected abstract readonly cli: string;

  /** Its absolute path, or undefined when it is not installed. */
  protected abstract readonly bin: string | undefined;

  /** The `exec` arguments that run `argv` in the sandbox. */
  protected abstract execArgs(name: string, argv: string[], opts?: ExecOptions & { interactive?: boolean }): string[];

  /** The arguments that stop the sandbox when MultiFox exits. */
  protected abstract stopArgs(name: string): string[];

  /** Extra `exec -it` flags for an interactive shell, before the sandbox name. */
  protected abstract readonly shellFlags: string[];

  protected require(): string {
    if (!this.bin) {
      throw new Error(`${this.cli} is not installed (see \`multifox sandbox doctor\`)`);
    }

    return this.bin;
  }

  /** Run the CLI to the end and collect its output. */
  protected async run(args: string[], opts?: CliOptions): Promise<ExecResult> {
    return runCli(this.cli, this.require(), args, opts);
  }

  /** Run the CLI and fail with its own message when it exits non-zero. */
  protected async must(args: string[], opts?: CliOptions): Promise<ExecResult> {
    return mustSucceed(this.cli, args, await this.run(args, opts));
  }

  async exec(name: string, argv: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    return this.run(this.execArgs(name, argv, { ...opts, interactive: opts.input !== undefined }), {
      input:     opts.input,
      timeoutMs: opts.timeoutMs,
    });
  }

  spawn(name: string, argv: string[], opts: ExecOptions = {}): SandboxProcess {
    const bin = this.require();

    const child = spawn(bin, this.execArgs(name, withPid(argv), { ...opts, interactive: true }), {
      windowsHide: true,
      stdio:       ["pipe", "pipe", "pipe"],
      ...(opts.hostEnv ? { env: { ...process.env, ...opts.hostEnv } } : {}),
    });

    // Ending the host-side `exec` leaves the process in the sandbox running: it is killed by its guest pid.
    return new GuestProcess(child, (pid, signal) =>
      this.run(this.execArgs(name, ["kill", `-${signal}`, String(pid)]), { timeoutMs: 15_000 }).then(() => undefined),
    );
  }

  stopDetached(name: string): void {
    if (!this.bin) {
      return;
    }

    try {
      spawn(this.bin, this.stopArgs(name), { detached: true, stdio: "ignore", windowsHide: true }).unref();
    } catch {
      // nothing more can be done while exiting
    }
  }

  execCommand(
    name: string,
    argv: string[],
    opts: Pick<ExecOptions, "cwd" | "env"> = {},
  ): { command: string; args: string[] } {
    return { command: this.require(), args: this.execArgs(name, argv, { ...opts, interactive: true }) };
  }

  shellCommand(name: string, cwd?: string): { command: string; args: string[] } {
    return {
      command: this.require(),
      args:    ["exec", "-it", ...this.shellFlags, ...(cwd ? ["-w", cwd] : []), name, "bash"],
    };
  }
}

/** Marker line the guest shell prints on stderr before it runs the command. */
const PID_MARK = "__MFOX_PID=";

/** argv wrapped so the guest shell prints its pid first, then becomes the command (exported for tests). */
export function withPid(argv: string[]): string[] {
  return ["sh", "-c", `echo "${PID_MARK}$$" >&2; exec "$@"`, "sh", ...argv];
}

/** A process inside the sandbox, started through `withPid`; stderr is passed on without the pid marker line. */
class GuestProcess implements SandboxProcess {
  readonly stderr = new PassThrough();
  readonly guestPid: Promise<number | undefined>;
  readonly exited: Promise<number | null>;

  constructor(
    private readonly child: ChildProcess,
    private readonly killGuest: (pid: number, signal: "TERM" | "KILL") => Promise<void>,
  ) {
    let gotPid: (pid: number | undefined) => void = () => undefined;

    this.guestPid = new Promise((r) => (gotPid = r));

    this.exited = new Promise((r) => {
      child.on("close", (code) => {
        gotPid(undefined);
        this.stderr.end();
        r(code);
      });

      child.on("error", () => {
        gotPid(undefined);
        this.stderr.end();
        r(null);
      });
    });

    let head = "";
    let done = false;

    child.stderr!.on("data", (d: Buffer) => {
      if (done) {
        this.stderr.write(d);

        return;
      }

      head += d.toString("latin1");

      const nl = head.indexOf("\n");

      if (nl < 0 && head.length < 200) {
        return;
      }

      done = true;

      const first = nl < 0 ? head : head.slice(0, nl);
      const m     = new RegExp(`^${PID_MARK}(\\d+)\\r?$`).exec(first);

      gotPid(m ? Number(m[1]) : undefined);

      const rest = m ? head.slice(nl + 1) : head;

      if (rest) {
        this.stderr.write(Buffer.from(rest, "latin1"));
      }
    });
  }

  get stdin() {
    return this.child.stdin!;
  }

  get stdout() {
    return this.child.stdout!;
  }

  async kill(): Promise<void> {
    const pid = await Promise.race([
      this.guestPid,
      new Promise<undefined>((r) => setTimeout(() => r(undefined), 2000)),
    ]);

    const finished = (ms: number) =>
      Promise.race([this.exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms))]);

    if (pid !== undefined) {
      await this.killGuest(pid, "TERM").catch(() => undefined);

      if (!(await finished(3000))) {
        await this.killGuest(pid, "KILL").catch(() => undefined);
      }
    }

    if (!(await finished(pid === undefined ? 0 : 1000))) {
      this.child.kill();
    }
  }
}
