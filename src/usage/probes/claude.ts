import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ProviderDef } from "../../config/schema";
import { expandSecret } from "../../config/secrets";
import type { Meter, ProbeOptions, ProbeResult } from "../types";
import { parseReset } from "../resets";
import { describeError, getJson, usd } from "./http";

export interface ClaudeCredentials {
  accessToken?: string;
  expiresAt?: number;
  subscriptionType?: string;
  rateLimitTier?: string;
}

/** Read the Claude Code login (Windows/Linux). Read-only: the token is never refreshed here. */
export function readClaudeCredentials(env: NodeJS.ProcessEnv, home: string): ClaudeCredentials | undefined {
  const dir = env.CLAUDE_CONFIG_DIR || join(home, ".claude");

  try {
    const raw = JSON.parse(readFileSync(join(dir, ".credentials.json"), "utf8")) as {
      claudeAiOauth?: ClaudeCredentials;
    };

    return raw.claudeAiOauth;
  } catch {
    return undefined;
  }
}

/** "max" + "default_claude_max_20x" → "Max 20x". */
export function planName(c: ClaudeCredentials | undefined): string | undefined {
  if (!c?.subscriptionType) {
    return undefined;
  }

  const base = c.subscriptionType.charAt(0).toUpperCase() + c.subscriptionType.slice(1);
  const mult = /(\d+x)\b/.exec(c.rateLimitTier ?? "")?.[1];

  return mult ? `${base} ${mult}` : base;
}

const WINDOW_LABELS: Record<string, string> = {
  five_hour:            "Session (5h)",
  seven_day:            "Weekly",
  seven_day_opus:       "Weekly · Opus",
  seven_day_sonnet:     "Weekly · Sonnet",
  seven_day_oauth_apps: "Weekly · apps",
  session:              "Session (5h)",
  weekly_all:           "Weekly",
};

type Window = { utilization?: number | null; percent?: number | null; resets_at?: string | number | null };

/**
 * Parse /api/oauth/usage. Two shapes exist: keyed windows (five_hour, seven_day…) and a newer
 * list of { kind, percent, resets_at } entries. Both are undocumented, so read defensively.
 */
export function parseClaudeUsage(json: unknown, now = Date.now()): { meters: Meter[]; facts: Array<[string, string]> } {
  const meters: Meter[] = [];
  const facts: Array<[string, string]> = [];
  const obj = (json ?? {}) as Record<string, unknown>;

  const pct = (w: Window) => {
    const v = w.utilization ?? w.percent;

    return typeof v === "number" ? Math.max(0, Math.min(100, v)) : undefined;
  };

  for (const [key, label] of Object.entries(WINDOW_LABELS)) {
    const w = obj[key] as Window | null | undefined;

    if (!w || typeof w !== "object") {
      continue;
    }

    const usedPercent = pct(w);

    if (usedPercent === undefined) {
      continue;
    }

    meters.push({ label, usedPercent, resetsAt: parseReset(w.resets_at, now) });
  }

  for (const value of Object.values(obj)) {
    if (!Array.isArray(value)) {
      continue;
    }

    for (const item of value as Array<Window & { kind?: string; model?: string; scope?: string; name?: string }>) {
      if (!item || typeof item !== "object" || !item.kind) {
        continue;
      }

      const usedPercent = pct(item);

      if (usedPercent === undefined) {
        continue;
      }

      const scoped = item.model ?? item.scope ?? item.name;
      const label  = WINDOW_LABELS[item.kind] ?? (scoped ? `Weekly · ${scoped}` : item.kind.replace(/_/g, " "));

      if (meters.some((m) => m.label === label)) {
        continue;
      }

      meters.push({ label, usedPercent, resetsAt: parseReset(item.resets_at, now) });
    }
  }

  const extra = obj.extra_usage as {
    is_enabled?: boolean;
    monthly_limit?: number | null;
    used_credits?: number | null;
    utilization?: number | null;
  } | null;

  if (extra && extra.is_enabled !== false && typeof extra.monthly_limit === "number" && extra.monthly_limit > 0) {
    // Amounts are in cents.
    const used  = (extra.used_credits ?? 0) / 100;
    const limit = extra.monthly_limit / 100;

    meters.push({
      label:       "Extra usage",
      usedPercent: extra.utilization ?? (limit ? (used / limit) * 100 : undefined),
      detail:      `${usd(used)} / ${usd(limit)}`,
    });
  } else if (extra && extra.is_enabled === false) {
    facts.push(["Extra usage", "off"]);
  }

  return { meters, facts };
}

