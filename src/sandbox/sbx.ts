import { join } from "node:path";
import type { CreateSpec, ExecOptions, Mount, SandboxBackend, SupportResult, VmInfo, VmState } from "./backend";
import { CliBackend, findBinary } from "./cli";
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

/**
 * The kit sandboxes are created from: sbx's plain `shell` kit, with no agent preinstalled, because
 * one sandbox serves the agents of every provider. Provisioning installs Node, the Copilot runtime
 * and the Claude Code version the host's Agent SDK is built for. The `claude` kit would bring its
 * own Claude Code version and sbx's user-level Claude settings, hooks and instructions.
 */
const SBX_KIT = "shell";

/** Where sbx is installed when it is not on PATH. */
function knownLocations(): string[] {
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA;

    return local ? [join(local, "DockerSandboxes", "bin", "sbx.exe")] : [];
  }

  return ["/opt/homebrew/bin/sbx", "/usr/local/bin/sbx", "/usr/bin/sbx"];
}

/** The absolute path of the sbx binary, or undefined when it is not installed. Relative PATH entries are skipped. */
function findSbx(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return findBinary("sbx", knownLocations(), env);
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

function stateOf(raw: string): VmState {
  return raw === "running" ? "running" : raw === "stopped" || raw === "exited" ? "stopped" : "other";
}

interface InspectJson {
  name?: string;
  state?: string;
  host_mounts?: Array<{ host_path?: string; read_only?: boolean }>;
}

export class SbxBackend extends CliBackend implements SandboxBackend {
  readonly kind = "sbx" as const;
  readonly kit = SBX_KIT;
  protected readonly cli = "sbx";
  protected readonly shellFlags = ["--no-progress"];

  constructor(
    protected readonly bin: string | undefined = findSbx(),
    private readonly host: () => HostInfo = hostInfo,
  ) {
    super();
  }

  protected execArgs(name: string, argv: string[], opts?: ExecOptions & { interactive?: boolean }): string[] {
    return execArgs(name, argv, opts);
  }

  protected stopArgs(name: string): string[] {
    return ["stop", name];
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
    await this.must(createArgs(spec, this.kit), { timeoutMs: 10 * 60_000 });
  }

  async start(name: string): Promise<void> {
    await this.must(execArgs(name, ["true"]), { timeoutMs: 120_000 });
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
}
