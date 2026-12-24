import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { tempEnv } from "./helpers";
import { resolvePaths } from "../src/config/paths";
import { trustProject } from "../src/config/trust";
import { WorkflowEngine, type WorkflowRun } from "../src/core/workflow-engine";
import { builtinTools } from "../src/providers/builtin-tools";
import { runPortable } from "../src/providers/portable";
import { buildCustomTools } from "../src/registry/tools";
import { McpPool } from "../src/mcp/client";
import { RUNNER_SOURCE, runnerArgv } from "../src/sandbox/runner";
import {
  SandboxToolHost,
  localToolHost,
  shellArgs,
  withGuestPath,
  within,
  type ShellRun,
  type ToolHost,
} from "../src/sandbox/tool-host";
import type { SandboxProcess } from "../src/sandbox/backend";

const ECHO = resolve(__dirname, "fixtures/echo-mcp-server.mjs");

/** A bash to stand in for the guest shell (Git Bash on Windows; skipped when there is none). */
const BASH =
  process.platform === "win32"
    ? ["C:\\Program Files\\Git\\bin\\bash.exe", "C:\\Program Files\\Git\\usr\\bin\\bash.exe"].find((p) => existsSync(p))
    : "/bin/bash";

let dir: string;
let fakeHome: string;
let spawned: string[][];

/**
 * A SandboxToolHost whose "sandbox" is this machine: the runner and MCP servers are plain local
 * processes and paths map to themselves. It runs the real runner source end to end.
 */
function localSandbox(mounts: string[] = [dir]) {
  return new SandboxToolHost({
    start: async () => ({ home: fakeHome, node: process.execPath, copilotRuntime: "" }),
    spawn: (argv, opts) => {
      spawned.push(argv);

      const child = spawn(argv[0]!, argv.slice(1), {
        cwd: opts?.cwd,

        // The runner writes global script tools under its home folder: keep that in the temp dir.
        env:   { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome },
        stdio: ["pipe", "pipe", "pipe"],
      });

      const exited = new Promise<number | null>((r) => child.on("close", (code) => r(code)));

      return {
        stdin:    child.stdin,
        stdout:   child.stdout,
        stderr:   child.stderr,
        guestPid: Promise.resolve(child.pid),
        exited,
        kill: async () => void child.kill(),
      } satisfies SandboxProcess;
    },
    mounts:       () => mounts.map((host) => ({ host, readOnly: false })),
    toGuest:      (p) => p,
    toHost:       (p) => p,
    withNodePath: (_bin, argv) => argv,
  });
}

const until = async (ok: () => boolean) => {
  for (let i = 0; i < 800 && !ok(); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }

  expect(ok()).toBe(true);
};

beforeEach(() => {
  dir      = mkdtempSync(join(tmpdir(), "mfox-th-"));
  fakeHome = mkdtempSync(join(tmpdir(), "mfox-th-home-"));
  spawned  = [];
});

const hosts: SandboxToolHost[] = [];

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((h) => h.close()));

  for (const d of [dir, fakeHome]) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // Windows may hold handles briefly
    }
  }
});

function host(mounts?: string[]): SandboxToolHost {
  const h = localSandbox(mounts);

  hosts.push(h);

  return h;
}

