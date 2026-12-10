import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import type {
  CreateSpec,
  ExecOptions,
  ExecResult,
  Mount,
  SandboxBackend,
  SandboxProcess,
  SetupStep,
  SupportResult,
  VmInfo,
  VmState,
} from "./backend";
import { toGuest } from "./paths";
import { GuestProcess, execArgs as sbxExecArgs, withPid } from "./sbx";
import { hostInfo, type HostInfo } from "./support";

/**
 * The `docker` backend: one plain Linux container per project, for hosts
 * sbx does not support (Windows 10, Intel Macs, Linux other than Ubuntu 24.04+, CI).
 *
 * Isolation is weaker than sbx's microVM: the container shares the kernel of Docker's VM (Docker
 * Desktop) or of the host (Linux), and there is no credential proxy, so logins are passed in as
 * environment variables, as with sbx. It is hardened as far as plain Docker allows: no
 * capabilities beyond CHOWN (used once, by root, to make the home folder), no-new-privileges, a pid
 * limit, and a non-root user (the host's uid on Linux/macOS, so files it writes stay yours).
 * /proc/sys is left writable so that Claude Code's Bash sandbox can run (see sandboxRunArgs); a
 * non-root user without capabilities cannot change anything there beyond its own user namespace.
 *
 * Network: with the default `allowlist`, the container sits on an `--internal` Docker network with
 * no route out. Its only way out is a small HTTP(S) proxy in a second container (`<name>-proxy`),
 * which forwards to allowed hosts only (a default list for model APIs, GitHub and package
 * registries, plus `sandbox.network.allow`, minus `sandbox.network.deny`). Clients find it through
 * HTTP(S)_PROXY. With `open`, the container is on Docker's default bridge network.
 *
 * Mounts use the same host → guest paths as sbx (`D:\x` → `/d/x`; macOS/Linux unchanged), so all
 * path mapping is shared. What MultiFox created the container with is kept in a label, because
 * Docker Desktop reports bind sources in its own form.
 */

/**
 * Default image, built locally from DOCKERFILE: Debian with curl and git, plus bubblewrap and socat
 * for Claude Code's Bash sandbox. An image that already has this tag is reused, not rebuilt.
 */
export const DOCKER_IMAGE = "multifox-sandbox:1";

export const DOCKERFILE = `FROM buildpack-deps:bookworm-scm
RUN apt-get update && apt-get install -y --no-install-recommends bubblewrap socat && rm -rf /var/lib/apt/lists/*
LABEL multifox.image="1"
`;

export const PROXY_IMAGE = "node:22-alpine";
export const GUEST_HOME = "/home/mfox";
export const PROXY_PORT = 3128;

export type DockerNetwork = "allowlist" | "open";

/** Hosts the proxy lets through by default: model APIs, GitHub/Copilot, package registries. */
export const DEFAULT_ALLOW = [
  "*.anthropic.com",
  "claude.ai",
  "*.claude.ai",
  "github.com",
  "*.github.com",
  "*.githubusercontent.com",
  "*.githubcopilot.com",
  "ghcr.io",
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "nodejs.org",
  "pypi.org",
  "files.pythonhosted.org",
  "crates.io",
  "*.crates.io",
  "static.rust-lang.org",
  "proxy.golang.org",
  "sum.golang.org",
  "deb.debian.org",
  "security.debian.org",
  "repo.maven.apache.org",
  "repo1.maven.org",
  "rubygems.org",
];

const LABEL_ROLE   = "multifox.role";
const LABEL_OWNER  = "multifox.sandbox";
const LABEL_MOUNTS = "multifox.mounts";

export const proxyName = (name: string) => `${name}-proxy`;
export const networkName = (name: string) => `${name}-net`;

/**
 * The egress proxy, run with `node -e` in PROXY_IMAGE. Plain HTTP is forwarded, HTTPS goes through
 * CONNECT; both only to hosts on MFOX_ALLOW and not on MFOX_DENY (`*.x.com` also matches `x.com`).
 * Every decision is logged as a JSON line (`docker logs <name>-proxy`).
 */
