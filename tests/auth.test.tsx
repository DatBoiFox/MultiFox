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
import { CopilotAuth, deviceFlow } from "../src/auth/copilot";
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

  it("reports logged out, ok, expiring and expired", () => {
    const h = home();
    const a = new ClaudeAuth({}, h);

    expect(a.status(NOW).state).toBe("out");
    creds(h, NOW + 3600_000);
    expect(a.status(NOW)).toMatchObject({ state: "ok", detail: expect.stringContaining("Max") });
    creds(h, NOW + 3 * 60_000);
    expect(a.status(NOW).state).toBe("expiring");
    creds(h, NOW - 1000);
    expect(a.status(NOW).state).toBe("expired");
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
});

describe("Copilot device flow", () => {
  const json = (body: unknown) => ({ ok: true, json: async () => body }) as Response;

  it("polls until GitHub hands out a token, backing off on slow_down", async () => {
    const answers          = [{ error: "authorization_pending" }, { error: "slow_down" }, { access_token: "gho_abc" }];
    const sleeps: number[] = [];

    const fetch = vi.fn(async (url: string | URL) =>
      String(url).includes("device/code")
        ? json({
            device_code:      "d",
            user_code:        "ABCD-1234",
            verification_uri: "https://github.com/login/device",
            expires_in:       900,
            interval:         5,
          })
        : json(answers.shift()),
    ) as unknown as typeof globalThis.fetch;

    const said: string[] = [];

    const token = await deviceFlow(
      { clientId: "cid", fetch, sleep: async (ms) => void sleeps.push(ms), now: () => NOW },
      { say: (m) => said.push(m) },
    );

    expect(token).toBe("gho_abc");
    expect(said[0]).toContain("ABCD-1234");
    expect(sleeps).toEqual([5000, 5000, 10000]);
  });

  it("stops on a denied login", async () => {
    const fetch = vi.fn(async (url: string | URL) =>
      String(url).includes("device/code")
        ? json({ device_code: "d", user_code: "U", verification_uri: "v", expires_in: 900, interval: 1 })
        : json({ error: "access_denied" }),
    ) as unknown as typeof globalThis.fetch;

    await expect(
      deviceFlow({ clientId: "c", fetch, sleep: async () => undefined, now: () => NOW }, { say: () => undefined }),
    ).rejects.toThrow(/denied/);
  });

  it("stores the token and the account on login, removes both on logout", async () => {
    env = tempEnv();

    const store = new SecretStore(env.home, false);
    const book  = new AccountBook(env.home);

    const fetch = vi.fn(async (url: string | URL) =>
      String(url).includes("device/code")
        ? json({ device_code: "d", user_code: "U", verification_uri: "v", expires_in: 900, interval: 1 })
        : json({ access_token: "gho_x" }),
    ) as unknown as typeof globalThis.fetch;

    const auth = new CopilotAuth(store, book, { fetch, sleep: async () => undefined, now: () => NOW }, {});

    expect((await auth.status()).state).toBe("out");
    await auth.login({ say: () => undefined });
    expect((await auth.status()).state).toBe("ok");
    expect(auth.listAccounts()).toHaveLength(1);
    await auth.logout();
    expect(await store.get("copilot:github")).toBeUndefined();
    expect(auth.listAccounts()).toHaveLength(0);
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
      ui: { notify: (t: string) => notes.push(t), pick() {} },
    } as unknown as CommandContext;

    await runCommand("/login claude", ctx);
    await runCommand("/logout claude", ctx);
    expect(login).toHaveBeenCalled();
    expect(logout).toHaveBeenCalled();
    expect(notes).toEqual(expect.arrayContaining(["Signed in", "Signed out"]));
    await expect(runCommand("/login nope", ctx)).rejects.toThrow(/Usage/);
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
