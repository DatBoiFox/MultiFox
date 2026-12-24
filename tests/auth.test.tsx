import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createCipheriv, randomBytes, scryptSync } from "node:crypto";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { render, cleanup } from "ink-testing-library";
import { tempEnv } from "./helpers";
import { loadConfig } from "../src/config/loader";
import { AgentManager } from "../src/core/agent-manager";
import { App } from "../src/tui/App";
import { MouseProvider } from "../src/tui/Clickable";
import { AccountBook, SecretStore, classify, EXPIRY_WARN_MS, type AuthProvider } from "../src/auth";
import { ClaudeAuth } from "../src/auth/claude";
import { CopilotAuth, readCopilotCliUser, type CopilotTools } from "../src/auth/copilot";
import { claudeCredentials, withClaudeCredentials } from "../src/providers/claude";
import { loginPicker } from "../src/commands/login";
import { runCommand } from "../src/commands";
import type { CommandContext } from "../src/commands/types";

const wait  = (ms: number) => new Promise((r) => setTimeout(r, ms));
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
let env: ReturnType<typeof tempEnv> | undefined;
let manager: AgentManager | undefined;

afterEach(async () => {
  cleanup();
  await manager?.shutdown?.();
  manager = undefined;
  env?.cleanup();
  env = undefined;
});

const NOW = Date.UTC(2026, 9, 30, 12, 0, 0);

describe("classify", () => {
  it("flags tokens that are expired or within five minutes of expiring", () => {
    expect(classify(undefined, NOW)).toBe("ok");
    expect(classify(NOW + EXPIRY_WARN_MS + 1000, NOW)).toBe("ok");
    expect(classify(NOW + EXPIRY_WARN_MS - 1000, NOW)).toBe("expiring");
    expect(classify(NOW - 1, NOW)).toBe("expired");
  });
});

