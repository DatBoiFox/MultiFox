import type { Meter } from "./types";
import { parseReset } from "./resets";

const KEEP = /ratelimit|retry-after/i;

/** Keep only rate-limit headers from a response (lower-cased names). */
export function pickRateLimitHeaders(headers: Headers | Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};

  const add = (k: string, v: string) => {
    if (KEEP.test(k)) {
      out[k.toLowerCase()] = v;
    }
  };

  if (typeof (headers as Headers).get === "function") {
    (headers as Headers).forEach((v, k) => add(k, v));
  } else {
    for (const [k, v] of Object.entries(headers)) {
      add(k, v);
    }
  }

  return out;
}

/** Families of per-window limits: header prefix + bucket names. */
const FAMILIES: Array<{
  limit: (b: string) => string;
  remaining: (b: string) => string;
  reset: (b: string) => string;
  buckets: string[];
}> = [
  {
    // OpenAI and most OpenAI-compatible gateways
    limit:     (b) => `x-ratelimit-limit-${b}`,
    remaining: (b) => `x-ratelimit-remaining-${b}`,
    reset:     (b) => `x-ratelimit-reset-${b}`,
    buckets:   ["requests", "tokens"],
  },
  {
    // Anthropic API
    limit:     (b) => `anthropic-ratelimit-${b}-limit`,
    remaining: (b) => `anthropic-ratelimit-${b}-remaining`,
    reset:     (b) => `anthropic-ratelimit-${b}-reset`,
    buckets:   ["requests", "tokens", "input-tokens", "output-tokens"],
  },
];

const label = (bucket: string) => {
  const s = bucket.replace(/-/g, " ");

  return `Rate · ${s}`;
};

/** Meters for the per-minute limits reported on the last response. */
export function metersFromHeaders(h: Record<string, string> | undefined, now = Date.now()): Meter[] {
  if (!h) {
    return [];
  }

  const meters: Meter[] = [];

  for (const f of FAMILIES) {
    for (const b of f.buckets) {
      const limit     = Number(h[f.limit(b)]);
      const remaining = Number(h[f.remaining(b)]);

      if (!Number.isFinite(limit) || !Number.isFinite(remaining) || limit <= 0) {
        continue;
      }

      meters.push({
        label:       label(b),
        usedPercent: Math.max(0, Math.min(100, ((limit - remaining) / limit) * 100)),
        detail:      `${remaining.toLocaleString("en-US")} / ${limit.toLocaleString("en-US")} left`,
        resetsAt:    parseReset(h[f.reset(b)], now),
      });
    }
  }

  if (h["retry-after"]) {
    meters.push({
      label:    "Throttled",
      note:     `retry after ${h["retry-after"]}s`,
      resetsAt: parseReset(h["retry-after"], now),
    });
  }

  return meters;
}
