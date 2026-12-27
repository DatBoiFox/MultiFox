import { describe, it, expect, afterEach } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, request, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../src/config/schema";
import { ConfiguredBackend } from "../src/sandbox/configured";
import type {
  BackendKind,
  CreateSpec,
  ExecOptions,
  ExecResult,
  SandboxBackend,
  SandboxProcess,
  SupportResult,
  VmInfo,
} from "../src/sandbox/backend";
import {
  DEFAULT_ALLOW,
  DOCKER_IMAGE,
  PROXY_SCRIPT,
  execArgs,
  interpretDocker,
  mountArg,
  proxyRunArgs,
  sandboxRunArgs,
  setupArgv,
} from "../src/sandbox/docker";
import { SandboxManager } from "../src/sandbox/manager";
import type { HostInfo } from "../src/sandbox/support";

const WIN: HostInfo   = { platform: "win32", arch: "x64", release: "10.0.19045" };
const LINUX: HostInfo = { platform: "linux", arch: "x64", release: "6.8.0", kvm: "missing" };

const ok = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: "" });

describe("docker command lines", () => {
  it("mounts host folders at the same guest paths as sbx, read-only when asked", () => {
    expect(mountArg({ host: "C:\\Work\\X", readOnly: false }, "win32")).toBe(
      "type=bind,source=C:\\Work\\X,target=/c/Work/X",
    );

    expect(mountArg({ host: "/home/me/p/.git/hooks", readOnly: true }, "linux")).toBe(
      "type=bind,source=/home/me/p/.git/hooks,target=/home/me/p/.git/hooks,readonly",
    );

    // commas would split the --mount value: such fields are quoted
    expect(mountArg({ host: "/a,b", readOnly: false }, "linux")).toBe('type=bind,"source=/a,b","target=/a,b"');
    expect(() => mountArg({ host: "\\\\server\\share", readOnly: false }, "win32")).toThrow(/cannot be mounted/);
  });

  it("runs the sandbox hardened, as a non-root user, behind the proxy on an internal network", () => {
    const spec: CreateSpec = {
      name: "mfox-abc",
      mounts: [
        { host: "D:\\p", readOnly: false },
        { host: "D:\\p\\.claude", readOnly: true },
      ],
      denyNetwork: [],
    };

    const args = sandboxRunArgs(spec, { network: "allowlist", platform: "win32", user: { uid: 1000, gid: 1000 } });
    const flag = (f: string) => args.flatMap((a, i) => (a === f ? [args[i + 1]] : []));

    expect(args.slice(0, 4)).toEqual(["run", "-d", "--name", "mfox-abc"]);
    expect(flag("--cap-drop")).toEqual(["ALL"]);
    expect(flag("--cap-add")).toEqual(["CHOWN"]);
    expect(flag("--security-opt")).toEqual(["no-new-privileges", "systempaths=unconfined"]);
    expect(flag("--user")).toEqual(["1000:1000"]);
    expect(flag("--network")).toEqual(["mfox-abc-net"]);
    expect(flag("-e")).toContain("HTTPS_PROXY=http://mfox-abc-proxy:3128");
    expect(flag("-e")).toContain("https_proxy=http://mfox-abc-proxy:3128");
    expect(flag("-e")).toContain("HOME=/home/mfox");

    expect(flag("--mount")).toEqual([
      "type=bind,source=D:\\p,target=/d/p",
      "type=bind,source=D:\\p\\.claude,target=/d/p/.claude,readonly",
    ]);

    expect(flag("-w")).toEqual(["/d/p"]);

    // what MultiFox created it with, in a label (Docker Desktop reports bind sources its own way)
    expect(flag("--label")).toContain(`multifox.mounts=${JSON.stringify(spec.mounts)}`);
    expect(args.slice(-3)).toEqual([DOCKER_IMAGE, "sleep", "infinity"]);
    expect(args).not.toContain("--privileged");
  });

  it("uses the default bridge network and no proxy when the network is open, and a template image", () => {
    const args = sandboxRunArgs(
      { name: "mfox-abc", mounts: [], denyNetwork: [], template: "my/image:1" },
      { network: "open", platform: "linux", user: { uid: 501, gid: 20 } },
    );

    expect(args[args.indexOf("--network") + 1]).toBe("bridge");
    expect(args.some((a) => a.includes("PROXY"))).toBe(false);
    expect(args[args.indexOf("--user") + 1]).toBe("501:20");
    expect(args.slice(-3)).toEqual(["my/image:1", "sleep", "infinity"]);
  });

  it("gives the proxy the default allowlist plus network.allow, and the deny list", () => {
    const args = proxyRunArgs("mfox-abc", [...DEFAULT_ALLOW, "api.test", "github.com"], ["pypi.org"]);
    const env  = args.flatMap((a, i) => (args[i - 1] === "-e" ? [a] : []));

    expect(args).toContain("mfox-abc-proxy");
    expect(args).toContain("--read-only");
    expect(env[0]).toMatch(/^MFOX_ALLOW=\*\.anthropic\.com,.*,api\.test$/);

    // listed once, though both lists name it
    expect(env[0]!.split(",").filter((h) => h === "github.com")).toHaveLength(1);
    expect(env[1]).toBe("MFOX_DENY=pypi.org");
    expect(args.at(-1)).toBe(PROXY_SCRIPT);
  });

  it("builds exec lines like sbx without its progress flag, and the root setup", () => {
    expect(
      execArgs("mfox-abc", ["node", "-v"], { cwd: "/d/p", env: ["A=1"], hostEnv: { TOKEN: "x" }, interactive: true }),
    ).toEqual(["exec", "-i", "-w", "/d/p", "-e", "A=1", "-e", "TOKEN", "mfox-abc", "node", "-v"]);

    expect(setupArgv({ uid: 1000, gid: 1000 }).slice(-3)).toEqual(["1000", "1000", "/home/mfox"]);
  });
});

