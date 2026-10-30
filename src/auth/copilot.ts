import type { Account, AuthProvider, AuthStatus, LoginHooks } from "./types";
import type { AccountBook, SecretStore } from "./store";

/** GitHub OAuth app id for the device sign-in. Set MULTIFOX_GITHUB_CLIENT_ID. */
export const DEFAULT_GITHUB_CLIENT_ID = "";

interface DeviceCode {
  device_code: string;
  user_code: string;
  verification_uri: string;
  expires_in: number;
  interval: number;
}

export interface DeviceFlowOptions {
  clientId: string;
  fetch: typeof fetch;
  sleep(ms: number): Promise<void>;
  now(): number;
}

const post = async (f: typeof fetch, url: string, body: Record<string, string>) => {
  const res = await f(url, {
    method:  "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body:    JSON.stringify(body),
  });

  if (!res.ok) {
    throw new Error(`GitHub answered ${res.status} ${res.statusText}`);
  }

  return (await res.json()) as Record<string, any>;
};

/** RFC 8628 device authorization grant against github.com. Resolves with the access token. */
export async function deviceFlow(o: DeviceFlowOptions, hooks: LoginHooks): Promise<string> {
  const dc = (await post(o.fetch, "https://github.com/login/device/code", {
    client_id: o.clientId,
    scope:     "read:user",
  })) as unknown as DeviceCode;

  if (!dc.device_code) {
    throw new Error("GitHub did not return a device code");
  }

  hooks.say(`Open ${dc.verification_uri} and enter the code ${dc.user_code}`);

  let interval   = Math.max(1, dc.interval ?? 5) * 1000;
  const deadline = o.now() + dc.expires_in * 1000;

  while (o.now() < deadline) {
    if (hooks.signal?.aborted) {
      throw new Error("Login cancelled");
    }

    await o.sleep(interval);

    const r = await post(o.fetch, "https://github.com/login/oauth/access_token", {
      client_id:   o.clientId,
      device_code: dc.device_code,
      grant_type:  "urn:ietf:params:oauth:grant-type:device_code",
    });

    if (typeof r.access_token === "string") {
      return r.access_token;
    }

    switch (r.error) {
      case "authorization_pending":
        break;
      case "slow_down":
        interval += 5000;
        break;
      case "expired_token":
        throw new Error("The login code expired. Run /login copilot again");
      case "access_denied":
        throw new Error("Login was denied on GitHub");
      default:
        throw new Error(`GitHub login failed: ${r.error_description ?? r.error ?? "unknown error"}`);
    }
  }

  throw new Error("The login code expired. Run /login copilot again");
}

const REF = "copilot:github";

export class CopilotAuth implements AuthProvider {
  readonly id = "copilot";
  readonly title = "GitHub Copilot";
  readonly strategy = "deviceCode" as const;

  constructor(
    private readonly store: SecretStore,
    private readonly book: AccountBook,
    private readonly flow: Pick<DeviceFlowOptions, "fetch" | "sleep" | "now"> = {
      fetch: (...a) => fetch(...a),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      now:   () => Date.now(),
    },
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  async status(): Promise<AuthStatus> {
    for (const name of ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"]) {
      if (this.env[name]) {
        return { state: "ok", detail: `token from ${name}` };
      }
    }

    if (await this.store.get(REF)) {
      return { state: "ok", detail: `GitHub login · ${await this.store.backend()}` };
    }

    return { state: "out", detail: "not logged in (or using the Copilot CLI login)" };
  }

  async login(hooks: LoginHooks): Promise<string> {
    const clientId = this.env.MULTIFOX_GITHUB_CLIENT_ID || DEFAULT_GITHUB_CLIENT_ID;
    const token    = await deviceFlow({ ...this.flow, clientId }, hooks);

    await this.store.set(REF, token);

    this.book.add({ id: REF, provider: "copilot", label: "GitHub", credentialRef: REF, createdAt: this.flow.now() });

    return "Signed in to GitHub. New Copilot agents use this login";
  }

  async logout(): Promise<string> {
    await this.store.delete(REF);

    this.book.remove(REF);

    return "Removed the stored GitHub token";
  }

  listAccounts(): Account[] {
    return this.book.list("copilot");
  }
}

/** The token a Copilot agent should use, if MultiFox has one stored. */
export async function storedCopilotToken(store: SecretStore): Promise<string | undefined> {
  return store.get(REF);
}