describe("SecretStore", () => {
  it("round-trips through the encrypted file and keeps tokens out of plain text", async () => {
    env = tempEnv();

    const store = new SecretStore(env.home, false);

    await store.set("a", "ghu_secret_token");
    expect(await store.get("a")).toBe("ghu_secret_token");
    expect(readFileSync(join(env.home, "secrets.enc.json"), "utf8")).not.toContain("ghu_secret_token");
    await store.delete("a");
    expect(await store.get("a")).toBeUndefined();
  });

  it("uses a random key kept in a separate file, not one derived from the machine", async () => {
    env = tempEnv();

    const store = new SecretStore(env.home, false);

    await store.set("a", "ghu_secret_token");

    const file = JSON.parse(readFileSync(join(env.home, "secrets.enc.json"), "utf8"));

    expect(file.v).toBe(2);
    expect(Buffer.from(readFileSync(join(env.home, "secrets.key"), "utf8").trim(), "base64")).toHaveLength(32);

    // a second store on the same folder reads it; a different folder (new random key) cannot
    expect(await new SecretStore(env.home, false).get("a")).toBe("ghu_secret_token");

    const other = tempEnv();

    try {
      mkdirSync(other.home, { recursive: true });
      writeFileSync(join(other.home, "secrets.enc.json"), readFileSync(join(env.home, "secrets.enc.json")));
      expect(await new SecretStore(other.home, false).get("a")).toBeUndefined();
    } finally {
      other.cleanup();
    }
  });

  it("migrates a file written with the old machine-derived key", async () => {
    env = tempEnv();
    mkdirSync(env.home, { recursive: true });

    const iv = randomBytes(12);

    const c = createCipheriv(
      "aes-256-gcm",
      scryptSync(`${hostname()}:${userInfo().username}`, "multifox-secrets-v1", 32),
      iv,
    );

    const data = Buffer.concat([c.update(JSON.stringify({ old: "tok" }), "utf8"), c.final()]);

    writeFileSync(
      join(env.home, "secrets.enc.json"),
      JSON.stringify({
        iv:   iv.toString("base64"),
        tag:  c.getAuthTag().toString("base64"),
        data: data.toString("base64"),
      }),
    );

    const store = new SecretStore(env.home, false);

    expect(await store.get("old")).toBe("tok");
    expect(JSON.parse(readFileSync(join(env.home, "secrets.enc.json"), "utf8")).v).toBe(2);
    expect(await new SecretStore(env.home, false).get("old")).toBe("tok");
  });

  it("moves file-stored tokens into the keychain once one is available", async () => {
    env = tempEnv();
    await new SecretStore(env.home, false).set("a", "tok");

    const vault = new Map<string, string>();
    const store = new SecretStore(env.home);

    (store as any).keyring = Promise.resolve({
      Entry: class {
        constructor(
          _s: string,
          private ref: string,
        ) {}

        getPassword = () => vault.get(this.ref) ?? null;
        setPassword = (v: string) => void vault.set(this.ref, v);
        deletePassword = () => vault.delete(this.ref);
      },
    });

    expect(await store.get("a")).toBe("tok");
    expect(vault.get("a")).toBe("tok");
    expect(await new SecretStore(env.home, false).get("a")).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("creates the secret files owner-only", async () => {
    env = tempEnv();
    await new SecretStore(env.home, false).set("a", "x");

    for (const n of ["secrets.enc.json", "secrets.key"]) {
      expect(statSync(join(env.home, n)).mode & 0o777).toBe(0o600);
    }
  });

  it("stores accounts as references only", () => {
    env = tempEnv();

    const book = new AccountBook(env.home);

    book.add({ id: "x", provider: "copilot", label: "work", credentialRef: "x", createdAt: 1 });
    expect(book.list("copilot")).toHaveLength(1);
    expect(book.remove("x")?.label).toBe("work");
    expect(book.list()).toHaveLength(0);
  });
});

describe("ClaudeAuth", () => {
  const home = () => {
    env = tempEnv();
    mkdirSync(join(env.home, ".claude"), { recursive: true });

    return env.home;
  };

  const creds = (h: string, expiresAt: number) =>
    writeFileSync(
      join(h, ".claude", ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "t", expiresAt, subscriptionType: "max" } }),
    );

  it("reports logged out, ok, expiring and expired", async () => {
    const h = home();
    const a = new ClaudeAuth({}, h);

    expect((await a.status(NOW)).state).toBe("out");
    creds(h, NOW + 3600_000);
    expect(await a.status(NOW)).toMatchObject({ state: "ok", detail: expect.stringContaining("Max") });
    creds(h, NOW + 3 * 60_000);
    expect((await a.status(NOW)).state).toBe("expiring");
    creds(h, NOW - 1000);
    expect((await a.status(NOW)).state).toBe("expired");
  });

  it("delegates login to the claude CLI and checks the result", async () => {
    const h = home();

    const run = vi.fn(async () => {
      creds(h, Date.now() + 3600_000);

      return 0;
    });

    const a = new ClaudeAuth({}, h, run);

    await expect(a.login({ say: () => undefined })).resolves.toContain("Claude");
    expect(run).toHaveBeenCalledWith(["auth", "login"], expect.anything());

    await expect(new ClaudeAuth({}, h, async () => 1).login({ say: () => undefined })).rejects.toThrow(
      /exited with code 1/,
    );
  });

  it("offers the official CLI login, a setup-token token and an API key", async () => {
    const h     = home();
    const store = new SecretStore(h, false);

    const ids = async (cli: boolean) =>
      (
        await new ClaudeAuth(
          {},
          h,
          async () => 0,
          store,
          () => cli,
        ).methods()
      ).map((m) => m.id);

    expect(await ids(true)).toEqual(["cli", "token", "apiKey"]);

    // Without Claude Code installed, the CLI login is not offered.
    expect(await ids(false)).toEqual(["token", "apiKey"]);
  });

  it("keeps a pasted token or key in the secret store and checks what kind it is", async () => {
    const h     = home();
    const store = new SecretStore(h, false);

    const a = new ClaudeAuth(
      {},
      h,
      async () => 0,
      store,
      () => true,
    );

    expect(a.checkSecret("token", "sk-ant-api03-x")).toMatch(/API key/);
    expect(a.checkSecret("apiKey", "sk-ant-oat01-x")).toMatch(/setup-token/);
    expect(a.checkSecret("token", "sk-ant-oat01-x")).toBeUndefined();
    await expect(a.loginWith("token", { say: () => undefined }, "nope")).rejects.toThrow(/sk-ant-oat/);

    await a.loginWith("token", { say: () => undefined }, "sk-ant-oat01-abc");
    expect(await store.get("claude:token")).toBe("sk-ant-oat01-abc");
    expect(await a.status()).toMatchObject({ state: "ok", detail: expect.stringContaining("setup-token") });

    // Signing in with the CLI later replaces the saved token, which would otherwise still win.
    creds(h, Date.now() + 3600_000);
    await expect(a.loginWith("cli", { say: () => undefined })).resolves.toContain("removed");
    expect(await store.get("claude:token")).toBeUndefined();

    await a.loginWith("apiKey", { say: () => undefined }, "sk-ant-api03-k");
    expect(await a.logout()).toMatch(/Removed/);
    expect(await store.get("claude:token")).toBeUndefined();
  });

  it("passes a setup-token token as CLAUDE_CODE_OAUTH_TOKEN and an API key as ANTHROPIC_API_KEY", async () => {
    env = tempEnv();

    expect(await claudeCredentials({ type: "claude", apiKey: "sk-ant-oat01-t" })).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-t",
    });

    expect(await claudeCredentials({ type: "claude", apiKey: "sk-ant-api03-k" })).toEqual({
      ANTHROPIC_API_KEY: "sk-ant-api03-k",
    });

    // A token is not shadowed by an API key from the environment.
    expect(withClaudeCredentials({ ANTHROPIC_API_KEY: "env", PATH: "/bin" }, { CLAUDE_CODE_OAUTH_TOKEN: "t" })).toEqual(
      { CLAUDE_CODE_OAUTH_TOKEN: "t", PATH: "/bin" },
    );
  });
});