export const PROXY_SCRIPT = `
const http = require("http"), net = require("net");
const list = (v) => (v || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const allow = list(process.env.MFOX_ALLOW), deny = list(process.env.MFOX_DENY);
const match = (h, p) => p === "*" || h === p || (p.startsWith("*.") && (h === p.slice(2) || h.endsWith(p.slice(1))));
const ok = (h) => { h = String(h || "").toLowerCase().replace(/\\.$/, ""); return !!h && !deny.some((p) => match(h, p)) && allow.some((p) => match(h, p)); };
const log = (verdict, host, how) => console.log(JSON.stringify({ t: new Date().toISOString(), verdict, host, how }));
const refuse = (host) => "MultiFox sandbox: " + host + " is not on the allowlist (sandbox.network.allow)\\n";
const server = http.createServer((req, res) => {
  let u;
  try { u = new URL(req.url); } catch { res.writeHead(400); return res.end("MultiFox sandbox proxy: absolute URL expected\\n"); }
  if (u.protocol !== "http:" || !ok(u.hostname)) { log("deny", u.hostname, "http"); res.writeHead(403, { "content-type": "text/plain" }); return res.end(refuse(u.hostname)); }
  log("allow", u.hostname, "http");
  const headers = { ...req.headers };
  delete headers["proxy-connection"]; delete headers["proxy-authorization"];
  const up = http.request({ host: u.hostname, port: u.port || 80, path: u.pathname + u.search, method: req.method, headers }, (r) => { res.writeHead(r.statusCode || 502, r.headers); r.pipe(res); });
  up.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
  req.pipe(up);
});
server.on("connect", (req, sock, head) => {
  const m = /^\\[?([^\\]]+?)\\]?:(\\d+)$/.exec(req.url || "");
  sock.on("error", () => undefined);
  if (!m || !ok(m[1])) { log("deny", m ? m[1] : req.url, "connect"); return sock.end("HTTP/1.1 403 Forbidden\\r\\ncontent-type: text/plain\\r\\n\\r\\n" + refuse(m ? m[1] : req.url)); }
  log("allow", m[1], "connect");
  const up = net.connect(Number(m[2]), m[1], () => { sock.write("HTTP/1.1 200 Connection Established\\r\\n\\r\\n"); if (head && head.length) up.write(head); up.pipe(sock); sock.pipe(up); });
  up.on("error", () => sock.destroy());
  sock.on("close", () => up.destroy());
});
server.listen(${PROXY_PORT}, "0.0.0.0", () => log("listening", "*", "start"));
`;

/** Where Docker is installed when it is not on PATH. */
function knownLocations(): string[] {
  if (process.platform === "win32") {
    const pf = process.env.ProgramFiles ?? "C:\\Program Files";

    return [join(pf, "Docker", "Docker", "resources", "bin", "docker.exe")];
  }

  return [
    "/usr/local/bin/docker",
    "/opt/homebrew/bin/docker",
    "/usr/bin/docker",
    "/Applications/Docker.app/Contents/Resources/bin/docker",
  ];
}

