import type {
  BackendKind,
  CreateSpec,
  ExecOptions,
  ExecResult,
  SandboxBackend,
  SandboxProcess,
  SupportResult,
  VmInfo,
} from "./backend";
import { supportReason } from "./support";

export type BackendChoice = "auto" | BackendKind;

/**
 * The backend `sandbox.backend` asks for. With `auto` (the default): sbx when it is ready here,
 * else a Docker container when Docker is ready, else whichever one only needs setup (sbx first,
 * unless this system cannot run sbx at all).
 *
 * The choice is made by `support()` and kept until the next one. Methods called before it run
 * `support()` first; the synchronous ones (`spawn`, `execCommand`, …) are only used once the
 * sandbox runs, so the choice is made by then.
 */
export class AutoBackend implements SandboxBackend {
  private chosen?: SandboxBackend;
  private picking?: Promise<SupportResult>;

  constructor(
    private readonly choice: () => BackendChoice,
    private readonly sbx: SandboxBackend,
    private readonly docker: SandboxBackend,
  ) {}

  private fixed(): SandboxBackend | undefined {
    const c = this.choice();

    return c === "sbx" ? this.sbx : c === "docker" ? this.docker : undefined;
  }

  private current(): SandboxBackend {
    return this.fixed() ?? this.chosen ?? this.sbx;
  }

  private async pick(): Promise<SandboxBackend> {
    const f = this.fixed();

    if (f) {
      return f;
    }

    if (!this.chosen) {
      this.picking ??= this.support();

      await this.picking;
    }

    return this.current();
  }

  get kind(): BackendKind {
    return this.current().kind;
  }

  async support(): Promise<SupportResult> {
    const f = this.fixed();

    if (f) {
      return f.support();
    }

    const sbx = await this.sbx.support();

    if (sbx.state === "ready") {
      this.chosen = this.sbx;

      return sbx;
    }

    const docker = await this.docker.support();

    if (docker.state === "ready" || sbx.state === "unsupported") {
      this.chosen = this.docker;

      return {
        ...docker,
        warnings: [
          `sbx is ${sbx.state === "unsupported" ? "not supported here" : "not set up"} (${supportReason(sbx)}), so the sandbox is a Docker container. Set sandbox.backend to "sbx" to wait for sbx instead.`,
          ...docker.warnings,
        ],
      };
    }

    this.chosen = this.sbx;

    return {
      ...sbx,
      warnings: [
        ...sbx.warnings,
        "Or start Docker: without sbx, the sandbox then runs as a Docker container (weaker isolation).",
      ],
    };
  }

  async list(prefix: string): Promise<VmInfo[]> {
    return (await this.pick()).list(prefix);
  }

  async status(name: string): Promise<VmInfo | undefined> {
    return (await this.pick()).status(name);
  }

  async create(spec: CreateSpec): Promise<void> {
    return (await this.pick()).create(spec);
  }

  async start(name: string): Promise<void> {
    return (await this.pick()).start(name);
  }

  async exec(name: string, argv: string[], opts?: ExecOptions): Promise<ExecResult> {
    return (await this.pick()).exec(name, argv, opts);
  }

  spawn(name: string, argv: string[], opts?: ExecOptions): SandboxProcess {
    return this.current().spawn(name, argv, opts);
  }

  async stop(name: string): Promise<void> {
    return (await this.pick()).stop(name);
  }

  async rm(name: string): Promise<void> {
    return (await this.pick()).rm(name);
  }

  async allowNetwork(name: string, hosts: string[]): Promise<void> {
    return (await this.pick()).allowNetwork(name, hosts);
  }

  stopDetached(name: string): void {
    this.current().stopDetached(name);
  }

  execCommand(
    name: string,
    argv: string[],
    opts?: Pick<ExecOptions, "cwd" | "env">,
  ): { command: string; args: string[] } {
    return this.current().execCommand(name, argv, opts);
  }

  shellCommand(name: string, cwd?: string): { command: string; args: string[] } {
    return this.current().shellCommand(name, cwd);
  }
}
