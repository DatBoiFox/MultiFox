import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { PassThrough } from "node:stream";
import type {
  CreateSpec,
  ExecOptions,
  ExecResult,
  Mount,
  SandboxBackend,
  SandboxProcess,
  SupportResult,
  VmInfo,
  VmState,
} from "./backend";
import { hostInfo, interpretDiagnose, type DiagnoseCheck, type HostInfo } from "./support";

/**
 * Docker Sandboxes (`sbx`): one microVM per sandbox, driven through the `sbx` CLI.
 *
 * Facts checked against the sbx CLI:
 * - the binary is always spawned by its absolute path and never through a shell (PowerShell
 *   mangles quoted arguments, and a bare name could resolve to a file in a cloned repo);
 * - every `exec` gets `--no-progress`, otherwise "✓ sandbox … started" lands on stderr;
 * - killing the host-side `sbx exec` does not reach the guest process, so processes are started
 *   through `sh -c` that first prints its pid, and `kill()` ends that pid inside the guest.
 */

/** The kit sandboxes are created from: it ships the `claude` CLI (Node and Copilot are added by provisioning). */
export const SBX_KIT = "claude";

/** Marker line the guest shell prints on stderr before it runs the command. */
const PID_MARK = "__MFOX_PID=";

/** Where sbx is installed when it is not on PATH. */
function knownLocations(): string[] {
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA;

    return local ? [join(local, "DockerSandboxes", "bin", "sbx.exe")] : [];
  }

  return ["/opt/homebrew/bin/sbx", "/usr/local/bin/sbx", "/usr/bin/sbx"];
}

