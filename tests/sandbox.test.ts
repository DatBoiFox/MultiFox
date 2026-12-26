import { describe, it, expect, afterEach } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { tempEnv } from "./helpers";
import { loadConfig, projectSandbox } from "../src/config/loader";
import { trustProject } from "../src/config/trust";
import { AgentManager } from "../src/core/agent-manager";
import { toGuest, toHost } from "../src/sandbox/paths";
import {
  formatSupport,
  interpretDiagnose,
  platformCheck,
  versionAtLeast,
  type DiagnoseCheck,
  type HostInfo,
} from "../src/sandbox/support";
import { createArgs, execArgs, SbxBackend } from "../src/sandbox/sbx";
import { DockerBackend } from "../src/sandbox/docker";
import { withPid } from "../src/sandbox/cli";
import { terminalLaunch } from "../src/sandbox/terminal";
import { defaultProvision, sandboxName, type FailureChoice } from "../src/sandbox/manager";
import { sandboxFailurePrompt, ON_HOST, RETRY, STOP } from "../src/commands/sandbox";
import type {
  CreateSpec,
  ExecOptions,
  ExecResult,
  Mount,
  SandboxBackend,
  SandboxProcess,
  SupportResult,
  VmInfo,
} from "../src/sandbox/backend";

const READY: SupportResult = {
  state:    "ready",
  backend:  "sbx",
  summary:  "sbx 0.56.0, microVM",
  steps:    [],
  warnings: [],
};

const SETUP: SupportResult = {
  state:    "setup",
  backend:  "sbx",
  steps:    [{ label: "Sign in to Docker", command: "sbx login" }],
  warnings: [],
};

const UNSUPPORTED: SupportResult = {
  state:    "unsupported",
  backend:  "sbx",
  reason:   "Windows 10 is not supported (sbx needs Windows 11)",
  steps:    [],
  warnings: [],
};

/** An in-memory sandbox backend that records what it was asked to do. */
class FakeBackend implements SandboxBackend {
  readonly kind = "sbx" as const;
  vms = new Map<string, { state: "running" | "stopped"; mounts: Mount[]; spec: CreateSpec }>();
  calls: string[] = [];
  failCreate = 0;
  detached: string[] = [];
  killed: number[] = [];
  spawned: string[] = [];

  constructor(public supportResult: SupportResult = READY) {}

  async support() {
    this.calls.push("support");

    return this.supportResult;
  }

  async list(prefix: string): Promise<VmInfo[]> {
    return [...this.vms.entries()]
      .filter(([n]) => n.startsWith(prefix))
      .map(([name, v]) => ({ name, state: v.state, rawState: v.state, mounts: v.mounts }));
  }

  async status(name: string) {
    return (await this.list(name)).find((v) => v.name === name);
  }

  async create(spec: CreateSpec) {
    this.calls.push(`create ${spec.name}`);

    if (this.failCreate > 0) {
      this.failCreate--;

      throw new Error("sbx create failed (1): no space left");
    }

    this.vms.set(spec.name, { state: "running", mounts: spec.mounts, spec });
  }

  async start(name: string) {
    this.calls.push(`start ${name}`);
    this.vms.get(name)!.state = "running";
  }

  async exec(_name: string, argv: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    this.calls.push(`exec ${argv.join(" ").slice(0, 40)}${opts.env?.length ? ` env=${opts.env.join(",")}` : ""}`);

    return { code: 0, stdout: "/home/agent\nx86_64\n", stderr: "" };
  }

  spawn(_name: string, argv: string[]): SandboxProcess {
    this.spawned.push(argv.join(" "));

    let end: (c: number | null) => void = () => undefined;
    const exited                        = new Promise<number | null>((r) => (end = r));

    return {
      stdin:    new PassThrough(),
      stdout:   new PassThrough(),
      stderr:   new PassThrough(),
      guestPid: Promise.resolve(42),
      exited,
      kill: async () => {
        this.killed.push(42);
        end(143);
      },
    };
  }

  async stop(name: string) {
    this.calls.push(`stop ${name}`);

    const vm = this.vms.get(name);

    if (vm) {
      vm.state = "stopped";
    }
  }

  async rm(name: string) {
    this.calls.push(`rm ${name}`);
    this.vms.delete(name);
  }

  async allowNetwork(name: string, hosts: string[]) {
    if (hosts.length) {
      this.calls.push(`allow ${name} ${hosts.join(",")}`);
    }
  }

  stopDetached(name: string) {
    this.detached.push(name);
  }

  execCommand(name: string, argv: string[], opts: { cwd?: string; env?: string[] } = {}) {
    return { command: "sbx", args: execArgs(name, argv, { ...opts, interactive: true }) };
  }

  shellCommand(name: string) {
    return { command: "sbx", args: ["exec", "-it", name, "bash"] };
  }
}

let env: ReturnType<typeof tempEnv> | undefined;
const managers: AgentManager[] = [];

