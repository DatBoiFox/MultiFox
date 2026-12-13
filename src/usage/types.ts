import type { ProviderDef } from "../config/schema";
import type { AuthStatus } from "../auth/types";

/** ok = connected, warn = needs attention, error = failing, unknown = can't tell without a call, checking = probe running. */
export type ProbeState = "ok" | "warn" | "error" | "unknown" | "checking";

/** One usage limit: a bar when usedPercent is known, plus text and a reset time. */
export interface Meter {
  label: string;
  usedPercent?: number;

  /** Free text next to the bar, e.g. "120 / 300 left" or "$4.10 / $50". */
  detail?: string;

  /** Epoch ms. */
  resetsAt?: number;

  /** Word before the reset time ("resets" by default, "unloads" for local models). */
  resetVerb?: string;
  note?: string;
}

export interface ProviderStatus {
  name: string;
  type: ProviderDef["type"];
  scope: string;
  state: ProbeState;

  /** Short text for the list row: plan, balance, "local", "no key"… */
  headline?: string;
  plan?: string;
  meters: Meter[];
  facts: Array<[string, string]>;
  models?: string[];

  /** Whether an opt-in live quota probe exists for this provider, and whether it is turned on. */
  live: "unsupported" | "off" | "on";

  /** What the live probe reads, shown next to the toggle. */
  liveSource?: string;
  error?: string;
  fetchedAt?: number;

  /** Providers you sign in to (Claude, Copilot): whether you are signed in and how. */
  signIn?: AuthStatus;
}

export type ProbeResult = Partial<Omit<ProviderStatus, "name" | "type" | "scope" | "live" | "signIn">>;

/** The sign-in an agent of this provider would use, and its token when MultiFox can read it. */
export interface SignIn {
  status: AuthStatus;
  token?: string;
}

export interface ProbeOptions {
  /** The user opted in to the live quota probe for this provider. */
  live: boolean;
  fetch: typeof fetch;
  env: NodeJS.ProcessEnv;
  home: string;

  /** Sign-in of a provider you sign in to (Claude, Copilot). */
  signIn?: SignIn;

  /** Last rate-limit headers seen on real traffic for this provider. */
  headers?: Record<string, string>;
  now: number;
}
