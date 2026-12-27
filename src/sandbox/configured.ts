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

/**
 * The backend `sandbox.backend` names: sbx (the default) or docker. There is no fallback from one
 * to the other: when the configured one is not ready, the sandbox does not start and MultiFox asks
 * what to do. The setting is read on every call, so a config change applies without a restart.
 */
export class ConfiguredBackend implements SandboxBackend {
  constructor(
    private readonly choice: () => BackendKind,
    private readonly sbx: SandboxBackend,
    private readonly docker: SandboxBackend,
  ) {}

  private current(): SandboxBackend {
    return this.choice() === "docker" ? this.docker : this.sbx;
  }

  get kind(): BackendKind {
    return this.current().kind;
  }

  get kit(): string | undefined {
    return this.current().kit;
  }

  support(): Promise<SupportResult> {
    return this.current().support();
  }

  list(prefix: string): Promise<VmInfo[]> {
    return this.current().list(prefix);
  }

  status(name: string): Promise<VmInfo | undefined> {
    return this.current().status(name);
  }

  create(spec: CreateSpec): Promise<void> {
    return this.current().create(spec);
  }

  start(name: string): Promise<void> {
    return this.current().start(name);
  }

  exec(name: string, argv: string[], opts?: ExecOptions): Promise<ExecResult> {
    return this.current().exec(name, argv, opts);
  }

  spawn(name: string, argv: string[], opts?: ExecOptions): SandboxProcess {
    return this.current().spawn(name, argv, opts);
  }

  stop(name: string): Promise<void> {
    return this.current().stop(name);
  }

  rm(name: string): Promise<void> {
    return this.current().rm(name);
  }

  allowNetwork(name: string, hosts: string[]): Promise<void> {
    return this.current().allowNetwork(name, hosts);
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