describe("docker support check", () => {
  it("asks to install Docker when there is none", () => {
    const w = interpretDocker(WIN, undefined, undefined, "allowlist");

    expect(w.state).toBe("setup");
    expect(w.backend).toBe("docker");
    expect(w.steps[0]!.command).toBe("winget install -e Docker.DockerDesktop");

    // No `curl … | sh`: the install guide.
    expect(interpretDocker(LINUX, undefined, undefined, "allowlist").steps[0]!.label).toMatch(/docs\.docker\.com/);
    expect(interpretDocker(LINUX, undefined, undefined, "allowlist").steps[0]!.command).toBeUndefined();
  });

  it("asks to start the daemon, fix permissions or switch to Linux containers", () => {
    const down = { code: 1, stdout: '{"Client":{"Version":"26.1.1"},"Server":null}', stderr: "error during connect" };

    expect(interpretDocker(WIN, "docker", down, "allowlist").steps[0]!.label).toMatch(/Start Docker Desktop/);
    expect(interpretDocker(LINUX, "docker", down, "allowlist").steps[0]!.command).toBe("sudo systemctl start docker");

    expect(
      interpretDocker(LINUX, "docker", { ...down, stderr: "permission denied while trying to connect" }, "allowlist")
        .steps[0]!.command,
    ).toBe("sudo usermod -aG docker $USER");

    const windows = ok('{"Server":{"Version":"26.1.1","Os":"windows"}}');

    expect(interpretDocker(WIN, "docker", windows, "allowlist").steps[0]!.label).toMatch(/Linux containers/);
  });

  it("is ready with a running Linux engine, and always says the isolation is weaker", () => {
    const r = interpretDocker(WIN, "docker", ok('{"Server":{"Version":"26.1.1","Os":"linux"}}'), "allowlist");

    expect(r.state).toBe("ready");
    expect(r.summary).toBe("docker 26.1.1, container");
    expect(r.warnings.join(" ")).toMatch(/weaker isolation/);

    expect(
      interpretDocker(WIN, "docker", ok('{"Server":{"Version":"26.1.1","Os":"linux"}}'), "open").warnings.join(" "),
    ).toMatch(/reaches any host/);
  });
});

