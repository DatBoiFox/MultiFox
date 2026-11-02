import { spawn } from "node:child_process";
import { findOnPath, spawnPlan } from "../core/which";
import type { Account, AuthProvider, AuthStatus, LoginHooks } from "./types";
import { classify } from "./types";
import { planName, readClaudeCredentials } from "../usage/probes/claude";
import { formatDuration } from "../tui/theme";

/** How the CLI is run; replaced in tests. */
export type RunCli = (args: string[], hooks: LoginHooks) => Promise<number>;

const NOT_INSTALLED =
  "The claude CLI is not installed. Install Claude Code (npm i -g @anthropic-ai/claude-code), then try again.";

/**
 * Runs `claude <args>`. The executable is looked up on PATH by MultiFox (never in the current
 * folder, which may be a cloned repo with its own `claude.cmd`) and started without `shell: true`.
 */
export const runClaudeCli: RunCli = (args, hooks) =>
  new Promise((resolve, reject) => {
    const exe = findOnPath("claude");

    if (!exe) {
      reject(new Error(NOT_INSTALLED));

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
      stdio:                    ["ignore", "pipe", "pipe"],
      signal:                   hooks.signal,
      windowsVerbatimArguments: plan.verbatim,
      env:                      process.platform === "win32" ? { ...process.env, NoDefaultCurrentDirectoryInExePath: "1" } : process.env,
    });

    const onData = (buf: Buffer) => {
      for (const line of buf.toString("utf8").split(/\r?\n/)) {
        if (line.trim()) {
          hooks.say(line.trim());
        }
      }
    };

    child.stdout!.on("data", onData);
    child.stderr!.on("data", onData);
    child.on("error", (e) => reject(/ENOENT/.test(String(e)) ? new Error(NOT_INSTALLED) : e));
    child.on("close", (code) => resolve(code ?? 1));
  });

/**
 * Claude login is delegated to the official CLI instead of reimplementing its OAuth client. MultiFox
 * only reads the result (~/.claude/.credentials.json) and runs `claude auth login|logout` for you.
 */
export class ClaudeAuth implements AuthProvider {
  readonly id = "claude";
  readonly title = "Claude (subscription)";
  readonly strategy = "delegatedCli" as const;

  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly home: string = process.env.USERPROFILE ?? process.env.HOME ?? "",
    private readonly run: RunCli = runClaudeCli,
  ) {}

  status(now = Date.now()): AuthStatus {
    if (this.env.ANTHROPIC_API_KEY) {
      return { state: "ok", detail: "API key (ANTHROPIC_API_KEY)" };
    }

    const c = readClaudeCredentials(this.env, this.home);

    if (!c?.accessToken) {
      return { state: "out", detail: "not logged in" };
    }

    const plan  = planName(c) ?? "subscription";
    const state = classify(c.expiresAt, now);

    if (state === "expired") {
      return { state, detail: `${plan} · token expired`, expiresAt: c.expiresAt };
    }

    return {
      state,
      detail:    c.expiresAt ? `${plan} · expires in ${formatDuration(c.expiresAt - now)}` : plan,
      expiresAt: c.expiresAt,
    };
  }

  async login(hooks: LoginHooks): Promise<string> {
    hooks.say("Starting `claude auth login`: finish signing in in your browser");

    const code = await this.run(["auth", "login"], hooks);

    if (code !== 0) {
      throw new Error(`claude auth login exited with code ${code}`);
    }

    const s = this.status();

    if (s.state === "out") {
      throw new Error("Login finished but no Claude credentials were found");
    }

    return `Claude: ${s.detail}`;
  }

  async logout(): Promise<string> {
    const code = await this.run(["auth", "logout"], { say: () => {} });

    if (code !== 0) {
      throw new Error(`claude auth logout exited with code ${code}`);
    }

    return "Logged out of Claude";
  }

  /** The Agent SDK refreshes the token whenever it spawns Claude Code; nothing to do here. */
  listAccounts(): Account[] {
    return this.status().state === "out"
      ? []
      : [{ id: "claude:default", provider: "claude", label: "Claude Code login", createdAt: 0 }];
  }
}
