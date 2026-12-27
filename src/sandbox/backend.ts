import type { Readable, Writable } from "node:stream";

/**
 * What MultiFox needs from a sandbox implementation:
 * - `sbx` (Docker Sandboxes): one microVM per project, the stronger isolation;
 * - `docker`: a plain container per project, only when `sandbox.backend` says so (shared kernel,
 *   no credential proxy; network through an allowlist proxy container).
 * `ConfiguredBackend` uses the one the config names, with no fallback. Tests use a fake.
 */

export type BackendKind = "sbx" | "docker";

/** How the UI names the isolation of a backend. */
export function isolationLabel(kind: BackendKind): string {
  return kind === "docker" ? "container" : "microVM";
}

export interface Mount {
  /** Absolute host path (a folder, or a single file for read-only overlays). */
  host: string;
  readOnly: boolean;
}

export interface CreateSpec {
  name: string;

  /** Mounts in order: the first one is the guest's default working folder. */
  mounts: Mount[];

  /** Container image instead of the kit's default one (`sandbox.template`). */
  template?: string;

  /** Hosts denied to this sandbox only (`sandbox.network.deny`). */
  denyNetwork: string[];

  /**
   * Hosts allowed to this sandbox only (`sandbox.network.allow`). The docker backend needs them at
   * create; sbx gets them through `allowNetwork()` afterwards.
   */
  allowNetwork?: string[];
}

export type VmState = "running" | "stopped" | "other";

export interface VmInfo {
  name: string;
  state: VmState;

  /** The backend's own word for the state (shown as is when it is "other"). */
  rawState: string;
  mounts: Mount[];
}

export interface ExecOptions {
  /** Guest working folder. */
  cwd?: string;

  /** `KEY=VALUE`, or a bare `KEY` to pass the host's value. Visible inside the sandbox. */
  env?: string[];

  /**
   * Values given to the host-side `sbx` process only and passed in by name (`-e NAME`), so a
   * secret never shows up in a command line. Still visible inside the sandbox.
   */
  hostEnv?: Record<string, string>;
  input?: string;
  timeoutMs?: number;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** A long-lived process inside the sandbox, with stdio piped to the host. */
export interface SandboxProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;

  /** The process id inside the guest, once it is known. */
  readonly guestPid: Promise<number | undefined>;

  /** Exit code (null when it was ended by a signal). */
  readonly exited: Promise<number | null>;

  /**
   * End it inside the guest. Killing the host-side `sbx exec` does not reach the guest process,
   * so this goes through its guest pid (TERM, then KILL).
   */
  kill(): Promise<void>;
}

type SupportState = "ready" | "setup" | "unsupported";

export interface SetupStep {
  label: string;

  /** The exact command for this system, when there is one. */
  command?: string;

  /** Needs an administrator (or sudo). */
  admin?: boolean;
}

export interface SupportResult {
  state: SupportState;
  backend: BackendKind;

  /** e.g. "sbx 0.56.0, microVM" or "docker 27.3.1, container". */
  summary?: string;

  /** Why the sandbox cannot run here (state "unsupported"). */
  reason?: string;

  /** What is still missing (state "setup"). */
  steps: SetupStep[];

  /** Ready, but worth knowing (host integrations that are on, an untested distro, …). */
  warnings: string[];
}

export interface SandboxBackend {
  readonly kind: BackendKind;

  /** The kit sandboxes are created from (sbx only). A change rebuilds existing sandboxes. */
  readonly kit?: string;

  /** Whether the sandbox can run here, and what is missing if not. */
  support(): Promise<SupportResult>;

  /** Every sandbox of this backend whose name starts with `prefix`. */
  list(prefix: string): Promise<VmInfo[]>;
  status(name: string): Promise<VmInfo | undefined>;
  create(spec: CreateSpec): Promise<void>;

  /** Start a stopped sandbox (a no-op when it runs). */
  start(name: string): Promise<void>;
  exec(name: string, argv: string[], opts?: ExecOptions): Promise<ExecResult>;
  spawn(name: string, argv: string[], opts?: ExecOptions): SandboxProcess;
  stop(name: string): Promise<void>;
  rm(name: string): Promise<void>;

  /** Allow hosts for this sandbox only (`sandbox.network.allow`). */
  allowNetwork(name: string, hosts: string[]): Promise<void>;

  /**
   * Stop it from a process that outlives MultiFox. For the `exit` event, the one place where
   * nothing can be awaited.
   */
  stopDetached(name: string): void;

  /**
   * The command line that runs `argv` inside the sandbox with stdio piped (no TTY), for a caller
   * that spawns it itself. Unlike `spawn()`, the guest process is not ended with it (the Copilot
   * runtime uses a pid file for that).
   */
  execCommand(
    name: string,
    argv: string[],
    opts?: Pick<ExecOptions, "cwd" | "env">,
  ): { command: string; args: string[] };

  /** The command line for an interactive shell inside the sandbox. */
  shellCommand(name: string, cwd?: string): { command: string; args: string[] };
}

/**
 * `KEY=VALUE` entries split into names for the command line and values for the host-side process
 * environment (see ExecOptions.hostEnv), because a command line is visible to every process on the
 * machine. Bare `KEY` entries stay as they are.
 */
export function namesOnly(entries: readonly string[] = []): { env: string[]; hostEnv: Record<string, string> } {
  const env: string[]                   = [];
  const hostEnv: Record<string, string> = {};

  for (const e of entries) {
    const eq = e.indexOf("=");

    if (eq > 0) {
      hostEnv[e.slice(0, eq)] = e.slice(eq + 1);
    } else {
      env.push(e);
    }
  }

  return { env, hostEnv };
}