describe("egress proxy", () => {
  let proxy: ChildProcess | undefined;
  let upstream: Server | undefined;

  afterEach(() => {
    proxy?.kill();
    upstream?.close();
    proxy    = undefined;
    upstream = undefined;
  });

  /** Start the proxy script with a free port (its port is fixed in the script, so it is swapped). */
  async function startProxy(allow: string, deny = "", ports?: string): Promise<number> {
    const port = await new Promise<number>((r) => {
      const s = createServer().listen(0, "127.0.0.1", () => {
        const p = (s.address() as AddressInfo).port;

        s.close(() => r(p));
      });
    });

    proxy = spawn(process.execPath, ["-e", PROXY_SCRIPT.replace(/listen\(\d+/, `listen(${port}`)], {
      env:   { ...process.env, MFOX_ALLOW: allow, MFOX_DENY: deny, ...(ports ? { MFOX_PORTS: ports } : {}) },
      stdio: ["ignore", "pipe", "inherit"],
    });

    await new Promise<void>((r) => proxy!.stdout!.once("data", () => r()));

    return port;
  }

  const viaProxy = (port: number, url: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: url, method: "GET" }, (res) => {
        let body = "";

        res.on("data", (d) => (body += d));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      });

      req.on("error", reject);
      req.end();
    });

  const tunnel = (port: number, target: string) =>
    new Promise<string>((resolve) => {
      const s = connect(port, "127.0.0.1", () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));

      s.once("data", (d) => {
        resolve(d.toString().split("\r\n")[0]!);
        s.destroy();
      });
    });

  it("forwards plain HTTP and CONNECT only to allowed hosts, and deny wins", async () => {
    upstream = createServer((_req, res) => res.end("upstream ok")).listen(0, "127.0.0.1");
    await new Promise((r) => upstream!.once("listening", r));

    const up   = (upstream.address() as AddressInfo).port;
    const port = await startProxy("127.0.0.1,*.example.test", "bad.example.test", `443,${up}`);

    expect(await viaProxy(port, `http://127.0.0.1:${up}/x`)).toEqual({ status: 200, body: "upstream ok" });

    const denied = await viaProxy(port, `http://localhost:${up}/x`);

    expect(denied.status).toBe(403);
    expect(denied.body).toMatch(/localhost is not on the allowlist/);
    expect(await tunnel(port, `127.0.0.1:${up}`)).toBe("HTTP/1.1 200 Connection Established");
    expect(await tunnel(port, "evil.test:443")).toBe("HTTP/1.1 403 Forbidden");
    expect(await tunnel(port, "bad.example.test:443")).toBe("HTTP/1.1 403 Forbidden");

    // An allowed host on a port that is not listed: refused.
    expect(await tunnel(port, "127.0.0.1:22")).toBe("HTTP/1.1 403 Forbidden");
  });
});

/** A backend that only answers support() and records which methods ran. */
function stub(kind: BackendKind, support: SupportResult, calls: string[]): SandboxBackend {
  const rec =
    (m: string) =>
    async (..._a: unknown[]): Promise<never> => {
      calls.push(`${kind}.${m}`);

      return undefined as never;
    };

  return {
    kind,
    support:      async () => support,
    list:         async () => (calls.push(`${kind}.list`), [] as VmInfo[]),
    status:       rec("status"),
    create:       rec("create"),
    start:        rec("start"),
    exec:         rec("exec"),
    spawn:        () => (calls.push(`${kind}.spawn`), {} as SandboxProcess),
    stop:         rec("stop"),
    rm:           rec("rm"),
    allowNetwork: rec("allowNetwork"),
    stopDetached: () => void calls.push(`${kind}.stopDetached`),
    execCommand:  () => ({ command: kind, args: [] }),
    shellCommand: () => ({ command: kind, args: [] }),
  };
}

const res = (
  backend: BackendKind,
  state: SupportResult["state"],
  extra: Partial<SupportResult> = {},
): SupportResult => ({
  state,
  backend,
  steps:    state === "setup" ? [{ label: `set up ${backend}`, command: `${backend} setup` }] : [],
  warnings: [],
  ...extra,
});

describe("backend choice (sandbox.backend)", () => {
  it("defaults to sbx, and reads the old value auto as sbx", () => {
    expect(ConfigSchema.parse({}).sandbox.backend).toBe("sbx");
    expect(ConfigSchema.parse({ sandbox: { backend: "auto" } }).sandbox.backend).toBe("sbx");
    expect(ConfigSchema.parse({ sandbox: { backend: "docker" } }).sandbox.backend).toBe("docker");
  });

  it("never falls back to Docker when sbx is not ready", async () => {
    for (const sbx of [res("sbx", "unsupported", { reason: "Windows 10 is not supported" }), res("sbx", "setup")]) {
      const calls: string[] = [];

      const a = new ConfiguredBackend(
        () => "sbx",
        stub("sbx", sbx, calls),
        stub("docker", res("docker", "ready"), calls),
      );

      const s = await a.support();

      expect(s.backend).toBe("sbx");
      expect(s.state).toBe(sbx.state);
      expect(a.kind).toBe("sbx");
      await a.status("x");
      a.spawn("x", []);
      expect(calls).toEqual(["sbx.status", "sbx.spawn"]);
    }
  });

  it("uses Docker only when the config names it, and follows a change", async () => {
    const calls: string[]        = [];
    let choice: "sbx" | "docker" = "docker";

    const a = new ConfiguredBackend(
      () => choice,
      stub("sbx", res("sbx", "ready"), calls),
      stub("docker", res("docker", "ready"), calls),
    );

    await a.status("x");
    expect(a.kind).toBe("docker");
    choice = "sbx";
    await a.list("mfox-");
    expect(a.kind).toBe("sbx");
    expect(calls).toEqual(["docker.status", "sbx.list"]);
  });
});