/** The absolute path of the sbx binary, or undefined when it is not installed. Relative PATH entries are skipped. */
export function findSbx(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const exe  = process.platform === "win32" ? "sbx.exe" : "sbx";
  const dirs = (env.PATH ?? env.Path ?? "").split(delimiter).filter((d) => d && isAbsolute(d));

  for (const file of [...dirs.map((d) => join(d, exe)), ...knownLocations()]) {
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

/** The `create` arguments for a spec (exported for tests). */
export function createArgs(spec: CreateSpec, kit = SBX_KIT): string[] {
  return [
    "create",
    "--no-input",
    "--no-progress",

    // sbx would mount its shared skills store from the host; MultiFox mounts only the workspaces.
    "--skills",
    "off",
    "--name",
    spec.name,
    ...(spec.template ? ["-t", spec.template] : []),
    ...spec.denyNetwork.flatMap((h) => ["--deny-network", h]),
    kit,
    ...spec.mounts.map((m) => (m.readOnly ? `${m.host}:ro` : m.host)),
  ];
}

/** The `exec` arguments (exported for tests). */
export function execArgs(name: string, argv: string[], opts: ExecOptions & { interactive?: boolean } = {}): string[] {
  return [
    "exec",
    ...(opts.interactive ? ["-i"] : []),
    "--no-progress",
    ...(opts.cwd ? ["-w", opts.cwd] : []),
    ...(opts.env ?? []).flatMap((e) => ["-e", e]),
    ...Object.keys(opts.hostEnv ?? {}).flatMap((k) => ["-e", k]),
    name,
    ...argv,
  ];
}

/** argv wrapped so the guest shell prints its pid first, then becomes the command (exported for tests). */
export function withPid(argv: string[]): string[] {
  return ["sh", "-c", `echo "${PID_MARK}$$" >&2; exec "$@"`, "sh", ...argv];
}

function stateOf(raw: string): VmState {
  return raw === "running" ? "running" : raw === "stopped" || raw === "exited" ? "stopped" : "other";
}

interface InspectJson {
  name?: string;
  state?: string;
  host_mounts?: Array<{ host_path?: string; read_only?: boolean }>;
}

export class SbxBackend implements SandboxBackend {
  readonly kind = "sbx" as const;

  constructor(
    private readonly bin: string | undefined = findSbx(),
    private readonly host: () => HostInfo = hostInfo,
  ) {}

  private require(): string {
    if (!this.bin) {
      throw new Error("sbx is not installed (see `multifox sandbox doctor`)");
    }

    return this.bin;
  }

  /** Run sbx to the end and collect its output. */
  private run(args: string[], opts: { input?: string; timeoutMs?: number } = {}): Promise<ExecResult> {
    const bin = this.require();

    return new Promise((resolve, reject) => {
      const child = spawn(bin, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      let stdout  = "";
      let stderr  = "";

      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`sbx ${args[0]} timed out`));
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

  /** Run sbx and fail with its own message when it exits non-zero. */
  private async must(args: string[], opts: { input?: string; timeoutMs?: number } = {}): Promise<ExecResult> {
    const r = await this.run(args, opts);

    if (r.code !== 0) {
      const msg = (r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ");

      throw new Error(`sbx ${args[0]} failed (${r.code}): ${msg || "no output"}`);
    }

    return r;
  }

  async support(): Promise<SupportResult> {
    const h = this.host();

    if (!this.bin) {
      return interpretDiagnose(h, undefined, []);
    }

    const [version, diagnose, ssh, browser] = await Promise.all([
      this.run(["version"], { timeoutMs: 15_000 }).catch(() => undefined),
      this.run(["diagnose", "--json"], { timeoutMs: 60_000 }).catch(() => undefined),
      this.run(["settings", "get", "ssh.agentForwardingEnabled"], { timeoutMs: 15_000 }).catch(() => undefined),
      this.run(["settings", "get", "browser.enabled"], { timeoutMs: 15_000 }).catch(() => undefined),
    ]);

    const v = /v?(\d+\.\d+\.\d+)/.exec(version?.stdout ?? "")?.[1];

    if (!v) {
      return interpretDiagnose(h, undefined, []);
    }

    let checks: DiagnoseCheck[] = [];

    try {
      checks = (JSON.parse(diagnose?.stdout ?? "") as { checks?: DiagnoseCheck[] }).checks ?? [];
    } catch {
      checks = [{ id: "diagnose", name: "sbx diagnose", status: "fail", message: "could not run" }];
    }

    return interpretDiagnose(h, v, checks, {
      sshAgentForwarding: ssh?.stdout.trim() === "true",
      browser:            browser?.stdout.trim() === "true",
    });
  }

  async list(prefix: string): Promise<VmInfo[]> {
    const r    = await this.must(["ls", "--json"], { timeoutMs: 30_000 });
    const rows = JSON.parse(r.stdout || "[]") as Array<{ name: string; status?: string; workspaces?: string[] }>;

    return rows
      .filter((x) => x.name.startsWith(prefix))
      .map((x) => ({
        name:     x.name,
        state:    stateOf(x.status ?? ""),
        rawState: x.status ?? "",
        mounts:   (x.workspaces ?? []).map((host) => ({ host, readOnly: false })),
      }));
  }

  async status(name: string): Promise<VmInfo | undefined> {
    const listed = (await this.list(name)).find((x) => x.name === name);

    if (!listed) {
      return undefined;
    }

    const r = await this.run(["inspect", name, "--format", "json"], { timeoutMs: 30_000 });

    if (r.code !== 0) {
      return listed;
    }

    const j = JSON.parse(r.stdout) as InspectJson;

    const mounts: Mount[] = (j.host_mounts ?? [])
      .filter((m) => m.host_path)
      .map((m) => ({ host: m.host_path!, readOnly: !!m.read_only }));

    const raw = j.state ?? listed.rawState;

    return { name, state: stateOf(raw), rawState: raw, mounts };
  }

  async create(spec: CreateSpec): Promise<void> {
    // The first create pulls the kit image (17-27 s in testing).
    await this.must(createArgs(spec), { timeoutMs: 10 * 60_000 });
  }

  async start(name: string): Promise<void> {
    await this.must(execArgs(name, ["true"]), { timeoutMs: 120_000 });
  }

  async exec(name: string, argv: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    return this.run(execArgs(name, argv, { ...opts, interactive: opts.input !== undefined }), {
      input:     opts.input,
      timeoutMs: opts.timeoutMs,
    });
  }

  spawn(name: string, argv: string[], opts: ExecOptions = {}): SandboxProcess {
    const bin = this.require();

    const child = spawn(bin, execArgs(name, withPid(argv), { ...opts, interactive: true }), {
      windowsHide: true,
      stdio:       ["pipe", "pipe", "pipe"],
      ...(opts.hostEnv ? { env: { ...process.env, ...opts.hostEnv } } : {}),
    });

    return new GuestProcess(child, (pid, signal) =>
      this.run(execArgs(name, ["kill", `-${signal}`, String(pid)]), { timeoutMs: 15_000 }).then(() => undefined),
    );
  }

  async stop(name: string): Promise<void> {
    await this.must(["stop", name], { timeoutMs: 60_000 });
  }

  async rm(name: string): Promise<void> {
    await this.must(["rm", "-f", name], { timeoutMs: 120_000 });
  }

  async allowNetwork(name: string, hosts: string[]): Promise<void> {
    if (hosts.length) {
      await this.must(["policy", "allow", "network", "--sandbox", name, hosts.join(",")], { timeoutMs: 30_000 });
    }
  }

  stopDetached(name: string): void {
    if (!this.bin) {
      return;
    }

    try {
      spawn(this.bin, ["stop", name], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    } catch {
      // nothing more can be done while exiting
    }
  }

  execCommand(
    name: string,
    argv: string[],
    opts: Pick<ExecOptions, "cwd" | "env"> = {},
  ): { command: string; args: string[] } {
    return { command: this.require(), args: execArgs(name, argv, { ...opts, interactive: true }) };
  }

  shellCommand(name: string, cwd?: string): { command: string; args: string[] } {
    return {
      command: this.require(),
      args:    ["exec", "-it", "--no-progress", ...(cwd ? ["-w", cwd] : []), name, "bash"],
    };
  }
}

/** A process inside the sandbox, started through `withPid`; stderr is passed on without the pid marker line. Shared by the sbx and docker backends. */
export class GuestProcess implements SandboxProcess {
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
