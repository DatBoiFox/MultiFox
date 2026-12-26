import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type { SandboxConfig } from "../config/schema";
import type { Workspace } from "../config/workspaces";
import { readJson, writeJson } from "../registry/fs-utils";
import type { Mount, SandboxBackend, SandboxProcess, ExecOptions, SupportResult, VmInfo } from "./backend";
import { toGuest, toHost } from "./paths";
import { SandboxToolHost } from "./tool-host";
import { supportReason } from "./support";
import type { SandboxAgentHost } from "./claude";
import { GitGuard, hooksPathIn } from "./git-guard";

/**
 * One sandbox per project (an sbx microVM, or a Docker container with the `docker` backend),
 * shared by all agents of that project (and by several MultiFox windows on it). It is created from the workspaces list on first use and rebuilt when the folders change,
 * provisioned with Node and the Copilot runtime, and stopped when the last MultiFox window closes.
 *
 * MultiFox's own tools (BYOM file and shell tools, custom tools, workflow `run:` steps, stdio MCP
 * servers of BYOM agents) run inside it through `toolHost()`. Claude Code
 * and the Copilot runtime run inside it through `agentHost()`.
 */

export type SandboxState = "off" | "unavailable" | "starting" | "running" | "stopped" | "error";

/** What to do when the sandbox fails to start: try again, run this session on the host, or give up. */
export type FailureChoice = "retry" | "host" | "stop";

/** Folders and files inside a read-write workspace that stay read-only in the sandbox: they run later on the host. */
export const PROTECTED_PARTS = [".git/hooks", ".git/config", ".claude", ".multifox", ".github/workflows"];

/** Of those, the folders that are created on the host first, so the guest cannot create them writable. */
const CREATE_FIRST = [".claude", ".multifox"];

export const SANDBOX_PREFIX = "mfox-";

/** The sandbox name of a project: `mfox-` and a hash of its root (no case on Windows and macOS). */
export function sandboxName(projectRoot: string, platform: NodeJS.Platform = process.platform): string {
  const root = resolve(projectRoot);
  const key  = platform === "win32" || platform === "darwin" ? root.toLowerCase() : root;

  return `${SANDBOX_PREFIX}${createHash("sha256").update(key).digest("hex").slice(0, 12)}`;
}

/** What the guest gets installed into `~/.local/mfox`; a change means installing again. */
export interface ProvisionSpec {
  node: string;

  /** Version of `@github/copilot-sdk` on the host; the guest gets the runtime of that version. Empty = skip. */
  copilot: string;

  /**
   * Version of Claude Code to install (`@anthropic-ai/claude-code`), the one the host's Agent SDK
   * is built for. Empty = skip: the sbx kit ships `claude` itself, so only the docker backend
   * installs it.
   */
  claude?: string;
}

/** The package.json of an installed package (dist/ folders carry stub ones without a name). */
function packageJson(name: string): Record<string, unknown> | undefined {
  try {
    const req = createRequire(import.meta.url);
    let dir   = dirname(req.resolve(name));

    for (let i = 0; i < 8; i++, dir = dirname(dir)) {
      const file = join(dir, "package.json");

      if (existsSync(file)) {
        const pkg = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;

        if (pkg.name === name) {
          return pkg;
        }
      }
    }
  } catch {
    // not installed
  }

  return undefined;
}

/** Node as on the host, the Copilot runtime matching the host's Copilot SDK, and Claude Code for the host's Agent SDK. */
export function defaultProvision(): ProvisionSpec {
  const copilot = packageJson("@github/copilot-sdk")?.version;
  const claude  = packageJson("@anthropic-ai/claude-agent-sdk")?.claudeCodeVersion;

  return {
    node:    process.versions.node,
    copilot: typeof copilot === "string" ? copilot : "",
    claude:  typeof claude === "string" ? claude : "latest",
  };
}