/** ClaudeAuth's detail for a pasted token, a saved key or an env token; anything else is the Claude Code login. */
const fromClaudeCode = (detail: string) => !/^(long-lived token|API key|token \()/.test(detail);

export async function probeClaude(def: ProviderDef, o: ProbeOptions): Promise<ProbeResult> {
  const facts: Array<[string, string]> = [];
  const models = def.models ?? [];
  const apiKey = expandSecret(def.apiKey) || o.env.ANTHROPIC_API_KEY;
  const creds = readClaudeCredentials(o.env, o.home);
  const plan = planName(creds);

  if (apiKey) {
    facts.push(["Auth", o.env.ANTHROPIC_API_KEY ? "API key (ANTHROPIC_API_KEY)" : "API key"]);
    facts.push(["Credit balance", "n/a — see console.anthropic.com"]);

    return { state: "ok", headline: "API key", plan: "API", facts, models };
  }

  // A token or API key saved with /login (or CLAUDE_CODE_OAUTH_TOKEN) wins over the Claude Code login.
  const signIn = o.signIn?.status;

  if (signIn && signIn.state !== "out" && !fromClaudeCode(signIn.detail)) {
    const key = /API key/.test(signIn.detail);

    facts.push(["Auth", signIn.detail]);

    return {
      state:    "ok",
      headline: key ? "API key" : "token",
      plan:     key ? "API" : undefined,
      facts,
      models,
      meters:
        o.live && !key
          ? [{ label: "Live quota", note: "needs the Claude Code browser login (claude auth login)" }]
          : undefined,
    };
  }

  if (!creds?.accessToken) {
    facts.push(["Auth", "not logged in"]);
    facts.push(["Fix", "press c to sign in, or set ANTHROPIC_API_KEY"]);

    return { state: "warn", headline: "not logged in", facts, models };
  }

  facts.push(["Auth", `Claude Code login${creds.subscriptionType ? ` · ${creds.subscriptionType}` : ""}`]);

  if (!o.live) {
    return { state: "ok", headline: plan ?? "subscription", plan, facts, models };
  }

  if (creds.expiresAt && creds.expiresAt < o.now) {
    return {
      state:    "warn",
      headline: plan ?? "subscription",
      plan,
      facts,
      models,
      meters: [{ label: "Live quota", note: "login token expired — run /login claude to refresh it" }],
    };
  }

  try {
    const json = await getJson(o.fetch, "https://api.anthropic.com/api/oauth/usage", {
      Authorization:    `Bearer ${creds.accessToken}`,
      "anthropic-beta": "oauth-2025-04-20",
    });

    const usage = parseClaudeUsage(json, o.now);
    const worst = Math.max(0, ...usage.meters.map((m) => m.usedPercent ?? 0));

    return {
      state:    worst >= 90 ? "warn" : "ok",
      headline: plan ?? "subscription",
      plan,
      facts: [...facts, ...usage.facts],
      models,
      meters: usage.meters.length ? usage.meters : [{ label: "Live quota", note: "no usage windows reported" }],
    };
  } catch (err) {
    return {
      state:    "warn",
      headline: plan ?? "subscription",
      plan,
      facts,
      models,
      error: `Live quota: ${describeError(err)}`,
    };
  }
}