/** The absolute path of the docker CLI, or undefined. Relative PATH entries are skipped. */
export function findDocker(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const exe  = process.platform === "win32" ? "docker.exe" : "docker";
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

/** One `--mount` value field, quoted CSV-style when it holds a comma or a quote. */
function csvField(v: string): string {
  return /[",]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

/** The `--mount` value of a bind mount (exported for tests). */
export function mountArg(m: Mount, platform: NodeJS.Platform = process.platform): string {
  const target = toGuest(m.host, platform);

  if (!target) {
    throw new Error(`${m.host} cannot be mounted into the container`);
  }

  return [
    "type=bind",
    csvField(`source=${m.host}`),
    csvField(`target=${target}`),
    ...(m.readOnly ? ["readonly"] : []),
  ].join(",");
}

/** The user the container runs as: the host's uid/gid on Linux and macOS, 1000 on Windows. */
export function containerUser(platform: NodeJS.Platform = process.platform): { uid: number; gid: number } {
  if (platform === "win32") {
    return { uid: 1000, gid: 1000 };
  }

  return { uid: process.getuid?.() ?? 1000, gid: process.getgid?.() ?? 1000 };
}

/** Proxy variables for the sandbox container (lower case too: curl reads only `http_proxy`). */
export function proxyEnv(name: string): string[] {
  const url = `http://${proxyName(name)}:${PROXY_PORT}`;
  const no  = "localhost,127.0.0.1,::1";

  return [
    `HTTP_PROXY=${url}`,
    `HTTPS_PROXY=${url}`,
    `http_proxy=${url}`,
    `https_proxy=${url}`,
    `NO_PROXY=${no}`,
    `no_proxy=${no}`,

    // Node's own fetch ignores the variables above unless told (Node 22.21+ / 24).
    "NODE_USE_ENV_PROXY=1",
  ];
}

export interface DockerRunOptions {
  network: DockerNetwork;
  platform?: NodeJS.Platform;
  user?: { uid: number; gid: number };
}

/** `docker run` arguments of the sandbox container (exported for tests). */
export function sandboxRunArgs(spec: CreateSpec, o: DockerRunOptions): string[] {
  const platform = o.platform ?? process.platform;
  const user     = o.user ?? containerUser(platform);
  const first    = spec.mounts[0] ? toGuest(spec.mounts[0].host, platform) : undefined;

  return [
    "run",
    "-d",
    "--name",
    spec.name,
    "--hostname",
    spec.name,
    "--label",
    `${LABEL_ROLE}=sandbox`,
    "--label",
    `${LABEL_OWNER}=${spec.name}`,
    "--label",
    `${LABEL_MOUNTS}=${JSON.stringify(spec.mounts)}`,
    "--init",
    "--cap-drop",
    "ALL",
    "--cap-add",
    "CHOWN",
    "--security-opt",
    "no-new-privileges",

    // Claude Code's Bash sandbox (bubblewrap, which keeps the login out of its commands) writes
    // /proc/sys/user/max_user_namespaces inside its own user namespace; Docker mounts /proc/sys
    // read-only. The user here has no capabilities, so kernel-wide settings stay out of reach.
    "--security-opt",
    "systempaths=unconfined",
    "--pids-limit",
    "4096",
    "--user",
    `${user.uid}:${user.gid}`,
    "-e",
    `HOME=${GUEST_HOME}`,
    "--network",
    o.network === "open" ? "bridge" : networkName(spec.name),
    ...(o.network === "open" ? [] : proxyEnv(spec.name).flatMap((e) => ["-e", e])),
    ...spec.mounts.flatMap((m) => ["--mount", mountArg(m, platform)]),
    ...(first ? ["-w", first] : []),
    spec.template || DOCKER_IMAGE,
    "sleep",
    "infinity",
  ];
}

/** `docker run` arguments of the egress proxy (exported for tests). */
export function proxyRunArgs(name: string, allow: string[], deny: string[]): string[] {
  return [
    "run",
    "-d",
    "--name",
    proxyName(name),
    "--label",
    `${LABEL_ROLE}=proxy`,
    "--label",
    `${LABEL_OWNER}=${name}`,
    "--network",
    networkName(name),
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--user",
    "node",
    "-e",
    `MFOX_ALLOW=${[...new Set(allow)].join(",")}`,
    "-e",
    `MFOX_DENY=${[...new Set(deny)].join(",")}`,
    PROXY_IMAGE,
    "node",
    "-e",
    PROXY_SCRIPT,
  ];
}

/** Root's one-time setup in a new container: a passwd entry and a home folder for the user. */
export function setupArgv(user: { uid: number; gid: number }): string[] {
  return [
    "sh",
    "-c",
    [
      'grep -q "^mfox:" /etc/passwd || echo "mfox:x:$1:$2:MultiFox:$3:/bin/sh" >> /etc/passwd',
      'grep -q "^[^:]*:[^:]*:$2:" /etc/group || echo "mfox:x:$2:" >> /etc/group',
      'mkdir -p "$3" && chown "$1:$2" "$3"',
    ].join("; "),
    "sh",
    String(user.uid),
    String(user.gid),
    GUEST_HOME,
  ];
}

/** The `exec` arguments: the same flags as sbx minus `--no-progress` (exported for tests). */
export function execArgs(name: string, argv: string[], opts: ExecOptions & { interactive?: boolean } = {}): string[] {
  return sbxExecArgs(name, argv, opts).filter((a) => a !== "--no-progress");
}

function stateOf(raw: string): VmState {
  return raw === "running" ? "running" : raw === "exited" || raw === "created" || raw === "dead" ? "stopped" : "other";
}

interface InspectJson {
  Name?: string;
  State?: { Status?: string };
  Config?: { Labels?: Record<string, string> };
}

function infoOf(j: InspectJson): VmInfo {
  const raw           = j.State?.Status ?? "";
  let mounts: Mount[] = [];

  try {
    mounts = JSON.parse(j.Config?.Labels?.[LABEL_MOUNTS] ?? "[]") as Mount[];
  } catch {
    mounts = [];
  }

  return { name: (j.Name ?? "").replace(/^\//, ""), state: stateOf(raw), rawState: raw, mounts };
}

/** What `docker version` says, turned into a support result (exported for tests). */
export function interpretDocker(
  h: HostInfo,
  bin: string | undefined,
  version: ExecResult | undefined,
  network: DockerNetwork,
): SupportResult {
  const steps: SetupStep[] = [];

  const warnings = [
    "Containers share the kernel with Docker's VM or your machine: weaker isolation than an sbx microVM, and logins are passed in as environment variables.",
  ];

  if (network === "open") {
    warnings.push(
      "sandbox.docker.network is open: the container reaches any host (sandbox.network.allow/deny do not apply).",
    );
  }

  if (!bin) {
    steps.push(
      h.platform === "linux"
        ? {
            label:   "Install Docker Engine (see docs.docker.com/engine/install)",
            command: "curl -fsSL https://get.docker.com | sh",
            admin:   true,
          }
        : h.platform === "win32"
          ? { label: "Install Docker Desktop", command: "winget install -e Docker.DockerDesktop" }
          : { label: "Install Docker Desktop", command: "brew install --cask docker" },
    );

    return { state: "setup", backend: "docker", steps, warnings };
  }

  let j: { Client?: { Version?: string }; Server?: { Version?: string; Os?: string } | null } = {};

  try {
    j = JSON.parse(version?.stdout.trim().split(/\r?\n/)[0] ?? "") as typeof j;
  } catch {
    j = {};
  }

  const err = (version?.stderr ?? "").toLowerCase();

  if (!j.Server?.Version) {
    if (/permission denied/.test(err)) {
      steps.push({
        label:   "Let your user use Docker (then log out and back in)",
        command: "sudo usermod -aG docker $USER",
        admin:   true,
      });
    } else if (h.platform === "linux") {
      steps.push({ label: "Start the Docker daemon", command: "sudo systemctl start docker", admin: true });
    } else {
      steps.push({ label: "Start Docker Desktop (and wait until it says it is running)" });
    }

    return { state: "setup", backend: "docker", summary: `docker ${j.Client?.Version ?? "?"}`, steps, warnings };
  }

  if (j.Server.Os && j.Server.Os !== "linux") {
    steps.push({
      label: "Switch Docker Desktop to Linux containers (tray icon → Switch to Linux containers)",
    });
  }

  const summary = `docker ${j.Server.Version}, container`;

  return steps.length
    ? { state: "setup", backend: "docker", summary, steps, warnings }
    : { state: "ready", backend: "docker", summary, steps, warnings };
}

export interface DockerBackendOptions {
  bin?: string;
  host?: () => HostInfo;

  /** `sandbox.docker.network`. */
  network?: () => DockerNetwork;
  platform?: NodeJS.Platform;
}

export class DockerBackend implements SandboxBackend {
  readonly kind = "docker" as const;
  private readonly bin: string | undefined;
  private readonly host: () => HostInfo;
  private readonly network: () => DockerNetwork;
  private readonly platform: NodeJS.Platform;

  constructor(o: DockerBackendOptions = {}) {
    this.bin      = "bin" in o ? o.bin : findDocker();
    this.host     = o.host ?? hostInfo;
    this.network  = o.network ?? (() => "allowlist");
    this.platform = o.platform ?? process.platform;
  }

  private require(): string {
    if (!this.bin) {
      throw new Error("docker is not installed (see `multifox sandbox doctor`)");
    }

    return this.bin;
  }

  private run(args: string[], opts: { input?: string; timeoutMs?: number } = {}): Promise<ExecResult> {
    const bin = this.require();

    return new Promise((resolve, reject) => {
      const child = spawn(bin, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      let stdout  = "";
      let stderr  = "";

      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`docker ${args[0]} timed out`));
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

  private async must(args: string[], opts: { input?: string; timeoutMs?: number } = {}): Promise<ExecResult> {
    const r = await this.run(args, opts);

    if (r.code !== 0) {
      const msg = (r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ");

      throw new Error(`docker ${args[0]} failed (${r.code}): ${msg || "no output"}`);
    }

    return r;
  }

  async support(): Promise<SupportResult> {
    const version = this.bin
      ? await this.run(["version", "--format", "{{json .}}"], { timeoutMs: 20_000 }).catch(() => undefined)
      : undefined;

    return interpretDocker(this.host(), this.bin, version, this.network());
  }

  private async inspect(names: string[]): Promise<InspectJson[]> {
    if (!names.length) {
      return [];
    }

    const r = await this.run(["inspect", "--type", "container", ...names], { timeoutMs: 30_000 });

    try {
      return JSON.parse(r.stdout || "[]") as InspectJson[];
    } catch {
      return [];
    }
  }

  async list(prefix: string): Promise<VmInfo[]> {
    const r   = await this.must(["ps", "-a", "-q", "--filter", `label=${LABEL_ROLE}=sandbox`], { timeoutMs: 30_000 });
    const ids = r.stdout.split(/\s+/).filter(Boolean);

    return (await this.inspect(ids)).map(infoOf).filter((v) => v.name.startsWith(prefix));
  }

  async status(name: string): Promise<VmInfo | undefined> {
    const [j] = await this.inspect([name]);

    return j && j.Config?.Labels?.[LABEL_ROLE] === "sandbox" ? infoOf(j) : undefined;
  }

  /** Remove the proxy and network a failed or old create left behind. */
  private async cleanup(name: string): Promise<void> {
    await this.run(["rm", "-f", proxyName(name)], { timeoutMs: 60_000 }).catch(() => undefined);
    await this.run(["network", "rm", networkName(name)], { timeoutMs: 30_000 }).catch(() => undefined);
  }

  /** Build the default image when it is missing (a minute, once per machine). */
  private async ensureImage(): Promise<void> {
    if ((await this.run(["image", "inspect", DOCKER_IMAGE], { timeoutMs: 30_000 })).code === 0) {
      return;
    }

    await this.must(["build", "-t", DOCKER_IMAGE, "-"], { input: DOCKERFILE, timeoutMs: 15 * 60_000 });
  }

  async create(spec: CreateSpec): Promise<void> {
    const network = this.network();
    const user    = containerUser(this.platform);

    await this.cleanup(spec.name);

    if (!spec.template) {
      await this.ensureImage();
    }

    try {
      if (network === "allowlist") {
        await this.must(
          ["network", "create", "--internal", "--label", `${LABEL_OWNER}=${spec.name}`, networkName(spec.name)],
          { timeoutMs: 60_000 },
        );

        // The first run pulls the image.
        await this.must(proxyRunArgs(spec.name, [...DEFAULT_ALLOW, ...(spec.allowNetwork ?? [])], spec.denyNetwork), {
          timeoutMs: 10 * 60_000,
        });

        // Its way out: Docker's default bridge network.
        await this.must(["network", "connect", "bridge", proxyName(spec.name)], { timeoutMs: 60_000 });
      }

      await this.must(sandboxRunArgs(spec, { network, platform: this.platform, user }), { timeoutMs: 10 * 60_000 });
      await this.must(["exec", "-u", "0", spec.name, ...setupArgv(user)], { timeoutMs: 60_000 });
    } catch (err) {
      await this.run(["rm", "-f", spec.name], { timeoutMs: 60_000 }).catch(() => undefined);
      await this.cleanup(spec.name);

      throw err;
    }
  }

  async start(name: string): Promise<void> {
    const proxy = (await this.inspect([proxyName(name)]))[0];

    if (proxy && proxy.State?.Status !== "running") {
      await this.must(["start", proxyName(name)], { timeoutMs: 120_000 });
    }

    const info = await this.status(name);

    if (info?.state !== "running") {
      await this.must(["start", name], { timeoutMs: 120_000 });
    }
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

    // Like sbx: ending the host-side `docker exec` leaves the process in the container running.
    return new GuestProcess(child, (pid, signal) =>
      this.run(execArgs(name, ["kill", `-${signal}`, String(pid)]), { timeoutMs: 15_000 }).then(() => undefined),
    );
  }

  async stop(name: string): Promise<void> {
    const proxy = (await this.inspect([proxyName(name)]))[0];

    await this.must(["stop", "-t", "3", name, ...(proxy ? [proxyName(name)] : [])], { timeoutMs: 60_000 });
  }

  async rm(name: string): Promise<void> {
    await this.must(["rm", "-f", name], { timeoutMs: 120_000 });
    await this.cleanup(name);
  }

  /** The allowlist is given to the proxy at create (`CreateSpec.allowNetwork`); changing it means a rebuild. */
  async allowNetwork(): Promise<void> {
    // nothing to do
  }

  stopDetached(name: string): void {
    if (!this.bin) {
      return;
    }

    try {
      spawn(this.bin, ["stop", "-t", "3", name, proxyName(name)], {
        detached:    true,
        stdio:       "ignore",
        windowsHide: true,
      }).unref();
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
      args:    ["exec", "-it", ...(cwd ? ["-w", cwd] : []), name, "bash"],
    };
  }
}