describe("CopilotAuth", () => {
  const tools = (over: Partial<CopilotTools> = {}): CopilotTools => ({
    copilotCli: async () => false,
    gh:         () => false,
    npm:        () => true,
    ...over,
  });

  const make = (over: Partial<CopilotTools> = {}, run = vi.fn(async () => 0), envVars = {}) => {
    env = tempEnv();

    const store = new SecretStore(env.home, false);
    const book  = new AccountBook(env.home);

    return { store, book, run, auth: new CopilotAuth(store, book, envVars, tools(over), run, () => NOW) };
  };

  it("offers only official sign-ins: the Copilot CLI (or installing it), the GitHub CLI and a token", async () => {
    expect((await make({ copilotCli: async () => true }).auth.methods()).map((m) => m.id)).toEqual(["cli", "token"]);
    expect((await make({ gh: () => true }).auth.methods()).map((m) => m.id)).toEqual(["install", "gh", "token"]);
    expect((await make({ npm: () => false }).auth.methods()).map((m) => m.id)).toEqual(["token"]);
  });

  it("runs copilot login, gh auth login, or installs the Copilot CLI first", async () => {
    const say = () => undefined;
    const a   = make({ copilotCli: async () => true });

    await expect(a.auth.loginWith("cli", { say })).resolves.toContain("Copilot CLI");
    expect(a.run).toHaveBeenCalledWith("copilot", ["login"], expect.anything(), { input: undefined });

    const g = make({ gh: () => true });

    await g.auth.loginWith("gh", { say });

    expect(g.run).toHaveBeenCalledWith("gh", expect.arrayContaining(["auth", "login", "--web"]), expect.anything(), {
      input: "\n",
    });

    const i = make();

    await i.auth.loginWith("install", { say });
    expect(i.run.mock.calls.map((c: unknown[]) => c[0])).toEqual(["npm", "copilot"]);

    const failing = make(
      { copilotCli: async () => true },
      vi.fn(async () => 1),
    );

    await expect(failing.auth.loginWith("cli", { say })).rejects.toThrow(/exited with code 1/);
  });

  it("re-login uses the installed CLI, and says what to do when there is none", async () => {
    await expect(make({ gh: () => true }).auth.login({ say: () => undefined })).resolves.toContain("GitHub CLI");
    await expect(make().auth.login({ say: () => undefined })).rejects.toThrow(/\/login copilot/);
  });

  it("refuses classic tokens and keeps a fine-grained one, which a CLI login later replaces", async () => {
    const { auth, store } = make({ copilotCli: async () => true });

    expect(auth.checkSecret("token", "ghp_abc")).toMatch(/Classic tokens/);
    expect(auth.checkSecret("token", "hello")).toMatch(/does not look like/);
    expect((await auth.status()).state).toBe("out");
    await auth.loginWith("token", { say: () => undefined }, "github_pat_abc");
    expect(await store.get("copilot:github")).toBe("github_pat_abc");
    expect((await auth.status()).state).toBe("ok");
    expect(auth.listAccounts()).toHaveLength(1);

    await expect(auth.loginWith("cli", { say: () => undefined })).resolves.toContain("removed");
    expect(await store.get("copilot:github")).toBeUndefined();
    expect(auth.listAccounts()).toHaveLength(0);
  });

  it("uses a saved token before an env token, and an env token before a CLI login", async () => {
    const { auth } = make(
      { copilotCli: async () => true },
      vi.fn(async () => 0),
      { GH_TOKEN: "x" },
    );

    expect((await auth.status()).detail).toContain("GH_TOKEN");
    await expect(auth.loginWith("token", { say: () => undefined }, "github_pat_x")).resolves.not.toContain("GH_TOKEN");
    expect(await auth.credential()).toMatchObject({ token: "github_pat_x", source: expect.stringContaining("saved") });
    await expect(auth.loginWith("cli", { say: () => undefined })).resolves.toContain("GH_TOKEN is set");
    expect(await auth.credential()).toMatchObject({ token: "x", source: "token from GH_TOKEN" });
  });

  it("sees a GitHub CLI or Copilot CLI login as signed in", async () => {
    const ghToken = vi.fn(async () => "gho_abc");
    const gh      = make({ ghToken });

    expect(await gh.auth.status()).toEqual({ state: "ok", detail: "GitHub CLI login (gh)" });
    expect((await gh.auth.credential()).token).toBe("gho_abc");
    await gh.auth.status();
    expect(ghToken).toHaveBeenCalledTimes(1); // asked once a minute at most

    const cli = make({ copilotCliUser: () => "octocat" });

    expect(await cli.auth.status()).toEqual({ state: "ok", detail: "Copilot CLI login (octocat)" });
    expect((await cli.auth.credential()).token).toBeUndefined();
    expect((await make().auth.status()).state).toBe("out");
  });

  it("logs out of a saved token, and says how to sign out of a CLI login", async () => {
    const a = make({ ghToken: async () => "gho_abc" });

    await a.auth.loginWith("token", { say: () => undefined }, "github_pat_x");
    await expect(a.auth.logout()).resolves.toMatch(/Removed .* now use the GitHub CLI login/);
    await expect(a.auth.logout()).rejects.toThrow(/gh auth logout/);
    await expect(make({ copilotCliUser: () => "" }).auth.logout()).rejects.toThrow(/copilot logout/);
    await expect(make().auth.logout()).resolves.toBe("Not signed in to Copilot");
  });

  it("reads the Copilot CLI's signed-in user from its config file", () => {
    env = tempEnv();
    mkdirSync(join(env.home, ".copilot"), { recursive: true });
    expect(readCopilotCliUser({}, env.home)).toBeUndefined();

    writeFileSync(
      join(env.home, ".copilot", "config.json"),
      JSON.stringify({ last_logged_in_user: { host: "https://github.com", login: "octocat" } }),
    );

    expect(readCopilotCliUser({}, env.home)).toBe("octocat");
    expect(readCopilotCliUser({ COPILOT_HOME: join(env.home, "nope") }, env.home)).toBeUndefined();
  });
});

