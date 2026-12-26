import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ProviderDef } from "../../config/schema";
import { expandSecret } from "../../config/secrets";
import { COPILOT_TOKEN_ENV } from "../../auth/copilot";
import type { Meter, ProbeOptions, ProbeResult } from "../types";
import { parseReset } from "../resets";
import { HttpError, describeError, getJson } from "./http";

/** GitHub token the Copilot adapter would use, and where it came from. Files are only read. */
function copilotToken(def: ProviderDef, env: NodeJS.ProcessEnv, home: string): { token?: string; source: string } {
  const explicit = expandSecret(def.apiKey);

  if (explicit) {
    return { token: explicit, source: "provider apiKey" };
  }

  for (const name of COPILOT_TOKEN_ENV) {
    if (env[name]) {
      return { token: env[name], source: name };
    }
  }

  const dirs = [join(env.XDG_CONFIG_HOME || join(home, ".config"), "github-copilot")];

  if (env.LOCALAPPDATA) {
    dirs.push(join(env.LOCALAPPDATA, "github-copilot"));
  }

  for (const dir of dirs) {
    for (const file of ["apps.json", "hosts.json"]) {
      try {
        const raw   = JSON.parse(readFileSync(join(dir, file), "utf8")) as Record<string, { oauth_token?: string }>;
        const entry = Object.entries(raw).find(([k, v]) => k.includes("github.com") && v?.oauth_token);

        if (entry) {
          return { token: entry[1].oauth_token, source: `editor login (${file})` };
        }
      } catch {
        // not there
      }
    }
  }

  return { source: "Copilot CLI login" };
}

type Snapshot = {
  entitlement?: number;
  remaining?: number;
  percent_remaining?: number;
  unlimited?: boolean;
  overage_count?: number;
  overage_permitted?: boolean;
};

const SNAPSHOT_LABELS: Record<string, string> = {
  premium_interactions: "Premium requests",
  chat:                 "Chat",
  completions:          "Completions",
};

/** Parse api.github.com/copilot_internal/user (undocumented). */
export function parseCopilotUser(
  json: unknown,
  now = Date.now(),
): { plan?: string; meters: Meter[]; facts: Array<[string, string]> } {
  const obj = (json ?? {}) as {
    copilot_plan?: string;
    quota_reset_date?: string;
    quota_reset_date_utc?: string;
    quota_snapshots?: Record<string, Snapshot>;
  };

  const meters: Meter[]                = [];
  const facts: Array<[string, string]> = [];
  const resetsAt                       = parseReset(obj.quota_reset_date_utc ?? obj.quota_reset_date, now);

  for (const [key, snap] of Object.entries(obj.quota_snapshots ?? {})) {
    if (!snap || typeof snap !== "object") {
      continue;
    }

    const label = SNAPSHOT_LABELS[key] ?? key.replace(/_/g, " ");

    if (snap.unlimited) {
      if (key === "premium_interactions") {
        meters.push({ label, note: "unlimited" });
      }

      continue;
    }

    const usedPercent = typeof snap.percent_remaining === "number" ? 100 - snap.percent_remaining : undefined;

    meters.push({
      label,
      usedPercent: usedPercent === undefined ? undefined : Math.max(0, Math.min(100, usedPercent)),
      detail:
        snap.entitlement !== undefined
          ? `${Math.max(0, Math.floor(snap.remaining ?? 0))} / ${snap.entitlement} left`
          : undefined,
      resetsAt,
    });

    if (snap.overage_count) {
      facts.push(["Overage", `${snap.overage_count} requests${snap.overage_permitted ? "" : " (not permitted)"}`]);
    }
  }

  const plan = obj.copilot_plan ? obj.copilot_plan.charAt(0).toUpperCase() + obj.copilot_plan.slice(1) : undefined;

  return { plan, meters, facts };
}

/** Whether GitHub turned the quota request down because of the token (401/403/404). */
const refused = (err: unknown) => err instanceof HttpError && [401, 403, 404].includes(err.status);

export async function probeCopilot(def: ProviderDef, o: ProbeOptions): Promise<ProbeResult> {
  const explicit = expandSecret(def.apiKey);

  // With a sign-in from MultiFox, use the login a Copilot agent uses; editor logins only help the quota probe.
  const found = copilotToken(def, o.env, o.home);

  const token =
    explicit ||
    o.signIn?.token ||
    (o.signIn ? (found.source.startsWith("editor") ? found.token : undefined) : found.token);

  const source = explicit ? "provider apiKey" : (o.signIn?.status.detail ?? found.source);
  const out = !explicit && o.signIn?.status.state === "out";
  const facts: Array<[string, string]> = [["Auth", source]];

  if (out) {
    facts.push(["Fix", "press c to sign in (Copilot CLI, GitHub CLI or a fine-grained token)"]);

    return { state: "warn", headline: "not signed in", facts };
  }

  const signedIn = !!o.signIn || !!explicit;

  if (!o.live) {
    return { state: signedIn ? "ok" : "unknown", headline: signedIn ? "signed in" : "GitHub login", facts };
  }

  if (!token) {
    return {
      state:    signedIn ? "ok" : "unknown",
      headline: signedIn ? "signed in" : "CLI login",
      facts,
      meters: [
        {
          label: "Live quota",
          note: signedIn
            ? "the Copilot CLI keeps its token in the system keychain: sign in with gh or paste a token to see quota"
            : "needs a GitHub token (COPILOT_GITHUB_TOKEN / GH_TOKEN) or an editor login",
        },
      ],
    };
  }

  try {
    // This endpoint is undocumented and made for GitHub's editor plugins. MultiFox sends its own
    // User-Agent and none of the editor headers (Editor-Version, Editor-Plugin-Version,
    // Copilot-Integration-Id). Only the quota meters depend on this request; agents do not.
    const json = await getJson(o.fetch, "https://api.github.com/copilot_internal/user", {
      Authorization: `token ${token}`,
      "User-Agent":  "MultiFox", // TODO: This might be rejected by GitHub.
    });

    const user  = parseCopilotUser(json, o.now);
    const worst = Math.max(0, ...user.meters.map((m) => m.usedPercent ?? 0));

    return {
      state:    !user.meters.length ? "warn" : worst >= 90 ? "warn" : "ok",
      headline: user.plan ?? "Copilot",
      plan:     user.plan,
      facts:    [...facts, ...user.facts],
      meters: user.meters.length
        ? user.meters
        : [{ label: "Live quota", note: "no quota reported — is the subscription active?" }],
    };
  } catch (err) {
    // Signed in, but GitHub keeps the quota from this kind of token: agents still work.
    if (signedIn && refused(err)) {
      return {
        state:    "ok",
        headline: "signed in",
        facts,
        meters: [
          {
            label: "Live quota",
            note: token.startsWith("github_pat_")
              ? "GitHub does not report quota for fine-grained tokens (agents still work). Sign in with gh or the Copilot CLI to see it"
              : `GitHub did not report quota for this login (${describeError(err)})`,
          },
        ],
      };
    }

    return { state: "warn", headline: "GitHub login", facts, error: `Live quota: ${describeError(err)}` };
  }
}
