import type { SandboxProcess } from "./backend";

/** Calls in a row that time out before the runner is taken for stuck and started again. */
const RESTART_AFTER_TIMEOUTS = 3;

/** How long a cancelled call may take to answer (the guest itself gives up after 2 s). */
const CANCEL_GRACE_MS = 5000;

/** The largest reply line the host accepts from the guest (characters). */
const MAX_REPLY_CHARS = 64 * 1024 * 1024;

/**
 * The tool runner: one long-lived Node process inside the sandbox that does the file, shell and
 * script-tool work of sandboxed agents. It speaks line-delimited JSON
 * over stdio: `{"id":1,"m":"read","p":{...}}` in, `{"id":1,"r":...}` or `{"id":1,"e":{...}}` out.
 *
 * Its source is sent in on the command line (base64), so no file has to live in a workspace and no
 * custom image is needed. It exits when its stdin closes and kills the shells it started.
 *
 * Plain JavaScript inside a String.raw template
 */
export const RUNNER_SOURCE = String.raw`"use strict";
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const os = require("os");
const cp = require("child_process");
const url = require("url");
const crypto = require("crypto");

const NODE_DIR = path.dirname(process.execPath);
const children = new Set();
// Running shells and script tools by request id, so a "cancel" message can end one.
const stops = new Map();
const modules = new Map();

// stdout carries the protocol only. Anything else that writes there (a script tool's console.log)
// goes to stderr instead, so it cannot break a reply.
const protocolWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = function (chunk, encoding, cb) {
  return process.stderr.write(chunk, encoding, cb);
};

function send(msg) {
  protocolWrite(JSON.stringify(msg) + "\n");
}

function killTree(child) {
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (e) {
    try {
      child.kill("SIGKILL");
    } catch (e2) {
      // already gone
    }
  }
}

function shutdown() {
  for (const c of children) {
    killTree(c);
  }

  process.exit(0);
}

async function walk(dir, ignore, limit, out) {
  for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
    if (out.length >= limit) {
      return out;
    }

    if (e.isSymbolicLink()) {
      continue;
    }

    const full = path.join(dir, e.name);

    if (e.isDirectory()) {
      if (!ignore.includes(e.name)) {
        await walk(full, ignore, limit, out);
      }

      continue;
    }

    if (e.isFile()) {
      out.push({ path: full, size: (await fsp.lstat(full)).size });
    }
  }

  return out;
}

async function glob(p) {
  const out = [];
  const exclude = (x) => p.ignore.includes(String(typeof x === "string" ? x : x.name).split(/[\\/]/).pop());

  for await (const f of fsp.glob(p.pattern, { cwd: p.cwd, exclude })) {
    out.push(String(f));

    if (out.length >= p.limit) {
      break;
    }
  }

  return out;
}

function shell(p, id) {
  return new Promise((resolve) => {
    let out = "";
    let timedOut = false;
    let done = false;
    const max = p.maxOutput || 200000;
    const env = Object.assign({}, process.env, { PATH: NODE_DIR + ":" + (process.env.PATH || "/usr/bin:/bin") }, p.env || {});
    const finish = (res) => {
      if (!done) {
        done = true;
        stops.delete(id);
        resolve(res);
      }
    };
    let child;

    try {
      child = cp.spawn(p.shell, ["-c", p.command], { cwd: p.cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      finish({ output: "", code: null, timedOut: false, error: e.message });
      return;
    }

    children.add(child);
    const onData = (d) => {
      out += d.toString();

      if (out.length > max) {
        out = out.slice(-max);
      }
    };

    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    const stop = () => {
      killTree(child);
      // Something the command started in its own session can keep the output open: stop waiting.
      setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish({ output: out, code: null, timedOut });
      }, 2000);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, p.timeoutMs);

    stops.set(id, () => {
      clearTimeout(timer);
      stop();
    });

    child.on("error", (e) => {
      clearTimeout(timer);
      children.delete(child);
      finish({ output: out, code: null, timedOut, error: e.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      children.delete(child);
      finish({ output: out, code, timedOut });
    });
  });
}

async function loadScript(p) {
  let file = p.file;

  if (typeof p.source === "string") {
    const dir = path.join(os.homedir(), ".local", "mfox", "tools");
    const ext = path.extname(p.file) || ".mjs";

    fs.mkdirSync(dir, { recursive: true });
    file = path.join(dir, crypto.createHash("sha256").update(p.file + "\0" + p.source).digest("hex").slice(0, 16) + ext);

    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, p.source);
    }
  }

  const href = url.pathToFileURL(file).href + "?v=" + fs.statSync(file).mtimeMs;
  let exp = modules.get(href);

  if (!exp) {
    const mod = await import(href);

    exp = mod.default && typeof mod.default === "object" ? mod.default : mod;

    if (typeof exp.run !== "function") {
      throw new Error("must export run(args, ctx) (as default export or named export)");
    }

    if (typeof exp.description !== "string" || !exp.description) {
      throw new Error("must export a description so the agent knows when to call it");
    }

    modules.set(href, exp);
  }

  return exp;
}

function zodField(key, v) {
  let optional = false;
  let description;

  for (let i = 0; i < 10 && v; i++) {
    if (description === undefined && typeof v.description === "string") {
      description = v.description;
    }

    const def = (v._zod && v._zod.def) || v._def || {};
    const kind = String(def.type || def.typeName || "").replace(/^Zod/, "").toLowerCase();

    if (kind === "optional" || kind === "default" || kind === "nullable") {
      optional = true;
      v = def.innerType;
      continue;
    }

    if (kind === "string" || kind === "number" || kind === "boolean") {
      return { type: kind, optional, description };
    }

    break;
  }

  throw new Error("inputSchema." + key + ": only string, number and boolean arguments work in the sandbox");
}

function describeSchema(schema) {
  const out = {};

  if (!schema || typeof schema !== "object") {
    return out;
  }

  const shape = schema.shape && typeof schema.shape === "object" ? schema.shape : schema;

  for (const key of Object.keys(shape)) {
    const v = shape[key];

    if (typeof v === "string") {
      out[key] = { type: v.replace(/\?$/, ""), optional: v.endsWith("?") };
    } else {
      out[key] = zodField(key, v);
    }
  }

  return out;
}

const handlers = {
  ping: async () => ({ node: process.version }),
  read: (p) => fsp.readFile(p.path, "utf8"),
  write: async (p) => {
    await fsp.mkdir(path.dirname(p.path), { recursive: true });
    await fsp.writeFile(p.path, p.content, "utf8");
    return true;
  },
  readdir: async (p) =>
    (await fsp.readdir(p.path, { withFileTypes: true })).map((e) => ({
      name: e.name,
      dir: e.isDirectory(),
      file: e.isFile(),
      link: e.isSymbolicLink(),
    })),
  stat: async (p) => {
    const s = await fsp.stat(p.path);
    return { size: s.size, file: s.isFile(), dir: s.isDirectory() };
  },
  walk: (p) => walk(p.path, p.ignore || [], p.limit || 20000, []),
  glob,
  shell,
  cancel: async (p) => {
    const stop = stops.get(p.id);

    if (stop) {
      stop();
    }

    return !!stop;
  },
  scriptInfo: async (p) => {
    const exp = await loadScript(p);
    return { description: exp.description, schema: describeSchema(exp.inputSchema) };
  },
  scriptRun: async (p, id) => {
    // A script cannot be killed (it shares this process): it gets a signal, and the call ends.
    const own = new AbortController();
    const stopped = new Promise((resolve, reject) => {
      stops.set(id, () => {
        own.abort();
        reject(new Error("stopped: the user interrupted the turn"));
      });
    });

    stopped.catch(() => {});

    try {
      const exp = await Promise.race([loadScript(p), stopped]);
      const ctx = Object.assign({}, p.ctx || {}, { signal: own.signal });
      const out = await Promise.race([exp.run(p.args || {}, ctx), stopped]);
      return typeof out === "string" ? out : JSON.stringify(out === undefined ? "" : out) || "";
    } finally {
      stops.delete(id);
    }
  },
};

async function handle(line) {
  let req;

  try {
    req = JSON.parse(line);
  } catch (e) {
    return;
  }

  try {
    const h = handlers[req.m];

    if (!h) {
      throw new Error("unknown method " + req.m);
    }

    send({ id: req.id, r: await h(req.p || {}, req.id) });
  } catch (e) {
    send({ id: req.id, e: { message: e && e.message ? e.message : String(e), code: e && e.code } });
  }
}

let buf = "";

process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  let nl;

  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl);

    buf = buf.slice(nl + 1);

    if (line.trim()) {
      handle(line);
    }
  }
});
process.stdin.on("end", shutdown);
process.on("SIGTERM", shutdown);
`;

