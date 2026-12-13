export type AuthStrategy = "apiKey" | "oauthPkce" | "deviceCode" | "delegatedCli";

export type AuthState = "ok" | "expiring" | "expired" | "out";

export interface AuthStatus {
  state: AuthState;

  /** One line for pickers and the Den, e.g. "Max 20x · expires in 3h". */
  detail: string;

  /** Epoch ms when the token stops working, when known. */
  expiresAt?: number;
}

export interface Account {
  id: string;
  provider: string;
  label: string;

  /** Key in the secret store; absent when the login lives outside MultiFox (Claude Code's own files). */
  credentialRef?: string;
  createdAt: number;
}

/** The login an agent of this provider would use: its token when MultiFox can read it, and where it is from. */
export interface Credential {
  token?: string;
  source: string;
}

export interface LoginHooks {
  /** Tell the user something while the login runs (verification URL, code to type…). */
  say(message: string): void;
  signal?: AbortSignal;
}

/** One way to sign in to a provider, as offered in the sign-in wizard. */
export interface LoginMethod {
  id: string;
  label: string;

  /** One line under the label: what it runs or where the value comes from. */
  detail?: string;

  /** The method needs a pasted value; this is the prompt for it. */
  secret?: string;
}

export interface AuthProvider {
  /** Provider type this handles: "claude" | "copilot". */
  id: string;
  title: string;
  strategy: AuthStrategy;
  status(): Promise<AuthStatus> | AuthStatus;

  /** Sign in the default way, without questions (the expiry banner's Re-login). */
  login(hooks: LoginHooks): Promise<string>;
  logout(): Promise<string>;
  refresh?(): Promise<void>;
  listAccounts(): Account[];

  /** The login an agent would use (for the Den's live quota probe). */
  credential?(): Promise<Credential>;

  /** The sign-in methods that work on this machine. Without it, /login runs `login` directly. */
  methods?(): Promise<LoginMethod[]>;

  /** Why a pasted value cannot be used (undefined when it can). */
  checkSecret?(method: string, value: string): string | undefined;

  /** Sign in with one of `methods()`; `secret` is the pasted value of a method that asks for one. */
  loginWith?(method: string, hooks: LoginHooks, secret?: string): Promise<string>;
}

/** Warn this long before a token expires. */
export const EXPIRY_WARN_MS = 5 * 60_000;

export function classify(expiresAt: number | undefined, now = Date.now()): AuthState {
  if (!expiresAt) {
    return "ok";
  }

  if (expiresAt <= now) {
    return "expired";
  }

  return expiresAt - now <= EXPIRY_WARN_MS ? "expiring" : "ok";
}