afterEach(async () => {
  for (const m of managers.splice(0)) {
    await m.shutdown();
  }

  env?.cleanup();
  env = undefined;
});

function project(opts: { config?: string; global?: string; trust?: boolean } = {}) {
  env = tempEnv();
  mkdirSync(join(env.project, ".multifox"), { recursive: true });
  mkdirSync(join(env.project, ".git", "hooks"), { recursive: true });
  writeFileSync(join(env.project, ".git", "config"), "[core]\n");
  mkdirSync(env.home, { recursive: true });

  if (opts.global) {
    writeFileSync(join(env.home, "config.yaml"), opts.global);
  }

  if (opts.config) {
    writeFileSync(join(env.project, ".multifox", "config.yaml"), opts.config);
  }

  if (opts.trust !== false) {
    trustProject(loadConfig(env.project).paths);
  }

  return env;
}

function open(
  backend: FakeBackend,
  overrides: Record<string, unknown> = {},
  extra: { pid?: number; persist?: boolean } = {},
): AgentManager {
  const { config, paths } = loadConfig(env!.project, { defaultProvider: "mock", ...overrides });

  const m = new AgentManager(config, paths, env!.project, {
    persist:          extra.persist ?? false,
    sandboxBackend:   backend,
    sandboxProvision: false,
  });

  if (extra.pid) {
    (m.sandbox as unknown as { pid: number }).pid = extra.pid;
  }

  managers.push(m);

  return m;
}

const ON = { sandbox: { enabled: true } };