function fakeProvider(over: Partial<AuthProvider>): AuthProvider {
  return {
    id:           "claude",
    title:        "Claude (subscription)",
    strategy:     "delegatedCli",
    status:       () => ({ state: "ok", detail: "Max" }),
    login:        async () => "ok",
    logout:       async () => "bye",
    listAccounts: () => [],
    ...over,
  };
}

function setup() {
  env = tempEnv();
  mkdirSync(join(env.project, ".multifox"), { recursive: true });

  const { config, paths } = loadConfig(env.project, { icons: "ascii" });

  manager = new AgentManager(config, paths, env.project);

  return manager;
}

describe("/login /logout /accounts", () => {
  it("runs the provider's login and logout", async () => {
    const m      = setup();
    const login  = vi.fn(async () => "Signed in");
    const logout = vi.fn(async () => "Signed out");

    m.auth.providers[0] = fakeProvider({ login, logout });

    const notes: string[] = [];

    const ctx = {
      manager: m,
      reload() {},
      ui: {
        notify: (t: string) => notes.push(t),
        pick() {},

        // /logout asks first; answer yes.
        startWizard: (spec: { onDone: (a: Record<string, string>) => unknown }) => void spec.onDone({ ok: "yes" }),
      },
    } as unknown as CommandContext;

    await runCommand("/login claude", ctx);
    await runCommand("/logout claude", ctx);
    await new Promise((r) => setTimeout(r, 10));
    expect(login).toHaveBeenCalled();
    expect(logout).toHaveBeenCalled();
    expect(notes).toEqual(expect.arrayContaining(["Signed in", "Signed out"]));
    await expect(runCommand("/login nope", ctx)).rejects.toThrow(/Usage/);
  });

  it("/login lists the ways to sign in and asks for a pasted token in a masked step", async () => {
    const m     = setup();
    const store = new SecretStore(env!.home, false);
    const book  = new AccountBook(env!.home);
    const run   = vi.fn(async () => 0);

    m.auth.providers[1] = new CopilotAuth(
      store,
      book,
      {},
      { copilotCli: async () => true, gh: () => false, npm: () => true },
      run,
    );

    let picked: any;
    let wizard: any;
    const notes: string[] = [];

    const ctx = {
      manager: m,
      reload() {},
      ui: {
        notify:      (t: string) => notes.push(t),
        pick:        (s: unknown) => (picked = s),
        startWizard: (s: unknown) => (wizard = s),
      },
    } as unknown as CommandContext;

    await runCommand("/login copilot", ctx);
    expect(picked.items.map((i: any) => i.value)).toEqual(["cli", "token"]);

    await picked.onSelect({ value: "token" });
    expect(wizard.steps[0].secret).toBe(true);
    expect(wizard.steps[0].validate("ghp_x")).toMatch(/Classic/);
    await wizard.onDone({ secret: "github_pat_y" });
    expect(await store.get("copilot:github")).toBe("github_pat_y");

    // Signed in now: "keep" comes first and is selected.
    const again = await loginPicker(ctx, "copilot");

    expect(again.items[0]!.value).toBe("keep");
    expect(again.current).toBe("keep");
    picked.onSelect({ value: "cli" });
    await wait(20);
    expect(run).toHaveBeenCalledWith("copilot", ["login"], expect.anything(), { input: undefined });
    expect(notes.some((n) => n.includes("Signed in to GitHub"))).toBe(true);
  });

  it("opens an accounts picker listing each provider with its state", async () => {
    const m = setup();

    m.auth.providers[0] = fakeProvider({ status: () => ({ state: "expiring", detail: "Max · expires in 3m" }) });

    let spec: any;

    const ctx = {
      manager: m,
      reload() {},
      ui: { notify() {}, pick: (s: unknown) => (spec = s) },
    } as unknown as CommandContext;

    await runCommand("/accounts", ctx);
    expect(spec.items.map((i: any) => i.value)).toEqual(["claude", "copilot"]);
    expect(spec.items[0].detail).toContain("expires in 3m");
  });
});

describe("Mouse: expiry banner", () => {
  it("shows the expiry banner and Re-login runs /login", async () => {
    const m     = setup();
    const login = vi.fn(async () => "Signed in");

    m.auth.providers[0] = fakeProvider({ status: () => ({ state: "expiring", detail: "token expires in 3m" }), login });

    const events = new EventEmitter();

    const r = render(
      <MouseProvider events={events}>
        <App manager={m} version="0.1.0" iconMode="ascii" reload={() => undefined} onExit={() => undefined} watchAuth />
      </MouseProvider>,
    );

    await wait(500);
    expect(strip(r.lastFrame()!)).toContain("token expires in 3m");

    const lines = strip(r.lastFrame()!).split("\n");
    const y     = lines.findIndex((l) => l.includes("[Re-login]"));

    expect(y).toBeGreaterThanOrEqual(0);
    events.emit("mouse", { kind: "down", button: "left", x: lines[y]!.indexOf("[Re-login]"), y });
    await wait(80);
    expect(login).toHaveBeenCalled();
  });
});
