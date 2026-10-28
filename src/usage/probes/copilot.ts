import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ProviderDef } from "../../config/schema";
import { expandSecret } from "../../config/secrets";
import type { Meter, ProbeOptions, ProbeResult } from "../types";
import { parseReset } from "../resets";
import { describeError, getJson } from "./http";

/** GitHub token the Copilot adapter would use, and where it came from. Files are only read. */
export function copilotToken(
  def: ProviderDef,
  env: NodeJS.ProcessEnv,
  home: string,
): { token?: string; source: string } {
  const explicit = expandSecret(def.apiKey);

  if (explicit) {
    return { token: explicit, source: "provider apiKey" };
  }

  for (const name of ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"]) {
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

export async function probeCopilot(def: ProviderDef, o: ProbeOptions): Promise<ProbeResult> {
  const { token, source }              = copilotToken(def, o.env, o.home);
  const facts: Array<[string, string]> = [["Auth", source]];

  if (!o.live) {
    return { state: "unknown", headline: "GitHub login", facts };
  }

  if (!token) {
    return {
      state:    "unknown",
      headline: "CLI login",
      facts,
      meters: [
        { label: "Live quota", note: "needs a GitHub token (COPILOT_GITHUB_TOKEN / GH_TOKEN) or an editor login" },
      ],
    };
  }

  try {
    const json = await getJson(o.fetch, "https://api.github.com/copilot_internal/user", {
      Authorization:            `token ${token}`,
      "Editor-Version":         "vscode/1.99.0",
      "Editor-Plugin-Version":  "copilot-chat/0.26.0",
      "Copilot-Integration-Id": "vscode-chat",
      "User-Agent":             "GitHubCopilotChat/0.26.0",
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
    return { state: "warn", headline: "GitHub login", facts, error: `Live quota: ${describeError(err)}` };
  }
}
