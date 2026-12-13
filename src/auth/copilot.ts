import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Account, AuthProvider, AuthStatus, Credential, LoginHooks, LoginMethod } from "./types";
import type { AccountBook, SecretStore } from "./store";
import { cliOutput, runCli, type CliRun } from "./cli";
import { findOnPath } from "../core/which";

const REF = "copilot:github";

/** Env vars a Copilot agent takes a token from, in this order. They win over a CLI login, not over a saved token. */
export const COPILOT_TOKEN_ENV = ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"];

/** `gh auth token` is asked again after this long. */
const GH_TOKEN_TTL_MS = 60_000;

/** What is installed for signing in (looked up when the sign-in wizard opens). */
export interface CopilotTools {
  /** The GitHub Copilot CLI (`copilot login`). VS Code's `copilot` launcher alone does not count. */
  copilotCli(): Promise<boolean>;

  /** The GitHub CLI (`gh auth login`). */
  gh(): boolean;

  /** npm, to install the Copilot CLI. */
  npm(): boolean;

  /** The GitHub CLI's token (`gh auth token`), when gh is installed and signed in. */
  ghToken?(): Promise<string | undefined>;

  /**
   * The Copilot CLI's signed-in user from its config file: "" when someone is signed in but the
   * name is unknown, undefined when no one is. Its token stays in the system keychain.
   */
  copilotCliUser?(): string | undefined;
}

/** The user the Copilot CLI says is signed in (`~/.copilot/config.json`, or under COPILOT_HOME). */
export function readCopilotCliUser(env: NodeJS.ProcessEnv = process.env, home = homedir()): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(env.COPILOT_HOME || join(home, ".copilot"), "config.json"), "utf8")) as {
      logged_in_users?: Array<{ login?: string }>;
      last_logged_in_user?: { login?: string };
    };

    const user = raw.last_logged_in_user ?? raw.logged_in_users?.[0];

    return user ? String(user.login ?? "") : undefined;
  } catch {
    return undefined;
  }
}

export const defaultCopilotTools: CopilotTools = {
  async copilotCli() {
    if (!findOnPath("copilot")) {
      return false;
    }

    // VS Code puts a `copilot` launcher on PATH that only says "GitHub Copilot CLI was not found".
    const out = await cliOutput("copilot", ["--version"]);

    return !!out && /\d+\.\d+\.\d+/.test(out) && !/not found/i.test(out);
  },
  gh:  () => !!findOnPath("gh"),
  npm: () => !!findOnPath("npm"),
  ghToken: async () =>
    findOnPath("gh") ? (await cliOutput("gh", ["auth", "token"], 5_000))?.trim() || undefined : undefined,
  copilotCliUser: () => readCopilotCliUser(),
};

/**
 * Copilot sign-in uses GitHub's official routes only:
 * - `copilot login` (GitHub Copilot CLI) or `gh auth login` (GitHub CLI): the Copilot runtime finds
 *   either login by itself, so MultiFox keeps no token for them;
 * - a fine-grained personal access token with the "Copilot Requests" permission, kept in the secret
 *   store and passed to the runtime. Classic tokens (ghp_) are not accepted by Copilot.
 */
export class CopilotAuth implements AuthProvider {
  readonly id = "copilot";
  readonly title = "GitHub Copilot";
  readonly strategy = "delegatedCli" as const;

  constructor(
    private readonly store: SecretStore,
    private readonly book: AccountBook,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly tools: CopilotTools = defaultCopilotTools,
    private readonly run: CliRun = runCli,
    private readonly now: () => number = Date.now,
  ) {}

  private gh?: { at: number; token: Promise<string | undefined> };

  /**
   * The GitHub login a Copilot agent uses, in the agent's order: a token saved in MultiFox, an env
   * token, then the GitHub CLI or Copilot CLI login (which the Copilot runtime finds by itself).
   */
  async credential(): Promise<Credential> {
    const saved = await this.store.get(REF).catch(() => undefined);

    if (saved) {
      return { token: saved, source: `token saved in MultiFox (${await this.store.backend()})` };
    }

    for (const name of COPILOT_TOKEN_ENV) {
      if (this.env[name]) {
        return { token: this.env[name], source: `token from ${name}` };
      }
    }

    const gh = await this.ghToken();

    if (gh) {
      return { token: gh, source: "GitHub CLI login (gh)" };
    }

    const user = this.tools.copilotCliUser?.();

    if (user !== undefined) {
      return { source: `Copilot CLI login${user ? ` (${user})` : ""}` };
    }

    return { source: "not signed in" };
  }

  async status(): Promise<AuthStatus> {
    const c = await this.credential();

    return c.source === "not signed in" ? { state: "out", detail: c.source } : { state: "ok", detail: c.source };
  }

  /** `gh auth token`, asked at most once a minute (the Den and the expiry banner poll the status). */
  private ghToken(): Promise<string | undefined> {
    if (!this.tools.ghToken) {
      return Promise.resolve(undefined);
    }

    if (!this.gh || this.now() - this.gh.at > GH_TOKEN_TTL_MS) {
      this.gh = { at: this.now(), token: this.tools.ghToken().catch(() => undefined) };
    }

    return this.gh.token;
  }