/** The `node -e` program that decodes and runs the runner source passed as the next argument. */
export const RUNNER_BOOT = 'eval(Buffer.from(process.argv[1],"base64").toString("utf8"))';

/** The guest command line that starts the runner with the given Node binary. */
export function runnerArgv(node: string): string[] {
  return [node, "-e", RUNNER_BOOT, Buffer.from(RUNNER_SOURCE, "utf8").toString("base64")];
}

/** An error the runner sent back; `code` is the Node error code (ENOENT, EROFS, …) when there was one. */
export class RunnerError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

/** A call ended by its abort signal without an answer from the runner. */
export class CallCancelled extends Error {
  constructor() {
    super("cancelled");
  }
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

/**
 * The host side of the runner. It starts the runner on the first call and again after it stopped
 * (the sandbox was stopped or rebuilt), and matches answers to calls by id, so calls can overlap.
 */
export class SandboxRunner {
  private proc?: SandboxProcess;
  private starting?: Promise<SandboxProcess>;
  private pending = new Map<number, Pending>();
  private next = 1;
  private stderr = "";

  /** Calls that timed out since the last answer (see RESTART_AFTER_TIMEOUTS). */
  private unanswered = 0;

  constructor(private readonly spawnRunner: () => Promise<SandboxProcess>) {}

