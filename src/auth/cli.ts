import { spawn } from "node:child_process";
import { findOnPath, spawnPlan } from "../core/which";
import { sanitizeTerminal } from "../core/sanitize";
import type { LoginHooks } from "./types";

/**
 * Runs an official CLI (`claude`, `copilot`, `gh`, `npm`) for a sign-in. The executable is looked
 * up on PATH by MultiFox (never in the current folder, which may be a cloned repo with its own
 * `claude.cmd`) and started without `shell: true`. Its output goes to `hooks.say` line by line.
 */
export interface CliRun {
  (name: string, args: string[], hooks: LoginHooks, opts?: { input?: string }): Promise<number>;
}

export class CliMissingError extends Error {}

export const runCli: CliRun = (name, args, hooks, opts = {}) =>
  new Promise((resolve, reject) => {
    const exe = findOnPath(name);

    if (!exe) {
      reject(new CliMissingError(`${name} is not installed (not found on PATH)`));

      return;
    }

    let plan: ReturnType<typeof spawnPlan>;

    try {
      plan = spawnPlan(exe, args);
    } catch (e) {
      reject(e as Error);

      return;
    }

    const child = spawn(plan.command, plan.args, {
      stdio:                    [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      signal:                   hooks.signal,
      windowsHide:              true,
      windowsVerbatimArguments: plan.verbatim,
      env:                      process.platform === "win32" ? { ...process.env, NoDefaultCurrentDirectoryInExePath: "1" } : process.env,
    });

    const onData = (buf: Buffer) => {
      // The CLI's output is shown as notices: no escape sequences or control characters.
      for (const line of sanitizeTerminal(buf.toString("utf8"), { keepSgr: false }).split("\n")) {
        if (line.trim()) {
          hooks.say(line.trim());
        }
      }
    };

    child.stdout!.on("data", onData);
    child.stderr!.on("data", onData);
    child.stdin?.end(opts.input ?? "");
    child.on("error", (e) => reject(/ENOENT/.test(String(e)) ? new CliMissingError(`${name} is not installed`) : e));
    child.on("close", (code) => resolve(code ?? 1));
  });

/** Run a CLI and collect what it prints (for version checks). Undefined when it cannot run. */
export async function cliOutput(name: string, args: string[], timeoutMs = 15_000): Promise<string | undefined> {
  const lines: string[] = [];
  const signal          = AbortSignal.timeout(timeoutMs);

  try {
    const code = await runCli(name, args, { say: (l) => lines.push(l), signal });

    return code === 0 ? lines.join("\n") : undefined;
  } catch {
    return undefined;
  }
}