  async methods(): Promise<LoginMethod[]> {
    const out: LoginMethod[] = [];

    if (await this.tools.copilotCli()) {
      out.push({
        id:     "cli",
        label:  "Sign in with GitHub (Copilot CLI)",
        detail: "official: copilot login opens your browser or shows a code",
      });
    } else if (this.tools.npm()) {
      out.push({
        id:     "install",
        label:  "Install the Copilot CLI and sign in",
        detail: "official: npm install -g @github/copilot, then copilot login",
      });
    }

    if (this.tools.gh()) {
      out.push({
        id:     "gh",
        label:  "Sign in with the GitHub CLI",
        detail: "official: gh auth login --web",
      });
    }

    out.push({
      id:    "token",
      label: "Paste a fine-grained token",
      detail:
        "github.com/settings/personal-access-tokens: Permissions → Copilot Requests (classic ghp_ tokens do not work)",
      secret: "Fine-grained token (github_pat_…)",
    });

    return out;
  }

  checkSecret(method: string, value: string): string | undefined {
    if (method !== "token") {
      return undefined;
    }

    const v = value.trim();

    if (v.startsWith("ghp_")) {
      return "Classic tokens (ghp_) do not work with Copilot: create a fine-grained token with the Copilot Requests permission";
    }

    return /^(github_pat_|gho_|ghu_)\w+$/.test(v) ? undefined : "That does not look like a GitHub token (github_pat_…)";
  }

  /** The expiry banner's Re-login: the official CLI that is installed. */
  async login(hooks: LoginHooks): Promise<string> {
    if (await this.tools.copilotCli()) {
      return this.loginWith("cli", hooks);
    }

    if (this.tools.gh()) {
      return this.loginWith("gh", hooks);
    }

    throw new Error(
      "Neither the Copilot CLI nor the GitHub CLI is installed. Run /login copilot to pick a way to sign in",
    );
  }

  async loginWith(method: string, hooks: LoginHooks, secret?: string): Promise<string> {
    if (method === "token") {
      const problem = this.checkSecret(method, secret ?? "");

      if (problem) {
        throw new Error(problem);
      }

      await this.store.set(REF, secret!.trim());

      this.book.add({ id: REF, provider: "copilot", label: "GitHub token", credentialRef: REF, createdAt: this.now() });

      return `Copilot: token saved (${await this.store.backend()}). New Copilot agents use it`;
    }

    if (method === "install") {
      hooks.say("Installing the GitHub Copilot CLI: npm install -g @github/copilot");

      await this.must("npm", ["install", "-g", "@github/copilot"], hooks);

      method = "cli";
    }

    if (method === "cli") {
      hooks.say("Starting copilot login: finish signing in in your browser");

      await this.must("copilot", ["login"], hooks);
    } else if (method === "gh") {
      hooks.say("Starting gh auth login: finish signing in in your browser");

      // Enter answers "Press Enter to open github.com in your browser".
      await this.must(
        "gh",
        ["auth", "login", "--web", "--hostname", "github.com", "--git-protocol", "https"],
        hooks,
        "\n",
      );
    } else {
      throw new Error(`Unknown sign-in method: ${method}`);
    }

    this.gh = undefined;

    // A token saved in MultiFox would still win over the new login.
    const replaced = !!(await this.store.get(REF));

    if (replaced) {
      await this.store.delete(REF);

      this.book.remove(REF);
    }

    return `Signed in to GitHub with the ${method === "gh" ? "GitHub CLI" : "Copilot CLI"}. New Copilot agents use this login${replaced ? " (the token saved in MultiFox was removed)" : ""}${this.envNote()}`;
  }

  private async must(name: string, args: string[], hooks: LoginHooks, input?: string): Promise<void> {
    const code = await this.run(name, args, hooks, { input });

    if (code !== 0) {
      throw new Error(`${name} ${args.slice(0, 2).join(" ")} exited with code ${code}`);
    }
  }

  /** Env tokens win over a CLI login, also the one just made. */
  private envNote(): string {
    const set = COPILOT_TOKEN_ENV.find((n) => this.env[n]);

    return set ? `. Note: ${set} is set and takes precedence` : "";
  }

  async logout(): Promise<string> {
    if (await this.store.get(REF)) {
      await this.store.delete(REF);

      this.book.remove(REF);

      const next = await this.credential();

      return `Removed the GitHub token saved in MultiFox${next.source === "not signed in" ? "" : `. Copilot agents now use the ${next.source}`}`;
    }

    const c   = await this.credential();
    const env = COPILOT_TOKEN_ENV.find((n) => this.env[n]);

    if (env) {
      throw new Error(`Copilot uses the token in ${env}: unset it to sign out`);
    }

    if (c.source.startsWith("GitHub CLI")) {
      throw new Error("Copilot uses your GitHub CLI login: run gh auth logout to sign out");
    }

    if (c.source.startsWith("Copilot CLI")) {
      throw new Error("Copilot uses your Copilot CLI login: run copilot logout to sign out");
    }

    return "Not signed in to Copilot";
  }

  listAccounts(): Account[] {
    return this.book.list("copilot");
  }
}

/** The token a Copilot agent should use, if MultiFox has one stored. */
export async function storedCopilotToken(store: SecretStore): Promise<string | undefined> {
  return store.get(REF);
}