/** The guest script that installs Node and the Copilot runtime (exported for tests). */
export const PROVISION_SCRIPT = `set -e
case "$(uname -m)" in x86_64) a=x64;; aarch64|arm64) a=arm64;; *) echo "unsupported CPU $(uname -m)" >&2; exit 3;; esac
base="$HOME/.local/mfox"
mkdir -p "$base"
if [ ! -x "$base/node/bin/node" ] || [ "$("$base/node/bin/node" -v)" != "v$MFOX_NODE" ]; then
  rm -rf "$base/node" "$base/node.tmp"
  mkdir -p "$base/node.tmp"
  curl -fsSL "https://nodejs.org/dist/v$MFOX_NODE/node-v$MFOX_NODE-linux-$a.tar.gz" | tar -xz -C "$base/node.tmp" --strip-components=1
  mv "$base/node.tmp" "$base/node"
fi
if [ -n "$MFOX_COPILOT" ]; then
  rm -rf "$base/copilot"
  PATH="$base/node/bin:$PATH" npm install --silent --no-audit --no-fund --prefix "$base/copilot" "@github/copilot-sdk-linux-$a@$MFOX_COPILOT"
fi
rm -rf "$base/claude"
if [ -n "$MFOX_CLAUDE" ]; then
  PATH="$base/node/bin:$PATH" npm install --silent --no-audit --no-fund --prefix "$base/claude" "@anthropic-ai/claude-code@$MFOX_CLAUDE"
fi
printf '{"node":"%s","copilot":"%s","claude":"%s"}' "$MFOX_NODE" "$MFOX_COPILOT" "$MFOX_CLAUDE" > "$base/stamp.json"
`;

/** Where things are inside the guest, once the sandbox is provisioned. */
export interface GuestLayout {
  home: string;
  node: string;

  /**
   * Folders to put first on PATH for agent processes (colon-separated): Node's, and Claude Code's
   * when it was installed. Defaults to Node's bin folder.
   */
  path?: string;

  /** Path of the Copilot runtime binary; empty when not provisioned. */
  copilotRuntime: string;
}

export interface SandboxManagerOptions {
  backend: SandboxBackend;
  config: () => SandboxConfig;
  projectRoot: string;

  /** `.multifox/state`: the lock file and the record of what the sandbox was created with. */
  stateDir: string;
  workspaces: () => Workspace[];
  notify: (message: string) => void;

  /** `false` skips installing Node and Copilot (tests). */
  provision?: ProvisionSpec | false;
  pid?: number;
  isAlive?: (pid: number) => boolean;
  platform?: NodeJS.Platform;
}

interface LockFile {
  pids: number[];
}