describe("tool runner", () => {
  it("keeps its source free of template syntax and starts from a base64 argument", () => {
    expect(RUNNER_SOURCE).not.toContain("${");
    expect(RUNNER_SOURCE).not.toContain("`");

    const argv = runnerArgv("/home/agent/.local/mfox/node/bin/node");

    expect(argv.slice(0, 2)).toEqual(["/home/agent/.local/mfox/node/bin/node", "-e"]);
    expect(Buffer.from(argv[3]!, "base64").toString("utf8")).toBe(RUNNER_SOURCE);
  });

  it("reads, writes (creating folders), lists and stats files", async () => {
    const h = host();

    await h.writeFile(join(dir, "a", "b", "x.txt"), "héllo\nwörld");
    expect(readFileSync(join(dir, "a", "b", "x.txt"), "utf8")).toBe("héllo\nwörld");
    expect(await h.readFile(join(dir, "a", "b", "x.txt"))).toBe("héllo\nwörld");
    expect(await h.readdir(join(dir, "a"))).toEqual([{ name: "b", dir: true, file: false, link: false }]);
    expect(await h.stat(join(dir, "a", "b", "x.txt"))).toMatchObject({ file: true, dir: false });

    // one runner serves every call
    expect(spawned).toHaveLength(1);
  });

  it("refuses paths outside the sandbox's folders without asking the runner", async () => {
    const h = host();

    await expect(h.readFile(join(fakeHome, "secret.txt"))).rejects.toThrow(/outside the sandbox/);
    expect(spawned).toHaveLength(0);
  });

  it("reports guest errors with host paths", async () => {
    const h = host();

    await expect(h.readFile(join(dir, "missing.txt"))).rejects.toThrow(/ENOENT.*missing\.txt/);
  });

  it("walks without ignored folders and globs relative paths", async () => {
    mkdirSync(join(dir, "src", "deep"), { recursive: true });
    mkdirSync(join(dir, "node_modules", "x"), { recursive: true });
    writeFileSync(join(dir, "src", "a.ts"), "a");
    writeFileSync(join(dir, "src", "deep", "b.ts"), "bb");
    writeFileSync(join(dir, "node_modules", "x", "c.ts"), "c");

    const h     = host();
    const files = await h.walk(dir, { ignore: ["node_modules"], limit: 100 });

    expect(files.map((f) => f.path).sort()).toEqual([join(dir, "src", "a.ts"), join(dir, "src", "deep", "b.ts")]);
    expect(files.find((f) => f.path.endsWith("b.ts"))!.size).toBe(2);

    const found = await h.glob("**/*.ts", dir, { ignore: ["node_modules"], limit: 100 });

    expect(found.map((f) => f.replace(/\\/g, "/")).sort()).toEqual(["src/a.ts", "src/deep/b.ts"]);
  });

  it.skipIf(!BASH)("runs shell commands with the given variables and a timeout", async () => {
    const h = host();

    const run = (over: Partial<ShellRun>) =>
      h.shell({ command: "echo hi", cwd: dir, shell: BASH!, timeoutMs: 10_000, ...over });

    const ok = await run({ command: 'echo "v=$MF_ARG_X"; exit 3', extra: { MF_ARG_X: "a b'c" } });

    expect(ok.output.trim()).toBe("v=a b'c");
    expect(ok.code).toBe(3);

    const slow = await run({ command: "sleep 5", timeoutMs: 300 });

    expect(slow.timedOut).toBe(true);
  });

  it.skipIf(!BASH)(
    "cancelling ends a running command, and only that one",
    async () => {
      const h     = host();
      const abort = new AbortController();
      const base  = { cwd: dir, shell: BASH!, timeoutMs: 30_000 };
      const long  = h.shell({ ...base, command: "touch started; sleep 4; touch finished", signal: abort.signal });
      const other = h.shell({ ...base, command: "sleep 1; echo other" });

      await until(() => existsSync(join(dir, "started")));

      const at = Date.now();

      abort.abort();
      expect(await long).toMatchObject({ code: null, timedOut: false });
      expect(Date.now() - at).toBeLessThan(3500);
      expect((await other).output.trim()).toBe("other");
      expect((await h.shell({ ...base, command: "echo again" })).output.trim()).toBe("again");
      expect(spawned).toHaveLength(1); // the same runner throughout

      // The guest is Linux; Windows has no process groups, so the stand-in bash is not fully ended there.
      if (process.platform !== "win32") {
        await new Promise((r) => setTimeout(r, 4500));
        expect(existsSync(join(dir, "finished"))).toBe(false);
      }
    },
    20_000,
  );

  it.skipIf(!BASH)("a command cancelled before it is sent never runs", async () => {
    const base = { command: "touch ran", cwd: dir, shell: BASH!, timeoutMs: 10_000 };

    for (const h of [host(), localToolHost]) {
      const r = await h.shell({ ...base, signal: AbortSignal.abort() });

      expect(r).toEqual({ output: "", code: null, timedOut: false });
    }

    expect(spawned).toHaveLength(0);

    // Cancelled while the runner starts.
    const abort   = new AbortController();
    const h       = host();
    const pending = h.shell({ ...base, signal: abort.signal });

    abort.abort();
    expect((await pending).code).toBeNull();
    await h.shell({ ...base, command: "true" });
    expect(existsSync(join(dir, "ran"))).toBe(false);
  });

  it("never runs a host shell like PowerShell inside the sandbox", () => {
    const h = host();

    expect(h.shellFor("powershell.exe", "agent")).toBe("/bin/bash");
    expect(h.shellFor(undefined, "step")).toBe("/bin/sh");
    expect(h.shellNote(dir)).toMatch(/Linux sandbox/);
  });

  it("loads script tools inside the runner: mounted ones by path, others as source", async () => {
    const tool = join(dir, "hello.mjs");

    writeFileSync(
      tool,
      `export const description = "says hello";
export const inputSchema = { name: "string", loud: "boolean?" };
export async function run(args, ctx) { return { hi: args.name, loud: !!args.loud, cwd: ctx.cwd, agent: ctx.agent, pid: process.pid }; }
`,
    );

    const h      = host();
    const script = await h.loadScript(tool);

    expect(script.description).toBe("says hello");
    expect(Object.keys(script.shape)).toEqual(["name", "loud"]);

    const out = JSON.parse(await script.run({ name: "fox" }, { cwd: dir, agent: "a1" })) as Record<string, unknown>;

    expect(out).toMatchObject({ hi: "fox", loud: false, cwd: dir, agent: "a1" });

    // It ran in the runner, not in this process.
    expect(out.pid).not.toBe(process.pid);

    // A global tool (outside the mounts) is sent in as source and written under the runner's home.
    const outside = mkdtempSync(join(tmpdir(), "mfox-th-global-"));

    try {
      writeFileSync(
        join(outside, "g.mjs"),
        'export const description = "global"; export const run = () => "from global";',
      );

      const g = await h.loadScript(join(outside, "g.mjs"));

      expect(await g.run({}, { cwd: dir, agent: "a1" })).toBe("from global");
      expect(existsSync(join(fakeHome, ".local", "mfox", "tools"))).toBe(true);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("turns a zod inputSchema into plain argument types", async () => {
    // Inside node_modules so the tool can import the project's zod.
    const zdir = mkdtempSync(join(process.cwd(), "node_modules", ".mfox-th-"));

    try {
      writeFileSync(
        join(zdir, "z.mjs"),
        `import { z } from "zod";
export const description = "zod tool";
export const inputSchema = z.object({ q: z.string().describe("query"), n: z.number().optional() });
export const run = (a) => "q=" + a.q;
`,
      );

      const script = await host([zdir]).loadScript(join(zdir, "z.mjs"));

      expect(Object.keys(script.shape)).toEqual(["q", "n"]);

      const shape = script.shape as unknown as Record<
        string,
        { description?: string; safeParse(v: unknown): { success: boolean } }
      >;

      expect(shape.q!.description).toBe("query");
      expect(shape.n!.safeParse(undefined).success).toBe(true);
      expect(await script.run({ q: "x" }, { cwd: zdir, agent: "a" })).toBe("q=x");
    } finally {
      rmSync(zdir, { recursive: true, force: true });
    }
  });

  it("starts the runner again after it was stopped", async () => {
    const h = host();

    await h.writeFile(join(dir, "x.txt"), "1");
    await h.close();
    expect(await h.readFile(join(dir, "x.txt"))).toBe("1");
    expect(spawned).toHaveLength(2);
  });

  it("connects MCP stdio servers through the sandbox", async () => {
    const h    = host([dir, resolve(__dirname, "fixtures")]);
    const pool = await McpPool.connect({ echo: { command: process.execPath, args: [ECHO] } }, dir, undefined, h);

    try {
      expect(pool.errors).toEqual([]);
      expect(pool.tools.length).toBeGreaterThan(0);
      expect(spawned.some((a) => a.includes(ECHO))).toBe(true);

      const res = await pool.call(pool.tools[0]!.name, { text: "fox" });

      expect(res.isError).toBe(false);
    } finally {
      await pool.close();
    }
  });
});

describe("tool host helpers", () => {
  it("picks the arguments for each kind of shell", () => {
    expect(shellArgs("powershell.exe", "ls").args).toEqual(["-NoProfile", "-NonInteractive", "-Command", "ls"]);
    expect(shellArgs("cmd.exe", "dir")).toEqual({ args: ["/d", "/s", "/c", '"dir"'], verbatim: true });
    expect(shellArgs("/bin/sh", "ls").args).toEqual(["-c", "ls"]);
    expect(shellArgs("/bin/bash", "ls").args).toEqual(["-lc", "ls"]);
  });

  it("puts the guest Node first on PATH for guest commands", () => {
    expect(withGuestPath("/home/agent/.local/mfox/node/bin", ["npx", "server"])).toEqual([
      "sh",
      "-c",
      'PATH="$1:$PATH"; shift; exec "$@"',
      "sh",
      "/home/agent/.local/mfox/node/bin",
      "npx",
      "server",
    ]);
  });

  it("checks folder containment by segment", () => {
    expect(within(join(dir, "a"), dir)).toBe(true);
    expect(within(dir, dir)).toBe(true);
    expect(within(`${dir}-other`, dir)).toBe(false);
  });

  it("maps guest paths the model saw back to host paths, only inside the mounts", () => {
    const h = new SandboxToolHost({
      start: async () => ({ home: "/home/agent", node: "/n/node", copilotRuntime: "" }),
      spawn: () => {
        throw new Error("not used");
      },
      mounts: () => [{ host: "C:\\Work\\X", readOnly: false }],
      toGuest: (p) =>
        p.startsWith("C:\\Work\\X") ? p.replace("C:\\Work\\X", "/c/Work/X").replace(/\\/g, "/") : undefined,
      toHost: (p) => {
        const m = /^\/([a-z])\/(.*)$/.exec(p);

        return m ? `${m[1]!.toUpperCase()}:\\${m[2]!.replace(/\//g, "\\")}` : undefined;
      },
    });

    if (process.platform === "win32") {
      expect(h.hostPath("/c/Work/X/src/a.ts")).toBe("C:\\Work\\X\\src\\a.ts");
      expect(h.hostPath("/d/Elsewhere/a.ts")).toBe("/d/Elsewhere/a.ts");
    }

    expect(h.hostPath("src/a.ts")).toBe("src/a.ts");
  });
});

/** A ToolHost that records what it is asked to do and answers from memory. */
class RecordingHost implements ToolHost {
  readonly kind = "sandbox" as const;
  calls: string[] = [];
  shells: ShellRun[] = [];
  files = new Map<string, string>();

  shellFor(_c: string | undefined, purpose: "agent" | "step") {
    return purpose === "step" ? "/bin/sh" : "/bin/bash";
  }

  shellNote() {
    return "Commands run in a Linux sandbox.";
  }

  hostPath(p: string) {
    return p;
  }

  async readFile(p: string) {
    this.calls.push(`read ${p}`);

    const t = this.files.get(p);

    if (t === undefined) {
      throw new Error(`ENOENT ${p}`);
    }

    return t;
  }

  async writeFile(p: string, c: string) {
    this.calls.push(`write ${p}`);
    this.files.set(p, c);
  }

  async readdir(p: string) {
    this.calls.push(`readdir ${p}`);

    return [{ name: "x.txt", dir: false, file: true, link: false }];
  }

  async stat(p: string) {
    this.calls.push(`stat ${p}`);

    return { size: 1, file: false, dir: true };
  }

  async walk(d: string) {
    this.calls.push(`walk ${d}`);

    return [...this.files.keys()].map((path) => ({ path, size: this.files.get(path)!.length }));
  }

  async glob(pattern: string) {
    this.calls.push(`glob ${pattern}`);

    return ["x.txt"];
  }

  async shell(run: ShellRun) {
    this.shells.push(run);

    return { output: "ran", code: 0, timedOut: false };
  }

  async loadScript(): Promise<never> {
    throw new Error("no scripts");
  }
}

describe("tools route through the tool host", () => {
  let env: ReturnType<typeof tempEnv>;

  afterEach(() => env?.cleanup());

  it("BYOM file and shell tools use the host, and the host-side guards still apply", async () => {
    env = tempEnv();
    mkdirSync(env.project, { recursive: true });

    const rec = new RecordingHost();

    const tools = builtinTools({
      cwd:        env.project,
      checkWrite: () => ({ ok: true }),
      bash:       { timeoutMs: 5000, shell: "powershell.exe" },
      toolHost:   rec,
    });

    const call = (name: string, args: unknown) =>
      runPortable(
        tools.find((t) => t.name === name)!,
        args,
      );

    const file = join(env.project, "x.txt");

    expect((await call("write_file", { path: "x.txt", content: "fox" })).isError).toBe(false);
    expect(existsSync(file)).toBe(false); // written through the host, not here
    expect((await call("read_file", { path: "x.txt" })).output).toContain("fox");
    expect((await call("edit_file", { path: "x.txt", old_string: "fox", new_string: "cat" })).isError).toBe(false);
    expect(rec.files.get(file)).toBe("cat");
    expect((await call("list_dir", {})).output).toBe("x.txt");
    expect((await call("glob", { pattern: "*.txt" })).output).toBe("x.txt");
    expect((await call("grep", { pattern: "cat" })).output).toBe("x.txt:1: cat");

    // Outside the working folders: refused before the host is asked.
    const before = rec.calls.length;

    expect((await call("write_file", { path: join(env.home, "y.txt"), content: "x" })).isError).toBe(true);
    expect(rec.calls.length).toBe(before);

    // bash: the sandbox shell, not the configured host shell, and the description says so.
    expect((await call("bash", { command: "ls" })).output).toContain("ran");
    expect(rec.shells[0]).toMatchObject({ command: "ls", cwd: env.project, shell: "/bin/bash" });
    expect(tools.find((t) => t.name === "bash")!.description).toMatch(/Linux sandbox/);
  });

  it("YAML shell tools render for the sandbox shell and run through the host", async () => {
    env = tempEnv();

    const paths = resolvePaths(env.project, { exactRoot: true });

    mkdirSync(paths.project.tools, { recursive: true });

    writeFileSync(
      join(paths.project.tools, "greet.yaml"),
      "description: greet\ncommand: echo {{who}}\nargs:\n  who: { type: string }\n",
    );

    trustProject(paths);

    const rec = new RecordingHost();

    const { tools } = await buildCustomTools(paths, {
      cwd:       env.project,
      agentName: "a",
      bash:      { timeoutMs: 5000, shell: "powershell.exe" },
      host:      rec,
    });

    const greet = tools.find((t) => t.name === "greet")!;

    expect(await greet.handler({ who: "fox; rm -rf /" })).toContain("ran");

    // POSIX reference, not PowerShell's $env:…
    expect(rec.shells[0]!.command).toBe('echo "${MF_ARG_WHO}"');
    expect(rec.shells[0]!.extra).toEqual({ MF_ARG_WHO: "fox; rm -rf /" });
    expect(rec.shells[0]!.shell).toBe("/bin/bash");
  });

  it("workflow run: steps use the host's step shell, and fail when no host may run them", async () => {
    env = tempEnv();
    mkdirSync(join(env.project, ".multifox", "workflows"), { recursive: true });

    writeFileSync(
      join(env.project, ".multifox", "workflows", "w.yaml"),
      'inputs:\n  task: {}\nsteps:\n  a:\n    run: "echo {{inputs.task}}"\n',
    );

    const paths = resolvePaths(env.project, { exactRoot: true });

    trustProject(paths);

    const rec  = new RecordingHost();
    let refuse = false;

    const engine = new WorkflowEngine(
      {
        paths,
        cwd: env.project,
        notify() {},
        hasAgent: () => true,
        hasMode:  () => true,
        runAgent: async () => ({ text: "", agent: "" }),
        toolHost: async () => {
          if (refuse) {
            throw new Error("sandbox.required is set, so agents only run in the sandbox");
          }

          return rec;
        },
      },
      { persist: false },
    );

    const done = async (run: WorkflowRun) => {
      for (let i = 0; i < 300 && !["done", "failed", "cancelled"].includes(run.status); i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    const run = engine.start("w", { task: "ship it" });

    await done(run);
    expect(run.status).toBe("done");
    expect(rec.shells[0]).toMatchObject({ shell: "/bin/sh", command: 'echo "${MF_V1}"', extra: { MF_V1: "ship it" } });

    refuse = true;

    const second = engine.start("w", { task: "again" });

    await done(second);
    expect(second.status).toBe("failed");
    expect(second.steps.a!.output!.summary).toMatch(/sandbox.required/);
  });

  it.skipIf(!BASH)(
    "cancelling a workflow ends its step, also while the sandbox starts",
    async () => {
      env = tempEnv();
      mkdirSync(join(env.project, ".multifox", "workflows"), { recursive: true });
      writeFileSync(join(env.project, ".multifox", "workflows", "w.yaml"), 'steps:\n  a:\n    run: "sleep 20"\n');

      const paths = resolvePaths(env.project, { exactRoot: true });

      trustProject(paths);

      const box               = localSandbox([env.project]);
      const shell             = vi.spyOn(box, "shell");
      let gate: Promise<void> = Promise.resolve();
      let notified            = "";

      const engine = new WorkflowEngine(
        {
          paths,
          cwd:      env.project,
          notify:   (m) => void (notified = m),
          hasAgent: () => true,
          hasMode:  () => true,
          runAgent: async () => ({ text: "", agent: "" }),
          toolHost: async () => {
            await gate;

            // The guest's /bin/sh, wherever bash is on this machine.
            box.shellFor = () => BASH!;

            return box;
          },
        },
        { persist: false },
      );

      hosts.push(box);

      const run = engine.start("w");

      await until(() => spawned.length > 0);
      await new Promise((r) => setTimeout(r, 300));
      await engine.cancel(run.id);
      await until(() => !engine.isActive(run.id));
      expect(run.status).toBe("cancelled");
      expect(notified).toContain("cancelled");
      expect(shell).toHaveBeenCalledTimes(1);

      let open = () => {};

      gate = new Promise<void>((r) => (open = r));

      const second = engine.start("w");

      await engine.cancel(second.id);
      open();
      await until(() => !engine.isActive(second.id));
      expect(second.status).toBe("cancelled");
      expect(shell).toHaveBeenCalledTimes(1);
    },
    20_000,
  );

  it("the local host is the default and keeps the host shell", () => {
    expect(localToolHost.shellFor("pwsh", "agent")).toBe("pwsh");
    expect(localToolHost.shellFor(undefined, "step")).toBe(process.platform === "win32" ? "cmd.exe" : "/bin/sh");
  });
});
