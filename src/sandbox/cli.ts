import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import type { ExecResult } from "./backend";

/** What the sbx and docker backends share: finding their CLI and running it to the end. */

export interface CliOptions {
  input?: string;
  timeoutMs?: number;
}

/**
 * The absolute path of a CLI (`.exe` added on Windows): from PATH, else one of the `known`
 * locations. Relative PATH entries are skipped, so a file in a cloned repo is never picked up.
 */
export function findBinary(name: string, known: string[], env: NodeJS.ProcessEnv = process.env): string | undefined {
  const exe  = process.platform === "win32" ? `${name}.exe` : name;
  const dirs = (env.PATH ?? env.Path ?? "").split(delimiter).filter((d) => d && isAbsolute(d));

  for (const file of [...dirs.map((d) => join(d, exe)), ...known]) {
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

/** Run a CLI to the end and collect its output. `name` is what messages call it. */
export function runCli(name: string, bin: string, args: string[], opts: CliOptions = {}): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout  = "";
    let stderr  = "";

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${name} ${args[0]} timed out`));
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

/** Pass a result on, or fail with the CLI's own message when it exited non-zero. */
export function mustSucceed(name: string, args: string[], r: ExecResult): ExecResult {
  if (r.code !== 0) {
    const msg = (r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ");

    throw new Error(`${name} ${args[0]} failed (${r.code}): ${msg || "no output"}`);
  }

  return r;
}