/** What MultiFox created the sandbox with (sbx adds mounts of its own, so its list is not enough). */
interface CreateRecord {
  name: string;
  fingerprint: string;
  mounts: Mount[];
  createdAt: number;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch (err) {
    // EPERM: it exists, but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export class SandboxManager extends EventEmitter {
  readonly name: string;
  private _state: SandboxState = "off";

  /** Why it is in state "error" or "unavailable". */
  error?: string;

  /** Asked when the sandbox fails to start; without it the agent does not start. */
  onStartFailure?: (reason: string, allowHost: boolean) => Promise<FailureChoice>;

  /** Guest paths, once provisioned. */
  guest?: GuestLayout;

  /**
   * Sandbox mode for this session only (`/sandbox on|off`, "run without sandbox for this
   * session"); undefined follows the config.
   */
  private sessionMode?: boolean;

  /** When the sandbox last came up (for the panel's uptime). */
  startedAt?: number;
  private supportP?: Promise<SupportResult>;
  private ensureP?: Promise<"sandbox" | "host">;

  /** This window registered itself in the lock file and uses the sandbox. */
  private owned = false;

  /** The workspaces changed after the sandbox was created. */
  private stale = false;
  private noticed = false;
  private procs = new Set<SandboxProcess>();

  /** The idle session that keeps an sbx sandbox from stopping by itself (see keepAwake). */
  private keeper?: SandboxProcess;
  private tools?: SandboxToolHost;
  private gitGuard?: GitGuard;
  private readonly pid: number;
  private readonly alive: (pid: number) => boolean;
  private readonly platform: NodeJS.Platform;

  constructor(private readonly opts: SandboxManagerOptions) {
    super();
    this.platform = opts.platform ?? process.platform;
    this.name     = sandboxName(opts.projectRoot, this.platform);
    this.pid      = opts.pid ?? process.pid;
    this.alive    = opts.isAlive ?? pidAlive;
  }

  /** The configured backend (sbx, or Docker when `sandbox.backend` says so), for commands that work on any sandbox. */
  get backend(): SandboxBackend {
    return this.opts.backend;
  }

  /** This project's sandbox as the backend sees it (undefined: not created). */
  status(): Promise<VmInfo | undefined> {
    return this.opts.backend.status(this.name);
  }

  /** Stop using the sandbox without stopping it (it was started by hand: `multifox sandbox start`). */
  detach(): void {
    if (this.owned) {
      this.owned = false;
      this.release();
    }
  }

  get state(): SandboxState {
    return this._state;
  }

  private setState(s: SandboxState, error?: string): void {
    this._state = s;
    this.error  = error;
    this.emit("change", s);
  }

  get config(): SandboxConfig {
    return this.opts.config();
  }

  /** Sandbox mode is on: forced by `required`, else this session's choice, else the config. */
  get enabled(): boolean {
    return this.config.required || (this.sessionMode ?? this.config.enabled);
  }

  /** Sandbox mode was set for this session (differs from what the config says). */
  get sessionOverride(): boolean | undefined {
    return this.sessionMode;
  }

  /**
   * The state the badge and the panel show: "off" while sandbox mode is off, and "stopped" while
   * it is on but the sandbox has not been started yet.
   */
  get displayState(): SandboxState {
    if (!this.enabled) {
      return "off";
    }

    return this._state === "off" ? "stopped" : this._state;
  }

  /**
   * Turn sandbox mode on or off for this session. Moving the agents is the caller's job
   * (AgentManager.setSandboxMode). Turning it off is refused with `sandbox.required`.
   */
  setMode(on: boolean): void {
    if (!on && this.config.required) {
      throw new Error("sandbox.required is set in your global config, so sandbox mode cannot be turned off");
    }

    this.sessionMode = on === (this.config.enabled || this.config.required) ? undefined : on;
    this.noticed     = false;

    if (!on) {
      this.setState("off");
    } else if (this._state === "off") {
      this.emit("change", this._state);
    }
  }

  /** The agents of this window use the sandbox right now. */
  get active(): boolean {
    return this.owned && this._state === "running";
  }

  /** The support check runs once per session (`refresh` runs it again). */
  support(refresh = false): Promise<SupportResult> {
    if (!this.supportP || refresh) {
      this.supportP = this.opts.backend.support().catch((err: Error): SupportResult => ({
        state:   "setup",
        backend: this.opts.backend.kind,
        steps: [
          {
            label:   `The sandbox check failed: ${err.message}`,
            command: this.opts.backend.kind === "docker" ? "docker info" : "sbx diagnose",
          },
        ],
        warnings: [],
      }));

      if (refresh) {
        // Set up meanwhile: the badge no longer says "unavailable" (the next agent start uses it).
        void this.supportP.then((s) => {
          if (s.state === "ready" && this._state === "unavailable") {
            this.noticed = false;
            this.setState("off");
          } else {
            this.emit("change", this._state);
          }
        });
      }
    }

    return this.supportP;
  }

  /**
   * At startup, in the background: check support when sandbox mode is on (and say once if it
   * cannot be used), and stop a sandbox left running by a MultiFox that did not close cleanly.
   */
  async startupCheck(): Promise<void> {
    if (this.enabled) {
      const s = await this.support();

      if (s.state !== "ready") {
        this.unavailable(s);
      }
    }

    await this.reconcile().catch(() => undefined);
  }

  private unavailable(s: SupportResult): void {
    this.setState("unavailable", supportReason(s));

    if (!this.noticed) {
      this.noticed = true;

      this.opts.notify(
        `Sandbox is on but not available: ${supportReason(s)}. Agents ask before they run without it. See /sandbox or multifox sandbox doctor.`,
      );
    }
  }

  /** The folder of a host path inside the guest. */
  guestDir(hostDir: string): string | undefined {
    return toGuest(hostDir, this.platform);
  }

  /**
   * Where agent tools run in sandbox mode. One tool runner serves all agents of this window; it is
   * started on first use and again after the sandbox was stopped or rebuilt.
   */
  toolHost(): SandboxToolHost {
    this.tools ??= new SandboxToolHost({
      start: async () => {
        if ((await this.ensure()) !== "sandbox" || !this.guest) {
          throw new Error("the sandbox is not running (sandbox mode was turned off for this session)");
        }

        return this.guest;
      },
      spawn:   (argv, opts) => this.spawn(argv, opts),
      mounts:  () => this.record()?.mounts ?? this.mounts(),
      toGuest: (p) => toGuest(p, this.platform),
      toHost:  (p) => toHost(p, this.platform),
    });

    return this.tools;
  }

  /** What an agent runtime that runs inside the sandbox (Claude Code) needs from it. */
  agentHost(): SandboxAgentHost {
    const tools = this.toolHost();

    return {
      name:     this.name,
      guest:    () => this.guest,
      toGuest:  (p) => (tools.has(p) ? toGuest(p, this.platform) : undefined),
      hostPath: (p) => tools.hostPath(p),
      spawn:    (argv, opts) => this.spawn(argv, opts),
      command: (argv, opts = {}) =>
        this.opts.backend.execCommand(this.name, argv, {
          ...opts,
          env: [...new Set([...this.envArgs(), ...(opts.env ?? [])])],
        }),
      exec: (argv, opts) => this.opts.backend.exec(this.name, argv, opts),
    };
  }

  /** `-e` entries for `sandbox.env`. */
  envArgs(): string[] {
    return this.config.env.filter((k) => process.env[k] !== undefined);
  }

  /**
   * What the sandbox mounts: the primary workspace first (the guest's default folder), then the
   * other workspaces (parents before nested ones), then read-only overlays for the protected parts
   * of every read-write workspace, then `.multifox/worktrees` read-write again so worktree agents
   * can work.
   */
  mounts(): Mount[] {
    const list         = this.opts.workspaces();
    const primary      = list.find((w) => w.primary) ?? list.find((w) => w.source === "root") ?? list[0];
    const rest         = list.filter((w) => w !== primary).sort((a, b) => depth(a.dir) - depth(b.dir));
    const ordered      = primary ? [primary, ...rest] : rest;
    const out: Mount[] = ordered.map((w) => ({ host: w.dir, readOnly: w.access === "read-only" }));

    for (const w of ordered.filter((x) => x.access === "read-write")) {
      for (const part of PROTECTED_PARTS) {
        const p = join(w.dir, ...part.split("/"));

        if (existsSync(p)) {
          out.push({ host: p, readOnly: true });
        }
      }

      // A hooks folder set with core.hooksPath (`.husky/`, `.githooks/`) runs on the host like `.git/hooks`.
      const hooks = hooksPathIn(w.dir);

      if (hooks && existsSync(hooks) && !out.some((m) => m.host === hooks)) {
        out.push({ host: hooks, readOnly: true });
      }
    }

    const root      = list.find((w) => w.source === "root");
    const worktrees = root ? join(root.dir, ".multifox", "worktrees") : undefined;

    if (root?.access === "read-write" && worktrees && existsSync(worktrees)) {
      out.push({ host: worktrees, readOnly: false });
    }

    return out.filter((m) => toGuest(m.host, this.platform) !== undefined);
  }

  /** Folders created on the host before `create`, so the overlays have something to cover. */
  private prepareHost(): void {
    for (const w of this.opts.workspaces().filter((x) => x.access === "read-write")) {
      const hooks = hooksPathIn(w.dir);

      for (const part of [...CREATE_FIRST.map((p) => join(w.dir, p)), ...(hooks ? [hooks] : [])]) {
        try {
          mkdirSync(part, { recursive: true });
        } catch {
          // a read-only file system or a file of that name: it just gets no overlay
        }
      }
    }

    const root = this.opts.workspaces().find((w) => w.source === "root");

    if (root?.access === "read-write") {
      try {
        mkdirSync(join(root.dir, ".multifox", "worktrees"), { recursive: true });
      } catch {
        // no worktree mount then
      }
    }
  }

  /** Everything besides the mounts that needs a rebuild when it changes. */
  private fingerprint(): string {
    const c = this.config;

    return createHash("sha256")
      .update(
        JSON.stringify({
          // The backend that runs it (an old "auto" setting reads as sbx, so it gives the same sandbox).
          backend:  this.opts.backend.kind,
          template: c.template,
          allow:    [...c.network.allow].sort(),
          deny:     [...c.network.deny].sort(),
          ...(this.opts.backend.kind === "docker" ? { network: c.docker.network } : {}),
        }),
      )
      .digest("hex")
      .slice(0, 16);
  }

  private record(): CreateRecord | undefined {
    const r = readJson<CreateRecord>(this.recordFile);

    return r?.name === this.name && Array.isArray(r.mounts) ? r : undefined;
  }

  /**
   * Whether the sandbox has the folders the workspaces ask for: it was created with exactly these
   * mounts, and sbx still reports each of them. Mounts sbx adds itself are ignored.
   */
  mountsMatch(have: Mount[] | undefined, want: Mount[] = this.mounts()): boolean {
    const key = (m: Mount) =>
      `${this.platform === "win32" || this.platform === "darwin" ? m.host.toLowerCase() : m.host}|${m.readOnly}`;

    const wanted  = new Set(want.map(key));
    const created = new Set((this.record()?.mounts ?? []).map(key));

    if (created.size !== wanted.size || [...created].some((k) => !wanted.has(k))) {
      return false;
    }

    const reported = new Set((have ?? []).map(key));

    return !have?.length || [...wanted].every((k) => reported.has(k));
  }

  // ── lock file: which MultiFox windows use the sandbox ──────────────
  private get lockFile(): string {
    return join(this.opts.stateDir, "sandbox.lock");
  }

  private get recordFile(): string {
    return join(this.opts.stateDir, "sandbox.json");
  }

  private readLock(): number[] {
    const pids = readJson<LockFile>(this.lockFile)?.pids;

    return Array.isArray(pids) ? pids.filter((p) => Number.isInteger(p) && p > 0) : [];
  }

  private writeLock(pids: number[]): void {
    try {
      writeJson(this.lockFile, { pids: [...new Set(pids)] });
    } catch {
      // state folder not writable: one window is still handled right
    }
  }

  private register(): void {
    this.writeLock([...this.readLock().filter((p) => this.alive(p)), this.pid]);
  }

  private release(): void {
    this.writeLock(this.readLock().filter((p) => p !== this.pid && this.alive(p)));
  }

  /** Other live MultiFox windows using this sandbox. */
  otherOwners(): number[] {
    return this.readLock().filter((p) => p !== this.pid && this.alive(p));
  }

  // ── lifecycle ──────────────────────────────────────────────────────
  /**
   * Called before an agent starts. Returns where it runs: in the sandbox, or on the host (sandbox
   * mode off, unavailable here, or turned off for this session). Throws when the agent must not
   * start: `sandbox.required` without a sandbox, or "stop" chosen after a failed start.
   */
  ensure(): Promise<"sandbox" | "host"> {
    if (!this.enabled) {
      if (this.config.required) {
        return Promise.reject(new Error("sandbox.required is set, so agents only run in the sandbox"));
      }

      return Promise.resolve("host");
    }

    if (this.active) {
      return Promise.resolve("sandbox");
    }

    this.ensureP ??= this.ensureOnce().finally(() => (this.ensureP = undefined));

    return this.ensureP;
  }

  /**
   * Not available (not installed, not set up, not supported here) and failed to start are handled
   * the same way: MultiFox never falls back by itself, not to the host and not to another backend.
   * It asks (retry, run without sandbox for this session, stop); without anyone to ask, it stops.
   */
  private async ensureOnce(): Promise<"sandbox" | "host"> {
    let recheck = false;

    for (;;) {
      const s        = await this.support(recheck);
      const notReady = s.state !== "ready";
      let reason: string;

      if (notReady) {
        this.unavailable(s);
        reason = `${s.backend} is not available: ${supportReason(s)}`;
      } else {
        try {
          await this.start();

          return "sandbox";
        } catch (err) {
          reason = (err as Error).message;
        }
      }

      const allowHost = !this.config.required;
      const choice    = this.onStartFailure ? await this.onStartFailure(reason, allowHost) : "stop";

      if (choice === "retry") {
        recheck = notReady;

        continue;
      }

      if (choice === "host" && allowHost) {
        this.sessionMode = false;
        this.setState("off");
        this.opts.notify("Sandbox off for this session: agents run without it.");

        return "host";
      }

      throw new Error(
        notReady && this.config.required
          ? `sandbox.required is set, but the sandbox is not available: ${supportReason(s)}`
          : `The sandbox did not start: ${reason}`,
      );
    }
  }

  /**
   * Create, rebuild or start the sandbox, and provision it. The sandbox is rebuilt when its folders
   * or settings no longer match, unless another MultiFox window is using it.
   */
  async start(): Promise<void> {
    const backend = this.opts.backend;

    this.setState("starting");

    try {
      this.register();
      this.owned = true;

      let info: VmInfo | undefined = await backend.status(this.name);
      const want                   = this.mounts();

      const differs =
        !!info && (!this.mountsMatch(info.mounts, want) || this.record()?.fingerprint !== this.fingerprint());

      if (info && differs) {
        if (this.otherOwners().length) {
          this.stale = true;

          this.opts.notify(
            "The workspaces or sandbox settings changed, but another MultiFox window uses the sandbox: it keeps its old folders until all windows close.",
          );
        } else {
          this.opts.notify(
            "The workspaces or sandbox settings changed: rebuilding the sandbox (your files stay; packages installed inside it are lost).",
          );

          await backend.rm(this.name);

          info = undefined;
        }
      }

      if (!info) {
        this.prepareHost();

        const mounts = this.mounts();

        await backend.create({
          name: this.name,
          mounts,
          template:     this.config.template ?? undefined,
          denyNetwork:  this.config.network.deny,
          allowNetwork: this.config.network.allow,
        });
        await backend.allowNetwork(this.name, this.config.network.allow);

        const record: CreateRecord = {
          name:        this.name,
          fingerprint: this.fingerprint(),
          mounts,
          createdAt: Date.now(),
        };

        writeJson(this.recordFile, record);
        this.stale = false;
      } else if (info.state !== "running") {
        await backend.start(this.name);
      }

      await this.provision();

      this.startedAt = Date.now();
      this.setState("running");
      this.keepAwake();
      this.guardGit();
    } catch (err) {
      this.setState("error", (err as Error).message);

      throw err;
    }
  }

  /** Install Node and the Copilot runtime into the guest once (a stamp file records the versions). */
  private async provision(): Promise<void> {
    const backend = this.opts.backend;

    const look = await backend.exec(this.name, [
      "sh",
      "-c",
      'echo "$HOME"; uname -m; cat "$HOME/.local/mfox/stamp.json" 2>/dev/null || true',
    ]);

    if (look.code !== 0) {
      throw new Error(`the sandbox does not answer (${look.stderr.trim() || `exit ${look.code}`})`);
    }

    const [home = "/home/agent", machine = "", stampText = ""] = look.stdout.split(/\r?\n/);
    const arch = /^(aarch64|arm64)$/.test(machine.trim()) ? "arm64" : "x64";
    const base = this.opts.provision === undefined ? defaultProvision() : this.opts.provision;

    // The sbx kit ships Claude Code; a plain container gets it installed.
    const spec = base && { ...base, claude: backend.kind === "docker" ? (base.claude ?? "") : "" };

    if (spec) {
      let stamp: Partial<ProvisionSpec> = {};

      try {
        stamp = JSON.parse(stampText) as ProvisionSpec;
      } catch {
        stamp = {};
      }

      if (stamp.node !== spec.node || stamp.copilot !== spec.copilot || (stamp.claude ?? "") !== spec.claude) {
        this.opts.notify(
          `Setting up the sandbox: installing Node${spec.claude ? ", Claude Code" : ""} and the Copilot runtime (first start only)…`,
        );

        const r = await backend.exec(this.name, ["sh", "-c", PROVISION_SCRIPT], {
          env:       [`MFOX_NODE=${spec.node}`, `MFOX_COPILOT=${spec.copilot}`, `MFOX_CLAUDE=${spec.claude}`],
          timeoutMs: 10 * 60_000,
        });

        if (r.code !== 0) {
          throw new Error(
            `installing Node/Copilot${spec.claude ? "/Claude Code" : ""} in the sandbox failed: ${(r.stderr || r.stdout).trim().split("\n").slice(-2).join(" ") || `exit ${r.code}`}`,
          );
        }
      }
    }

    const dir = `${home}/.local/mfox`;

    this.guest = {
      home,
      node: `${dir}/node/bin/node`,
      path: spec && spec.claude ? `${dir}/node/bin:${dir}/claude/node_modules/.bin` : `${dir}/node/bin`,
      copilotRuntime:
        spec && spec.copilot
          ? `${dir}/copilot/node_modules/@github/copilot-sdk-linux-${arch}/prebuilds/linux-${arch}/copilot-runtime`
          : "",
    };
  }

  /** A long-lived process inside the sandbox; it is ended when the sandbox stops or MultiFox exits. */
  spawn(argv: string[], opts: ExecOptions = {}): SandboxProcess {
    const p = this.opts.backend.spawn(this.name, argv, { ...opts, env: [...this.envArgs(), ...(opts.env ?? [])] });

    this.procs.add(p);
    void p.exited.then(() => this.procs.delete(p));

    return p;
  }

  private async killProcs(): Promise<void> {
    this.keeper = undefined;

    await Promise.all([...this.procs].map((p) => p.kill().catch(() => undefined)));

    this.procs.clear();
  }

  /**
   * sbx stops a sandbox ~30 s after its last exec session ends, even while MultiFox still uses it
   * (an agent between turns holds no session). One idle session keeps it running until MultiFox
   * stops it. A Docker container keeps running by itself.
   */
  private keepAwake(): void {
    if (this.opts.backend.kind !== "sbx" || this.keeper || !this.active) {
      return;
    }

    try {
      const p = this.opts.backend.spawn(this.name, ["sleep", "infinity"]);

      this.keeper = p;
      this.procs.add(p);

      void p.exited.then(() => {
        this.procs.delete(p);

        if (this.keeper === p) {
          this.keeper = undefined;
        }
      });
    } catch {
      // sbx could not be started: the poll notices when the sandbox stops
    }
  }

  /** The workspaces changed: the running sandbox still has the old folders. */
  workspacesChanged(): void {
    if (!this.active || this.stale) {
      return;
    }

    void this.opts.backend
      .status(this.name)
      .then((info) => {
        if (info && !this.mountsMatch(info.mounts)) {
          this.stale = true;

          this.opts.notify(
            "The workspaces changed; the sandbox still has the old folders. Rebuild it with /sandbox rebuild (or it is rebuilt when MultiFox starts next).",
          );

          this.emit("stale");
        }
      })
      .catch(() => undefined);
  }

  /** The sandbox runs with folders that no longer match the workspaces. */
  get isStale(): boolean {
    return this.stale;
  }

  /** Watch the read-write workspaces' git folders while the sandbox runs (see GitGuard). */
  private guardGit(): void {
    this.unguardGit();

    const dirs = this.opts
      .workspaces()
      .filter((w) => w.access === "read-write")
      .map((w) => w.dir);

    this.gitGuard = new GitGuard(dirs, (m) => this.opts.notify(`⚠ ${m}`));
    this.gitGuard.start();
  }

  private unguardGit(): void {
    this.gitGuard?.stop();
    this.gitGuard = undefined;
  }

  /** Stop the sandbox now (other windows' agents lose it too). */
  async stop(): Promise<void> {
    this.unguardGit();

    await this.killProcs();

    if ((await this.opts.backend.status(this.name))?.state === "running") {
      await this.opts.backend.stop(this.name);
    }

    this.startedAt = undefined;
    this.setState(this.enabled ? "stopped" : "off");
  }

  /** Stop and start again (same folders; a rebuild is `rebuild()`). */
  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  /**
   * Look whether the sandbox this window uses still runs (it can be stopped from outside, e.g. by
   * `sbx stop`, or crash). Returns true when it was lost: its processes are gone, the state is
   * "stopped", and a "lost" event says so. Cheap when the sandbox is not in use.
   */
  async poll(): Promise<boolean> {
    if (!this.active) {
      return false;
    }

    let info: VmInfo | undefined;

    try {
      info = await this.opts.backend.status(this.name);
    } catch {
      return false; // sbx itself did not answer: try again at the next poll
    }

    if (!this.active) {
      return false;
    }

    if (info?.state === "running") {
      // The idle session ended (sbx was restarted, …): open a new one before sbx stops the sandbox.
      this.keepAwake();
      this.gitGuard?.check();

      return false;
    }

    this.unguardGit();
    this.startedAt = undefined;

    if (!info) {
      this.guest = undefined;
    }

    // Listeners pause the agents first, so ending their processes is not taken for an error.
    this.setState("stopped", info ? "stopped from outside MultiFox" : "removed from outside MultiFox");
    this.emit("lost", this.error);

    await this.killProcs();

    return true;
  }

  /** Delete the sandbox; host files are kept. */
  async remove(): Promise<void> {
    this.unguardGit();

    await this.killProcs();

    if (await this.opts.backend.status(this.name)) {
      await this.opts.backend.rm(this.name);
    }

    this.guest     = undefined;
    this.startedAt = undefined;
    this.stale     = false;
    this.setState(this.enabled ? "stopped" : "off");
  }

  /** Remove and create again with the current workspaces. */
  async rebuild(): Promise<void> {
    if (this.otherOwners().length) {
      throw new Error("Another MultiFox window uses this sandbox; close it first, then rebuild.");
    }

    await this.remove();
    await this.start();
  }

  /**
   * MultiFox closes: end its processes and, when no other window uses the sandbox, apply
   * `onExit` (stop by default).
   */
  async shutdown(): Promise<void> {
    if (!this.owned) {
      return;
    }

    this.owned = false;
    this.unguardGit();

    await this.killProcs();

    this.release();

    if (this.otherOwners().length) {
      return;
    }

    try {
      if (this.config.onExit === "stop") {
        await this.opts.backend.stop(this.name);
      } else if (this.config.onExit === "remove") {
        await this.opts.backend.rm(this.name);
      }
    } catch {
      // already stopped or gone
    }

    this.startedAt = undefined;
    this.setState(this.enabled ? "stopped" : "off");
  }

  /** In the `exit` event (nothing can be awaited): stop it from a detached process. */
  exitFallback(): void {
    if (!this.owned) {
      return;
    }

    this.owned = false;
    this.release();

    if (!this.otherOwners().length && this.config.onExit !== "keep") {
      this.opts.backend.stopDetached(this.name);
    }
  }

  /**
   * A MultiFox that was killed could not stop its sandbox. When the lock names no live window and
   * sandbox mode is off now, stop it (with sandbox mode on it is reused at first use).
   */
  async reconcile(): Promise<"none" | "stopped" | "kept"> {
    if (!existsSync(this.lockFile)) {
      return "none";
    }

    const live = this.readLock().filter((p) => this.alive(p));

    this.writeLock(live);

    if (live.length) {
      return "kept";
    }

    const info = await this.opts.backend.status(this.name);

    if (!info || info.state !== "running") {
      return "none";
    }

    if (this.enabled || this.config.onExit === "keep") {
      return "kept";
    }

    await this.opts.backend.stop(this.name);

    this.opts.notify(`Stopped sandbox ${this.name}, left running by an earlier MultiFox session.`);

    return "stopped";
  }

  /** One line for notices and `multifox status`. */
  describe(): string {
    return this._state === "unavailable" || this._state === "error"
      ? `sandbox: ${this._state} (${this.error ?? "unknown"})`
      : `sandbox: ${this._state}`;
  }
}

function depth(dir: string): number {
  return resolve(dir).split(sep).filter(Boolean).length;
}
