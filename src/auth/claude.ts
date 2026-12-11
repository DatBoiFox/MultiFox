import { findOnPath } from "../core/which";
import type { Account, AuthProvider, AuthStatus, LoginHooks, LoginMethod } from "./types";
import { classify } from "./types";
import { CliMissingError, runCli } from "./cli";
import type { SecretStore } from "./store";
import { planName, readClaudeCredentials } from "../usage/probes/claude";
import { formatDuration } from "../tui/theme";

/** How the CLI is run; replaced in tests. */
export type RunCli = (args: string[], hooks: LoginHooks) => Promise<number>;

const NOT_INSTALLED =
  "The claude CLI is not installed. Install Claude Code (npm i -g @anthropic-ai/claude-code), then try again, or paste a token from claude setup-token.";

/** `claude <args>` through the shared CLI runner. */
export const runClaudeCli: RunCli = (args, hooks) =>
  runCli("claude", args, hooks).catch((e: Error) => {
    throw e instanceof CliMissingError ? new Error(NOT_INSTALLED) : e;
  });

/** Where a pasted Claude token or API key is kept (keychain, or the encrypted file). */
export const CLAUDE_TOKEN_REF = "claude:token";

/** A `claude setup-token` token (subscription), as opposed to an API key. */
export function isClaudeOauthToken(value: string): boolean {
  return value.startsWith("sk-ant-oat");
}

/**
 * Every Claude sign-in uses an official route:
 * - `claude auth login`, the Claude Code CLI's browser login (MultiFox reads ~/.claude/.credentials.json);
 * - a long-lived token from `claude setup-token`, passed to Claude Code as CLAUDE_CODE_OAUTH_TOKEN;
 * - an Anthropic API key, passed as ANTHROPIC_API_KEY.
 * Pasted values go to the secret store, never into a config file.
 */
export class ClaudeAuth implements AuthProvider {
  readonly id = "claude";
  readonly title = "Claude";
  readonly strategy = "delegatedCli" as const;

  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly home: string = process.env.USERPROFILE ?? process.env.HOME ?? "",
    private readonly run: RunCli = runClaudeCli,
    private readonly store?: SecretStore,
    private readonly hasCli: () => boolean = () => !!findOnPath("claude"),
  ) {}

  async status(now = Date.now()): Promise<AuthStatus> {
    const stored = await this.stored();

    if (stored) {
      return {
        state:  "ok",
        detail: isClaudeOauthToken(stored) ? "long-lived token (claude setup-token)" : "API key (saved in MultiFox)",
      };
    }

    if (this.env.ANTHROPIC_API_KEY) {
      return { state: "ok", detail: "API key (ANTHROPIC_API_KEY)" };
    }

    if (this.env.CLAUDE_CODE_OAUTH_TOKEN) {
      return { state: "ok", detail: "token (CLAUDE_CODE_OAUTH_TOKEN)" };
    }

    return this.cliStatus(now);
  }

  /** The Claude Code CLI login (~/.claude/.credentials.json). */
  private cliStatus(now = Date.now()): AuthStatus {
    const c = readClaudeCredentials(this.env, this.home);

    if (!c?.accessToken) {
      return { state: "out", detail: "not signed in" };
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

  private async stored(): Promise<string | undefined> {
    return this.store?.get(CLAUDE_TOKEN_REF).catch(() => undefined);
  }

  async methods(): Promise<LoginMethod[]> {
    const out: LoginMethod[] = [];

    if (this.hasCli()) {
      out.push({
        id:     "cli",
        label:  "Sign in with your Claude account",
        detail: "official: claude auth login opens your browser",
      });
    }

    out.push({
      id:     "token",
      label:  "Paste a long-lived token",
      detail: "official: run claude setup-token in a terminal (Claude subscription, valid for a year)",
      secret: "Token from claude setup-token (sk-ant-oat…)",
    });

    if (this.store) {
      out.push({
        id:     "apiKey",
        label:  "Paste an Anthropic API key",
        detail: "pay-as-you-go API billing (console.anthropic.com)",
        secret: "Anthropic API key (sk-ant-api…)",
      });
    }

    return out;
  }

  checkSecret(method: string, value: string): string | undefined {
    const v = value.trim();

    if (method === "token" && !isClaudeOauthToken(v)) {
      return v.startsWith("sk-ant-api")
        ? "That is an API key; pick “Paste an Anthropic API key” instead"
        : "A setup-token token starts with sk-ant-oat";
    }

    if (method === "apiKey" && !v.startsWith("sk-ant-")) {
      return "An Anthropic API key starts with sk-ant-";
    }

    if (method === "apiKey" && isClaudeOauthToken(v)) {
      return "That is a setup-token token; pick “Paste a long-lived token” instead";
    }

    return undefined;
  }

  async login(hooks: LoginHooks): Promise<string> {
    return this.loginWith("cli", hooks);
  }

  async loginWith(method: string, hooks: LoginHooks, secret?: string): Promise<string> {
    if (method === "token" || method === "apiKey") {
      const problem = this.checkSecret(method, secret ?? "");

      if (problem || !this.store) {
        throw new Error(problem ?? "No secret store to keep the token in");
      }

      await this.store.set(CLAUDE_TOKEN_REF, secret!.trim());

      return `Claude: ${method === "token" ? "token" : "API key"} saved (${await this.store.backend()}). New Claude agents use it`;
    }

    hooks.say("Starting claude auth login: finish signing in in your browser");

    const code = await this.run(["auth", "login"], hooks);

    if (code !== 0) {
      throw new Error(`claude auth login exited with code ${code}`);
    }

    const s = this.cliStatus();

    if (s.state === "out") {
      throw new Error("Login finished but no Claude credentials were found");
    }

    // A saved token or key would still win over the new login.
    const replaced = (await this.stored()) ? await this.store!.delete(CLAUDE_TOKEN_REF).then(() => true) : false;

    return `Claude: ${s.detail}${replaced ? " (the token saved in MultiFox was removed)" : ""}`;
  }

  async logout(): Promise<string> {
    if (await this.stored()) {
      await this.store!.delete(CLAUDE_TOKEN_REF);

      return "Removed the Claude token saved in MultiFox";
    }

    const code = await this.run(["auth", "logout"], { say: () => {} });

    if (code !== 0) {
      throw new Error(`claude auth logout exited with code ${code}`);
    }

    return "Logged out of Claude";
  }

  /** The Agent SDK refreshes the CLI token whenever it spawns Claude Code; nothing to do here. */
  listAccounts(): Account[] {
    return readClaudeCredentials(this.env, this.home)?.accessToken
      ? [{ id: "claude:default", provider: "claude", label: "Claude Code login", createdAt: 0 }]
      : [];
  }
}