describe("SandboxManager with the docker backend", () => {
  /** A backend of `kind` whose guest has no provisioning stamp yet; exec calls are recorded. */
  function guestBackend(kind: BackendKind, execs: Array<{ argv: string[]; opts?: ExecOptions }>, specs: CreateSpec[]) {
    const vms = new Map<string, VmInfo>();

    return {
      ...stub(kind, res(kind, "ready"), []),
      status: async (n: string) => vms.get(n),
      create: async (spec: CreateSpec) => {
        specs.push(spec);
        vms.set(spec.name, { name: spec.name, state: "running", rawState: "running", mounts: spec.mounts });
      },
      exec: async (_n: string, argv: string[], opts?: ExecOptions) => {
        execs.push({ argv, opts });

        return ok("/home/mfox\nx86_64\n");
      },
    } satisfies SandboxBackend;
  }

  function manager(backend: SandboxBackend, dir: string, sandbox: Record<string, unknown> = {}) {
    const cfg = ConfigSchema.parse({ sandbox: { enabled: true, ...sandbox } }).sandbox;

    return new SandboxManager({
      backend,
      config:      () => cfg,
      projectRoot: dir,
      stateDir:    join(dir, "state"),
      workspaces:  () => [{ dir, access: "read-write", primary: true, source: "root" } as never],
      notify:      () => undefined,
      provision:   { node: "24.15.0", copilot: "1.0.28", claude: "2.1.316" },
    });
  }

  let dir: string | undefined;

  afterEach(() => {
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }

    dir = undefined;
  });

  it("installs Claude Code with both backends and puts it on PATH", async () => {
    dir = mkdtempSync(join(tmpdir(), "mfox-docker-"));

    for (const kind of ["docker", "sbx"] as const) {
      const execs: Array<{ argv: string[]; opts?: ExecOptions }> = [];
      const m = manager(guestBackend(kind, execs, []), dir);

      await m.start();

      const provision = execs.find((e) => e.opts?.env?.some((v) => v.startsWith("MFOX_NODE=")))!;

      expect(provision.opts!.env).toContain("MFOX_CLAUDE=2.1.316");
      expect(m.guest!.path).toBe("/home/mfox/.local/mfox/node/bin:/home/mfox/.local/mfox/claude/node_modules/.bin");
    }
  });

  it("rebuilds a sandbox made from another kit", async () => {
    dir = mkdtempSync(join(tmpdir(), "mfox-docker-"));

    const specs: CreateSpec[] = [];
    const removed: string[]   = [];
    const vms                 = new Map<string, VmInfo>();

    const make = (kit: string) => ({
      ...guestBackend("sbx", [], specs),
      kit,
      status: async (name: string) => vms.get(name),
      create: async (spec: CreateSpec) => {
        specs.push(spec);
        vms.set(spec.name, { name: spec.name, state: "running", rawState: "running", mounts: spec.mounts });
      },
      rm: async (name: string) => {
        removed.push(name);
        vms.delete(name);
      },
    });

    await manager(make("claude"), dir).start();
    expect(specs).toHaveLength(1);

    await manager(make("claude"), dir).start();
    expect(removed).toEqual([]);

    await manager(make("shell"), dir).start();
    expect(removed).toHaveLength(1);
    expect(specs).toHaveLength(2);
  });

  it("hands network.allow to create, so the proxy gets it", async () => {
    dir = mkdtempSync(join(tmpdir(), "mfox-docker-"));

    const specs: CreateSpec[] = [];
    const m                   = manager(guestBackend("docker", [], specs), dir, { network: { allow: ["api.test"], deny: ["x.test"] } });

    await m.start();
    expect(specs[0]!.allowNetwork).toEqual(["api.test"]);
    expect(specs[0]!.denyNetwork).toEqual(["x.test"]);
  });
});