  /**
   * Send one call. It fails when `timeoutMs` passes. Aborting `signal` ends a running shell command
   * (which then answers as killed) or script tool call; a call not sent yet fails with CallCancelled and never runs.
   */
  async call<T>(method: string, params: object, timeoutMs?: number, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      throw new CallCancelled();
    }

    const proc = await this.ensure();

    // Starting the sandbox can take a while: the call may have been cancelled meanwhile.
    if (signal?.aborted) {
      throw new CallCancelled();
    }

    const id = this.next++;

    return new Promise<T>((resolve, reject) => {
      let grace: NodeJS.Timeout | undefined;

      const cancel = () => {
        proc.stdin.write(`${JSON.stringify({ id: this.next++, m: "cancel", p: { id } })}\n`);

        // Only this call gives up: the runner serves the other agents too.
        grace = setTimeout(() => {
          this.pending.delete(id);
          settled();
          reject(new CallCancelled());
        }, CANCEL_GRACE_MS);
      };

      const settled = () => {
        clearTimeout(timer);
        clearTimeout(grace);
        signal?.removeEventListener("abort", cancel);
      };

      const timer = timeoutMs
        ? setTimeout(() => {
            this.pending.delete(id);
            settled();
            reject(new Error(`the sandbox did not answer within ${Math.round(timeoutMs / 1000)} s (${method})`));

            // One slow call fails alone: the runner serves the other agents too. Only a runner
            // that answers nothing any more (several calls in a row) is started again.
            if (++this.unanswered >= RESTART_AFTER_TIMEOUTS) {
              void this.close();
            }
          }, timeoutMs)
        : undefined;

      this.pending.set(id, {
        resolve: (v) => {
          settled();
          resolve(v as T);
        },
        reject: (err) => {
          settled();
          reject(err);
        },
      });

      signal?.addEventListener("abort", cancel, { once: true });
      proc.stdin.write(`${JSON.stringify({ id, m: method, p: params })}\n`);
    });
  }

  private ensure(): Promise<SandboxProcess> {
    if (this.proc) {
      return Promise.resolve(this.proc);
    }

    this.starting ??= this.spawnRunner()
      .then((p) => this.attach(p))
      .finally(() => (this.starting = undefined));

    return this.starting;
  }

  private attach(proc: SandboxProcess): SandboxProcess {
    let buf = "";

    this.proc   = proc;
    this.stderr = "";
    proc.stdin.on("error", () => undefined);
    proc.stdout.setEncoding("utf8");

    proc.stdout.on("data", (d: string) => {
      buf += d;

      // A reply line that never ends is dropped instead of filling the host's memory.
      if (buf.length > MAX_REPLY_CHARS && buf.indexOf("\n") < 0) {
        buf = "";
        this.failAll(new Error("the sandbox sent a reply larger than 64 MB; the call was dropped"));
        void this.close();

        return;
      }

      let nl: number;

      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();

        buf = buf.slice(nl + 1);

        if (line) {
          this.answer(line);
        }
      }
    });

    proc.stderr.on("data", (d: Buffer) => {
      this.stderr = (this.stderr + d.toString()).slice(-2000);
    });

    void proc.exited.then((code) => {
      if (this.proc !== proc) {
        return;
      }

      this.proc = undefined;

      const detail = this.stderr.trim().split("\n").slice(-2).join(" ");

      this.failAll(
        new Error(
          `the sandbox tool runner stopped (${code === null ? "killed" : `exit ${code}`})${detail ? `: ${detail}` : ""}`,
        ),
      );
    });

    return proc;
  }

  private failAll(err: Error): void {
    for (const p of this.pending.values()) {
      p.reject(err);
    }

    this.pending.clear();
  }

  private answer(line: string): void {
    let msg: { id?: number; r?: unknown; e?: { message?: string; code?: string } };

    try {
      msg = JSON.parse(line) as typeof msg;
    } catch {
      return;
    }

    // Any reply (also a late one) shows the runner is alive.
    this.unanswered = 0;

    const p = msg.id === undefined ? undefined : this.pending.get(msg.id);

    if (!p) {
      return;
    }

    this.pending.delete(msg.id!);

    if (msg.e) {
      p.reject(new RunnerError(msg.e.message ?? "the sandbox tool runner failed", msg.e.code ?? undefined));
    } else {
      p.resolve(msg.r);
    }
  }

  /** End the runner (and the shells it runs). */
  async close(): Promise<void> {
    const proc = this.proc;

    if (!proc) {
      return;
    }

    // Forget it first: the next call starts a fresh runner instead of writing to this one.
    this.proc = undefined;
    this.failAll(new Error("the sandbox tool runner was stopped"));
    proc.stdin.end();

    await proc.kill().catch(() => undefined);
  }
}