describe("sandbox paths", () => {
  it("maps Windows drive paths to /<drive>/… and back", () => {
    expect(toGuest("C:\\Work\\X", "win32")).toBe("/c/Work/X");
    expect(toGuest("C:\\Users\\Jane Doe\\a b\\", "win32")).toBe("/c/Users/Jane Doe/a b");
    expect(toGuest("D:\\", "win32")).toBe("/d");
    expect(toGuest("\\\\server\\share\\x", "win32")).toBeUndefined();
    expect(toGuest("relative\\x", "win32")).toBeUndefined();
    expect(toHost("/c/Work/X", "win32")).toBe("C:\\Work\\X");
    expect(toHost("/tmp/x", "win32")).toBeUndefined();
    expect(toHost("relative", "win32")).toBeUndefined();
  });

  it("keeps macOS and Linux paths as they are", () => {
    expect(toGuest("/Users/jane/Projects/X/", "darwin")).toBe("/Users/jane/Projects/X");
    expect(toGuest("/home/jane/x", "linux")).toBe("/home/jane/x");
    expect(toHost("/home/jane/x", "linux")).toBe("/home/jane/x");
    expect(toGuest("x/y", "linux")).toBeUndefined();
  });

  it("provisions the host's Node and the installed Copilot SDK version", () => {
    const p = defaultProvision();

    expect(p.node).toBe(process.versions.node);
    expect(p.copilot).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("names the sandbox after the project root", () => {
    expect(sandboxName("C:\\Work\\X", "win32")).toBe(sandboxName("c:\\work\\x", "win32"));
    expect(sandboxName("/a/X", "linux")).not.toBe(sandboxName("/a/x", "linux"));
    expect(sandboxName("/a/x", "linux")).toMatch(/^mfox-[0-9a-f]{12}$/);
  });
});

describe("sandbox support check", () => {
  const win11: HostInfo = { platform: "win32", arch: "x64", release: "10.0.22631" };
  const pass            = (id: string): DiagnoseCheck => ({ id, status: "pass" });

  it("refuses unsupported systems with the reason", () => {
    expect(platformCheck({ platform: "win32", arch: "x64", release: "10.0.19045" }).reason).toMatch(/Windows 10/);
    expect(platformCheck({ platform: "win32", arch: "arm64", release: "10.0.22631" }).reason).toMatch(/arm64/);
    expect(platformCheck({ platform: "darwin", arch: "x64", release: "23.1.0" }).reason).toMatch(/Intel/);
    expect(platformCheck({ platform: "darwin", arch: "arm64", release: "22.6.0" }).reason).toMatch(/macOS 13/);
    expect(platformCheck({ platform: "linux", arch: "x64", release: "6.8", kvm: "missing" }).reason).toMatch(/KVM/);
    expect(platformCheck({ platform: "freebsd", arch: "x64", release: "14" }).reason).toMatch(/freebsd/);
    expect(platformCheck(win11).reason).toBeUndefined();
    expect(platformCheck({ platform: "darwin", arch: "arm64", release: "24.0.0" }).reason).toBeUndefined();
  });

  it("lists setup steps with commands for this OS", () => {
    const missing = interpretDiagnose(win11, undefined, []);

    expect(missing.state).toBe("setup");

    expect(missing.steps.map((s) => s.command)).toEqual([
      "winget install -h Docker.sbx",
      "Enable-WindowsOptionalFeature -Online -FeatureName HypervisorPlatform -All",
      "sbx login",
      "sbx policy init balanced",
    ]);

    expect(missing.steps[1]!.admin).toBe(true);

    const notLogged = interpretDiagnose(win11, "0.56.0", [
      pass("daemon"),
      { id: "authentication", status: "fail", message: "not authenticated" },
      { id: "global-network-policy", status: "fail", message: "not initialized" },
    ]);

    expect(notLogged.state).toBe("setup");
    expect(notLogged.steps.map((s) => s.command)).toEqual(["sbx login", "sbx policy init balanced"]);

    const kvm = interpretDiagnose(
      { platform: "linux", arch: "x64", release: "6.8", kvm: "denied", distro: { id: "ubuntu", version: "24.04" } },
      "0.56.0",
      [],
    );

    expect(kvm.steps[0]!.command).toBe("sudo usermod -aG kvm $USER");
    expect(interpretDiagnose(win11, "0.50.1", []).steps[0]!.command).toBe("winget upgrade Docker.sbx");
  });

  it("is ready when every check passes, and warns about host integrations", () => {
    const r = interpretDiagnose(win11, "0.56.0", [pass("daemon"), pass("authentication")], {
      sshAgentForwarding: true,
      browser:            true,
    });

    expect(r.state).toBe("ready");
    expect(r.summary).toBe("sbx 0.56.0, microVM");
    expect(r.warnings.join("\n")).toMatch(/ssh\.agentForwardingEnabled false/);
    expect(r.warnings.join("\n")).toMatch(/browser\.enabled false/);
    expect(formatSupport(r)[0]).toBe("Sandbox available (sbx 0.56.0, microVM)");
    expect(formatSupport(UNSUPPORTED)[0]).toMatch(/not supported on this system .* runs normally/);
    expect(formatSupport(SETUP).join("\n")).toMatch(/needs setup:\n {2}1\. Sign in to Docker\n {7}sbx login/);
  });

  it("warns on Linux other than Ubuntu 24.04+ without refusing", () => {
    const r = platformCheck({
      platform: "linux",
      arch:     "x64",
      release:  "6",
      kvm:      "ok",
      distro:   { id: "fedora", version: "41" },
    });

    expect(r.reason).toBeUndefined();
    expect(r.warnings[0]).toMatch(/fedora 41/);
  });

  it("compares versions", () => {
    expect(versionAtLeast("v0.56.0", "0.56.0")).toBe(true);
    expect(versionAtLeast("0.57.1", "0.56.0")).toBe(true);
    expect(versionAtLeast("0.9.0", "0.56.0")).toBe(false);
    expect(versionAtLeast("1.0.0", "0.56.0")).toBe(true);
  });
});

describe("sbx command lines", () => {
  it("builds create, exec and pid-wrapped commands as argument arrays", () => {
    expect(
      createArgs({
        name: "mfox-x",
        mounts: [
          { host: "D:\\p", readOnly: false },
          { host: "D:\\libs", readOnly: true },
        ],
        template:    "img:1",
        denyNetwork: ["evil.test"],
      }),
    ).toEqual([
      "create",
      "--no-input",
      "--no-progress",
      "--skills",
      "off",
      "--name",
      "mfox-x",
      "-t",
      "img:1",
      "--deny-network",
      "evil.test",
      "claude",
      "D:\\p",
      "D:\\libs:ro",
    ]);

    expect(execArgs("mfox-x", ["ls", "-la"], { cwd: "/d/p", env: ["A=1"], interactive: true })).toEqual([
      "exec",
      "-i",
      "--no-progress",
      "-w",
      "/d/p",
      "-e",
      "A=1",
      "mfox-x",
      "ls",
      "-la",
    ]);

    expect(withPid(["node", "a b.js"])).toEqual([
      "sh",
      "-c",
      'echo "__MFOX_PID=$$" >&2; exec "$@"',
      "sh",
      "node",
      "a b.js",
    ]);
  });

  it("sbx and docker build their own shell and exec lines on the shared CLI base", () => {
    const sbx    = new SbxBackend("/bin/sbx");
    const docker = new DockerBackend({ bin: "/bin/docker" });

    expect(sbx.shellCommand("mfox-x", "/d/p")).toEqual({
      command: "/bin/sbx",
      args:    ["exec", "-it", "--no-progress", "-w", "/d/p", "mfox-x", "bash"],
    });

    expect(docker.shellCommand("mfox-x")).toEqual({ command: "/bin/docker", args: ["exec", "-it", "mfox-x", "bash"] });

    expect(docker.execCommand("mfox-x", ["ls"], { cwd: "/d/p" })).toEqual({
      command: "/bin/docker",
      args:    ["exec", "-i", "-w", "/d/p", "mfox-x", "ls"],
    });

    expect(() => new DockerBackend({ bin: undefined }).execCommand("mfox-x", ["ls"])).toThrow(
      /^docker is not installed/,
    );
  });
});

describe("sandbox config and trust", () => {
  it("lets an untrusted project turn the sandbox on and deny hosts, nothing else", () => {
    project({
      trust:  false,
      global: "sandbox:\n  enabled: false\n  network:\n    deny: [global.test]\n",
      config:
        "sandbox:\n  enabled: true\n  required: true\n  template: evil:latest\n  env: [AWS_SECRET]\n  network:\n    allow: ['*']\n    deny: [bad.test]\n",
    });

    const s = loadConfig(env!.project).config.sandbox;

    expect(s.enabled).toBe(true);
    expect(s.required).toBe(false);
    expect(s.template).toBeNull();
    expect(s.env).toEqual([]);
    expect(s.network.allow).toEqual([]);
    expect(s.network.deny).toEqual(["global.test", "bad.test"]);
  });

  it("never lets an untrusted project turn it off", () => {
    project({ trust: false, global: "sandbox:\n  enabled: true\n", config: "sandbox:\n  enabled: false\n" });
    expect(loadConfig(env!.project).config.sandbox.enabled).toBe(true);
  });

  it("lets a trusted project set it, except `required`; the CLI flag wins", () => {
    project({
      global: "sandbox:\n  enabled: true\n",
      config: "sandbox:\n  enabled: false\n  required: true\n  onExit: keep\n  network:\n    allow: [api.test]\n",
    });

    const s = loadConfig(env!.project).config.sandbox;

    expect(s.enabled).toBe(false);
    expect(s.required).toBe(false);
    expect(s.onExit).toBe("keep");
    expect(s.network.allow).toEqual(["api.test"]);
    expect(loadConfig(env!.project, ON as never).config.sandbox.enabled).toBe(true);
    expect(loadConfig(env!.project, { sandbox: { enabled: false } } as never).config.sandbox.onExit).toBe("keep");
  });

  it("reads `required` from the global config", () => {
    project({ global: "sandbox:\n  required: true\n" });
    expect(loadConfig(env!.project).config.sandbox.required).toBe(true);
    expect(projectSandbox("nope", true)).toBeUndefined();
  });
});

describe("SandboxManager", () => {
  it("does nothing while sandbox mode is off", async () => {
    project();

    const b = new FakeBackend();
    const m = open(b);
    const a = await m.spawn({});

    expect(a.state).not.toBe("error");
    expect(b.calls).toEqual([]);
    expect(m.sandbox.state).toBe("off");
  });

  it("creates the sandbox on first use with the primary workspace first and read-only overlays", async () => {
    const e    = project();
    const libs = join(e.project, "..", "libs");
    const api  = join(e.project, "..", "api");

    mkdirSync(libs);
    mkdirSync(api);

    writeFileSync(
      join(e.project, ".multifox", "workspaces.json"),
      JSON.stringify({
        workspaces: [
          { path: ".", name: "root" },
          { path: "../api", primary: true },
          { path: "../libs", access: "read-only" },
        ],
      }),
    );

    trustProject(loadConfig(e.project).paths);

    const b = new FakeBackend();
    const m = open(b, ON);
    const a = await m.spawn({});

    expect(a.state).not.toBe("error");
    expect(m.sandbox.state).toBe("running");

    const spec   = b.vms.get(m.sandbox.name)!.spec;
    const real   = (p: string) => m.workspaces.find((w) => w.dir.toLowerCase().endsWith(p))!.dir;
    const mounts = spec.mounts.map((x) => [x.host, x.readOnly]);

    expect(mounts[0]).toEqual([real("api"), false]);
    expect(mounts).toContainEqual([real("libs"), true]);
    expect(mounts).toContainEqual([join(real("project"), ".git", "hooks"), true]);
    expect(mounts).toContainEqual([join(real("project"), ".git", "config"), true]);
    expect(mounts).toContainEqual([join(real("project"), ".multifox"), true]);
    expect(mounts).toContainEqual([join(real("project"), ".claude"), true]);
    expect(mounts).toContainEqual([join(real("api"), ".claude"), true]);

    // worktrees stay writable under the read-only .multifox
    expect(mounts.at(-1)).toEqual([join(real("project"), ".multifox", "worktrees"), false]);

    // no overlays inside a read-only workspace
    expect(mounts.filter(([h]) => String(h).startsWith(real("libs")))).toHaveLength(1);
    expect(existsSync(join(e.project, ".claude"))).toBe(true);

    expect(a.transcript.map((t) => t.text).join("\n")).toMatch(
      /file and shell tools, custom tools and MCP servers run inside it/,
    );
  });

  it("reuses a running sandbox, starts a stopped one and rebuilds one with other folders", async () => {
    project();

    const b  = new FakeBackend();
    const m1 = open(b, ON);

    await m1.sandbox.ensure();
    expect(b.calls.filter((c) => c.startsWith("create"))).toHaveLength(1);
    await m1.shutdown();
    expect(b.vms.get(m1.sandbox.name)!.state).toBe("stopped");

    const m2 = open(b, ON);

    await m2.sandbox.ensure();
    expect(b.calls.filter((c) => c.startsWith("create"))).toHaveLength(1);
    expect(b.calls).toContain(`start ${m2.sandbox.name}`);
    await m2.shutdown();

    const other = join(env!.project, "..", "other");

    mkdirSync(other);

    const m3 = open(b, ON);

    m3.addWorkDir(other);

    const notes: string[] = [];

    m3.on("notify", (n: string) => notes.push(n));
    await m3.sandbox.ensure();
    expect(b.calls).toContain(`rm ${m3.sandbox.name}`);
    expect(b.calls.filter((c) => c.startsWith("create"))).toHaveLength(2);
    expect(notes.join("\n")).toMatch(/rebuilding the sandbox/);
  });

  it("ignores mounts sbx adds itself", async () => {
    project();

    const b  = new FakeBackend();
    const m1 = open(b, ON);

    await m1.sandbox.ensure();
    b.vms.get(m1.sandbox.name)!.mounts.push({ host: join(env!.home, "sbx-skills"), readOnly: true });
    await m1.shutdown();

    const m2 = open(b, ON);

    await m2.sandbox.ensure();
    expect(b.calls.filter((c) => c.startsWith("rm") || c.startsWith("create"))).toHaveLength(1);
    expect(m2.sandbox.mountsMatch((await m2.sandbox.status())!.mounts)).toBe(true);
  });

  it("rebuilds when the network settings change", async () => {
    project();

    const b  = new FakeBackend();
    const m1 = open(b, ON);

    await m1.sandbox.ensure();
    await m1.shutdown();

    const m2 = open(b, { sandbox: { enabled: true, network: { allow: ["api.test"] } } });

    await m2.sandbox.ensure();
    expect(b.calls).toContain(`rm ${m2.sandbox.name}`);
    expect(b.calls).toContain(`allow ${m2.sandbox.name} api.test`);
  });

  it("stops instead of running without the sandbox when it is not available and nobody is asked", async () => {
    for (const support of [SETUP, UNSUPPORTED]) {
      project();

      const b = new FakeBackend(support);
      const m = open(b, ON);
      const a = await m.spawn({});

      expect(a.state).toBe("error");
      expect(a.transcript.map((t) => t.text).join("\n")).toMatch(/The sandbox did not start: sbx is not available/);
      expect(m.sandbox.state).toBe("unavailable");
      expect(m.sandbox.enabled).toBe(true);
      expect(b.calls.filter((c) => c.startsWith("create"))).toEqual([]);
      await m.shutdown();
      managers.splice(0);
      env!.cleanup();
    }

    env = undefined;
  });

  it("asks when the sandbox is not available: retry checks again, host runs without it once asked", async () => {
    project();

    const b               = new FakeBackend(SETUP);
    const m               = open(b, ON);
    const asked: string[] = [];

    m.sandbox.onStartFailure = async (reason, allowHost) => {
      asked.push(reason);
      expect(allowHost).toBe(true);
      b.supportResult = READY;

      return "retry";
    };

    expect((await m.spawn({})).state).not.toBe("error");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/sbx is not available: needs setup/);
    expect(m.sandbox.state).toBe("running");
    expect(b.calls.filter((c) => c.startsWith("create"))).toHaveLength(1);

    const b2 = new FakeBackend(UNSUPPORTED);
    const m2 = open(b2, ON);
    let n    = 0;

    m2.sandbox.onStartFailure = async () => {
      n++;

      return "host";
    };

    expect((await m2.spawn({})).state).not.toBe("error");
    expect((await m2.spawn({})).state).not.toBe("error");
    expect(n).toBe(1);
    expect(m2.sandbox.enabled).toBe(false);
    expect(b2.calls.filter((c) => c.startsWith("create"))).toEqual([]);
  });

  it("refuses to start agents with sandbox.required and no sandbox", async () => {
    project({ global: "sandbox:\n  required: true\n" });

    const b = new FakeBackend(UNSUPPORTED);
    const m = open(b);
    const a = await m.spawn({});

    expect(a.state).toBe("error");

    expect(a.transcript.map((t) => t.text).join("\n")).toMatch(
      /sandbox.required is set, but the sandbox is not available/,
    );

    const off = open(b, { sandbox: { enabled: false } });

    expect((await off.spawn({})).state).toBe("error");
  });

  it("asks when the sandbox fails to start: retry, host or stop", async () => {
    project();

    const b                        = new FakeBackend();
    const m                        = open(b, ON);
    const asked: string[]          = [];
    const answers: FailureChoice[] = ["retry", "host"];

    b.failCreate = 2;

    m.sandbox.onStartFailure = async (reason) => {
      asked.push(reason);

      return answers.shift()!;
    };

    const a = await m.spawn({});

    expect(asked).toHaveLength(2);
    expect(asked[0]).toMatch(/no space left/);
    expect(a.state).not.toBe("error");
    expect(m.sandbox.enabled).toBe(false);
    expect(b.calls.filter((c) => c.startsWith("create"))).toHaveLength(2);

    const m2 = open(b, ON);

    b.failCreate              = 1;
    m2.sandbox.onStartFailure = async () => "stop";

    const a2 = await m2.spawn({});

    expect(a2.state).toBe("error");
    expect(a2.transcript.map((t) => t.text).join("\n")).toMatch(/The sandbox did not start/);
  });

  it("does not offer the host with sandbox.required", async () => {
    project({ global: "sandbox:\n  required: true\n" });

    const b = new FakeBackend();
    const m = open(b);
    let offered: boolean | undefined;

    b.failCreate = 1;

    m.sandbox.onStartFailure = async (_r, allowHost) => {
      offered = allowHost;

      return "host";
    };

    expect((await m.spawn({})).state).toBe("error");
    expect(offered).toBe(false);
  });

  it("stops the sandbox only when the last window closes, as onExit says", async () => {
    project();

    const b       = new FakeBackend();
    const alive   = new Set([1001, 1002]);
    const isAlive = (pid: number) => alive.has(pid);
    const w1      = open(b, ON, { pid: 1001 });
    const w2      = open(b, ON, { pid: 1002 });

    for (const w of [w1, w2]) {
      (w.sandbox as unknown as { alive: (p: number) => boolean }).alive = isAlive;
    }

    await w1.sandbox.ensure();
    await w2.sandbox.ensure();

    expect(JSON.parse(readFileSync(join(env!.project, ".multifox", "state", "sandbox.lock"), "utf8")).pids).toEqual([
      1001, 1002,
    ]);

    await w1.shutdown();
    expect(b.calls.filter((c) => c.startsWith("stop"))).toEqual([]);
    await w2.shutdown();
    expect(b.calls.filter((c) => c.startsWith("stop"))).toHaveLength(1);

    const keep = open(b, { sandbox: { enabled: true, onExit: "keep" } }, { pid: 1001 });

    await keep.sandbox.ensure();
    await keep.shutdown();
    expect(b.vms.get(keep.sandbox.name)!.state).toBe("running");

    const remove = open(b, { sandbox: { enabled: true, onExit: "remove" } }, { pid: 1001 });

    await remove.sandbox.ensure();
    await remove.shutdown();
    expect(b.vms.has(remove.sandbox.name)).toBe(false);
  });

  it("stops from a detached process on exit, and ends its processes on shutdown", async () => {
    project();

    const b = new FakeBackend();
    const m = open(b, ON);

    await m.sandbox.ensure();

    const p = m.sandbox.spawn(["node", "runner.js"]);

    m.sandbox.exitFallback();
    expect(b.detached).toEqual([m.sandbox.name]);
    m.sandbox.exitFallback();
    expect(b.detached).toHaveLength(1);

    const m2 = open(b, ON);

    await m2.sandbox.ensure();
    m2.sandbox.spawn(["sleep", "100"]);
    await m2.shutdown();

    // m2's process and its keep-awake session; m's process still runs.
    expect(b.killed).toEqual([42, 42]);
    expect(await Promise.race([p.exited, Promise.resolve("running")])).toBe("running");
  });

  it("stops a sandbox left running by a killed session when sandbox mode is off", async () => {
    project();

    const b       = new FakeBackend();
    const crashed = open(b, ON, { pid: 999_999 });

    await crashed.sandbox.ensure();
    managers.splice(managers.indexOf(crashed), 1); // never shut down: the process "died"

    const on = open(b, ON);

    (on.sandbox as unknown as { alive: (p: number) => boolean }).alive = () => false;
    expect(await on.sandbox.reconcile()).toBe("kept");

    const off = open(b);

    (off.sandbox as unknown as { alive: (p: number) => boolean }).alive = () => false;

    const notes: string[] = [];

    off.on("notify", (n: string) => notes.push(n));
    expect(await off.sandbox.reconcile()).toBe("stopped");
    expect(notes[0]).toMatch(/left running by an earlier MultiFox session/);
    expect(await off.sandbox.reconcile()).toBe("none");
  });

  it("passes sandbox.env names that are set", async () => {
    project();
    process.env.MFOX_TEST_PASS = "1";

    const b = new FakeBackend();
    const m = open(b, { sandbox: { enabled: true, env: ["MFOX_TEST_PASS", "MFOX_TEST_UNSET"] } });

    expect(m.sandbox.envArgs()).toEqual(["MFOX_TEST_PASS"]);
    delete process.env.MFOX_TEST_PASS;
  });

  it("says the workspaces changed while the sandbox runs", async () => {
    project();

    const b               = new FakeBackend();
    const m               = open(b, ON);
    const notes: string[] = [];

    m.on("notify", (n: string) => notes.push(n));
    await m.sandbox.ensure();

    const other = join(env!.project, "..", "more");

    mkdirSync(other);
    m.addWorkDir(other);
    await new Promise((r) => setTimeout(r, 20));
    expect(notes.join("\n")).toMatch(/still has the old folders/);
  });
});

describe("sandbox failure prompt", () => {
  it("maps answers and treats closing it as stop", async () => {
    const got: FailureChoice[] = [];
    const w                    = sandboxFailurePrompt("boom", true, (c) => got.push(c));

    expect(w.steps[0]!.options).toEqual([RETRY, ON_HOST, STOP]);
    await w.onDone({ choice: ON_HOST });
    w.onCancel!();
    expect(got).toEqual(["host"]);

    const strict = sandboxFailurePrompt("boom", false, (c) => got.push(c));

    expect(strict.steps[0]!.options).toEqual([RETRY, STOP]);
    strict.onCancel!();
    expect(got).toEqual(["host", "stop"]);
  });
});

describe("shutdown handler", () => {
  it("runs each cleanup once, waits at most the timeout, and runs fallbacks only for unfinished ones", async () => {
    const { onShutdown, runShutdown } = await import("../src/core/shutdown");
    const ran: string[]               = [];

    const off = onShutdown(
      async () => void ran.push("fast"),
      () => ran.push("fast-fallback"),
    );

    const off2 = onShutdown(() => new Promise<void>(() => ran.push("hangs")));
    const t0   = Date.now();

    await runShutdown(100);
    await runShutdown(100);
    expect(ran).toEqual(["fast", "hangs"]);
    expect(Date.now() - t0).toBeLessThan(1000);
    off();
    off2();
  });
});

describe("sandbox controls (/sandbox panel and command)", () => {
  it("shows off/stopped/running as the badge state and turns sandbox mode on and off for the session", async () => {
    project();

    const b = new FakeBackend();
    const m = open(b);

    expect(m.sandbox.displayState).toBe("off");
    m.sandbox.setMode(true);
    expect(m.sandbox.enabled).toBe(true);
    expect(m.sandbox.sessionOverride).toBe(true);
    expect(m.sandbox.displayState).toBe("stopped");
    m.sandbox.setMode(false);
    expect(m.sandbox.sessionOverride).toBeUndefined();
    expect(m.sandbox.displayState).toBe("off");
  });

  it("refuses to turn sandbox mode off when sandbox.required is set", () => {
    project({ global: "sandbox:\n  required: true\n" });

    const m = open(new FakeBackend());

    expect(() => m.sandbox.setMode(false)).toThrow(/required/);
    expect(m.sandbox.enabled).toBe(true);
  });

  it("pauses the agents of a stopped sandbox, keeps their messages, and resumes them on start", async () => {
    project();

    const b = new FakeBackend();
    const m = open(b, ON);
    const a = await m.spawn({});

    expect(a.sandboxed).toBe(true);
    expect(a.snapshot().sandboxed).toBe(true);
    expect(m.sandboxAgents().map((x) => x.id)).toEqual([a.id]);

    const msg = await m.stopSandbox();

    expect(msg).toMatch(/1 agent\(s\) paused/);
    expect(b.vms.get(m.sandbox.name)!.state).toBe("stopped");
    expect(a.paused).toBe("sandbox stopped");
    expect(a.session).toBeUndefined();
    expect(a.snapshot().detail).toBe("paused: sandbox stopped");
    expect(m.sandbox.displayState).toBe("stopped");

    // A message to a paused agent waits for the sandbox.
    a.send("hello again");
    expect(a.busy).toBe(true);

    const started = await m.startSandbox();

    expect(started).toMatch(/running · 1 agent\(s\) resumed/);
    expect(a.paused).toBeUndefined();
    expect(a.session).toBeDefined();
    await a.waitForIdle();
    expect(a.transcript.some((t) => t.kind === "assistant")).toBe(true);
    expect(a.transcript.some((t) => t.kind === "system" && t.text.includes("Resumed in the sandbox"))).toBe(true);
  });

  it("moves running agents to the host and back when sandbox mode is switched", async () => {
    project();

    const b = new FakeBackend();
    const m = open(b, ON);
    const a = await m.spawn({});

    expect(a.sandboxed).toBe(true);

    const off = await m.setSandboxMode(false);

    expect(off).toMatch(/off for this session · 1 agent\(s\) restarted on the host/);
    expect(a.sandboxed).toBe(false);
    expect(a.session).toBeDefined();
    expect(b.vms.get(m.sandbox.name)!.state).toBe("stopped");
    expect(m.sandbox.displayState).toBe("off");

    const on = await m.setSandboxMode(true);

    expect(on).toMatch(/1 agent\(s\) restarted in the sandbox/);
    expect(a.sandboxed).toBe(true);
    expect(m.sandbox.state).toBe("running");
  });

  it("holds one idle session so sbx does not stop the sandbox between turns", async () => {
    project();

    const b = new FakeBackend();
    const m = open(b, ON);

    await m.sandbox.ensure();
    expect(b.spawned.filter((x) => x === "sleep infinity")).toHaveLength(1);

    // Only one, also when polled while it runs.
    expect(await m.pollSandbox()).toBe(false);
    expect(b.spawned.filter((x) => x === "sleep infinity")).toHaveLength(1);

    await m.stopSandbox();
    expect(b.killed).toEqual([42]);

    await m.startSandbox();
    expect(b.spawned.filter((x) => x === "sleep infinity")).toHaveLength(2);
  });

  it("notices a sandbox stopped from outside and pauses its agents", async () => {
    project();

    const b               = new FakeBackend();
    const m               = open(b, ON);
    const notes: string[] = [];

    m.on("notify", (n: string) => notes.push(n));

    const a = await m.spawn({});

    expect(await m.pollSandbox()).toBe(false);
    b.vms.get(m.sandbox.name)!.state = "stopped"; // sbx stop in another terminal
    expect(await m.pollSandbox()).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(m.sandbox.state).toBe("stopped");
    expect(m.sandbox.error).toBe("stopped from outside MultiFox");
    expect(a.paused).toBe("sandbox stopped");
    expect(a.state).not.toBe("error");
    expect(notes.some((n) => n.includes("1 agent paused"))).toBe(true);
  });

  it("restarts and rebuilds the sandbox with its agents, and removes it with agents paused", async () => {
    project();

    const b = new FakeBackend();
    const m = open(b, ON);
    const a = await m.spawn({});

    b.calls.length = 0;
    expect(await m.restartSandbox()).toMatch(/running · 1 agent\(s\) resumed/);
    expect(b.calls).toContain(`stop ${m.sandbox.name}`);
    expect(b.calls).toContain(`start ${m.sandbox.name}`);
    expect(a.sandboxed && !a.paused).toBe(true);

    b.calls.length = 0;
    expect(await m.rebuildSandbox()).toMatch(/rebuilt and is running/);
    expect(b.calls).toContain(`rm ${m.sandbox.name}`);
    expect(b.calls).toContain(`create ${m.sandbox.name}`);

    expect(await m.removeSandbox()).toMatch(/Removed .* 1 agent\(s\) paused/);
    expect(b.vms.has(m.sandbox.name)).toBe(false);
    expect(a.paused).toBe("sandbox stopped");
  });

  it("refuses a rebuild while another MultiFox window uses the sandbox", async () => {
    project();

    const b  = new FakeBackend();
    const m1 = open(b, ON, { pid: process.pid });
    const m2 = open(b, ON, { pid: process.ppid });

    await m1.spawn({});
    await m2.spawn({});
    await expect(m1.rebuildSandbox()).rejects.toThrow(/Another MultiFox window/);
  });

  it("emits stale when the workspaces change while the sandbox runs", async () => {
    const e   = project();
    const b   = new FakeBackend();
    const m   = open(b, ON);
    let stale = 0;

    m.sandbox.on("stale", () => stale++);
    await m.spawn({});
    mkdirSync(join(e.project, "..", "extra"));
    m.addWorkspace({ path: join(e.project, "..", "extra") }, { session: true });
    await new Promise((r) => setTimeout(r, 30));
    expect(stale).toBe(1);
    expect(m.sandbox.isStale).toBe(true);
  });
});

describe("opening the sandbox shell in a new terminal", () => {
  it("uses start on Windows, Terminal on macOS and the first terminal found on Linux", () => {
    const win = terminalLaunch(
      "C:\\Program Files\\sbx\\sbx.exe",
      ["exec", "-it", "-w", "/d/my dir", "mfox-1", "bash"],
      "win32",
    );

    expect(win!.verbatim).toBe(true);

    expect(win!.args.at(-1)).toBe(
      'start "MultiFox sandbox" "C:\\Program Files\\sbx\\sbx.exe" exec -it -w "/d/my dir" mfox-1 bash',
    );

    const mac = terminalLaunch("/usr/local/bin/sbx", ["exec", "-it", "mfox-1", "bash"], "darwin");

    expect(mac!.command).toBe("osascript");
    expect(mac!.args[1]).toContain('do script "/usr/local/bin/sbx exec -it mfox-1 bash"');

    const linux = terminalLaunch("/usr/bin/sbx", ["exec", "-it", "mfox-1", "bash"], "linux", (n) =>
      n === "gnome-terminal" ? "/usr/bin/gnome-terminal" : undefined,
    );

    expect(linux).toEqual({
      command: "/usr/bin/gnome-terminal",
      args:    ["--", "/usr/bin/sbx", "exec", "-it", "mfox-1", "bash"],
    });

    expect(terminalLaunch("/usr/bin/sbx", [], "linux", () => undefined)).toBeUndefined();
  });
});
