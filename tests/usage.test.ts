import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempEnv } from "./helpers";
import { loadConfig } from "../src/config/loader";
import { parseReset, parseDuration, formatReset } from "../src/usage/resets";
import { metersFromHeaders, pickRateLimitHeaders } from "../src/usage/headers";
import { parseClaudeUsage, planName, probeClaude } from "../src/usage/probes/claude";
import { parseCopilotUser, probeCopilot } from "../src/usage/probes/copilot";
import { parseOpenRouterKey, probeOpenAICompat, compatKind } from "../src/usage/probes/openai-compat";
import { UsageService } from "../src/usage/service";
import type { ProbeOptions } from "../src/usage/types";

const NOW = Date.UTC(2026, 9, 28, 12, 0, 0);
let env: ReturnType<typeof tempEnv> | undefined;

afterEach(() => {
  env?.cleanup();
  env = undefined;
  vi.restoreAllMocks();
});

/** A fetch stub answering by URL substring. */
function fakeFetch(routes: Record<string, unknown | ((init?: RequestInit) => unknown)>) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];

  const fn = vi.fn(async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init });

    const key = Object.keys(routes).find((k) => String(url).includes(k));

    if (!key) {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    }

    const body = typeof routes[key] === "function" ? (routes[key] as (i?: RequestInit) => unknown)(init) : routes[key];

    if (body instanceof Response) {
      return body;
    }

    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });

  return { fetch: fn as unknown as typeof fetch, calls };
}

const opts = (o: Partial<ProbeOptions>): ProbeOptions => ({
  live:  false,
  fetch: fakeFetch({}).fetch,
  env:   {},
  home:  "/nowhere",
  now:   NOW,
  ...o,
});

describe("resets", () => {
  it("normalizes every reset format to epoch ms", () => {
    expect(parseReset("2026-10-28T14:00:00Z", NOW)).toBe(Date.UTC(2026, 9, 28, 14));
    expect(parseReset(1761660000, NOW)).toBe(1761660000 * 1000);
    expect(parseReset(1761660000000, NOW)).toBe(1761660000000);
    expect(parseReset(90, NOW)).toBe(NOW + 90_000);
    expect(parseReset("6m0s", NOW)).toBe(NOW + 360_000);
    expect(parseReset("20ms", NOW)).toBe(NOW + 20);
    expect(parseReset("1h2m3.5s", NOW)).toBe(NOW + 3_723_500);
    expect(parseReset("", NOW)).toBeUndefined();
    expect(parseReset("soon", NOW)).toBeUndefined();
    expect(parseDuration("1s")).toBe(1000);
  });

  it("formats resets for people", () => {
    expect(formatReset(NOW + 45_000, NOW)).toBe("resets in 45s");
    expect(formatReset(NOW + 14 * 60_000, NOW)).toBe("resets in 14m");
    expect(formatReset(NOW + (2 * 60 + 14) * 60_000, NOW)).toBe("resets in 2h 14m");
    expect(formatReset(NOW + 3 * 86_400_000, NOW)).toMatch(/^resets (Sun|Mon|Tue|Wed|Thu|Fri|Sat) \d\d:\d\d$/);
    expect(formatReset(NOW - 1, NOW)).toBe("resets now");
    expect(formatReset(NOW + 60_000, NOW, "unloads")).toBe("unloads in 1m");
  });
});

describe("rate-limit headers", () => {
  it("keeps only rate-limit headers and turns OpenAI and Anthropic ones into meters", () => {
    const h = pickRateLimitHeaders(
      new Headers({
        "x-ratelimit-limit-requests":           "500",
        "x-ratelimit-remaining-requests":       "125",
        "x-ratelimit-reset-requests":           "6m0s",
        "anthropic-ratelimit-tokens-limit":     "1000",
        "anthropic-ratelimit-tokens-remaining": "900",
        "anthropic-ratelimit-tokens-reset":     "2026-10-28T12:01:00Z",
        "content-type":                         "text/event-stream",
      }),
    );

    expect(h["content-type"]).toBeUndefined();

    const meters = metersFromHeaders(h, NOW);

    expect(meters).toEqual([
      { label: "Rate · requests", usedPercent: 75, detail: "125 / 500 left", resetsAt: NOW + 360_000 },
      { label: "Rate · tokens", usedPercent: 10, detail: "900 / 1,000 left", resetsAt: Date.UTC(2026, 9, 28, 12, 1) },
    ]);
  });
});

describe("Claude probe", () => {
  const credsDir = () => {
    env = tempEnv();

    const dir = join(env.home, "claude");

    mkdirSync(dir, { recursive: true });

    writeFileSync(
      join(dir, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken:      "tok",
          expiresAt:        NOW + 3_600_000,
          subscriptionType: "max",
          rateLimitTier:    "default_claude_max_20x",
        },
      }),
    );

    return dir;
  };

  it("parses the keyed usage shape", () => {
    const { meters, facts } = parseClaudeUsage(
      {
        five_hour:      { utilization: 64, resets_at: "2026-10-28T13:52:00Z" },
        seven_day:      { utilization: 23, resets_at: "2026-11-02T09:00:00Z" },
        seven_day_opus: null,
        extra_usage:    { is_enabled: true, monthly_limit: 5000, used_credits: 410, utilization: 8.2 },
      },
      NOW,
    );

    expect(meters.map((m) => [m.label, m.usedPercent])).toEqual([
      ["Session (5h)", 64],
      ["Weekly", 23],
      ["Extra usage", 8.2],
    ]);

    expect(meters[0]!.resetsAt).toBe(Date.UTC(2026, 9, 28, 13, 52));
    expect(meters[2]!.detail).toBe("$4.10 / $50.00");
    expect(facts).toEqual([]);
  });

  it("parses the newer list shape", () => {
    const { meters } = parseClaudeUsage(
      {
        five_hour: null,
        seven_day: null,
        limits: [
          { kind: "session", percent: 12, resets_at: 1761660000 },
          { kind: "weekly_all", percent: 40, resets_at: 1762000000 },
          { kind: "weekly_scoped", model: "Opus", percent: 5, resets_at: 1762000000 },
        ],
      },
      NOW,
    );

    expect(meters.map((m) => [m.label, m.usedPercent, m.resetsAt])).toEqual([
      ["Session (5h)", 12, 1761660000000],
      ["Weekly", 40, 1762000000000],
      ["Weekly · Opus", 5, 1762000000000],
    ]);
  });

  it("names the plan", () => {
    expect(planName({ subscriptionType: "max", rateLimitTier: "default_claude_max_20x" })).toBe("Max 20x");
    expect(planName({ subscriptionType: "pro" })).toBe("Pro");
    expect(planName(undefined)).toBeUndefined();
  });

  it("only calls the usage endpoint when live quota is on, and never writes the login", async () => {
    const dir    = credsDir();
    const file   = join(dir, ".credentials.json");
    const before = { text: readFileSync(file, "utf8"), mtime: statSync(file).mtimeMs };
    const f      = fakeFetch({ "/api/oauth/usage": { five_hour: { utilization: 91, resets_at: "2026-10-28T13:00:00Z" } } });
    const off    = await probeClaude({ type: "claude" }, opts({ fetch: f.fetch, env: { CLAUDE_CONFIG_DIR: dir } }));

    expect(f.calls).toHaveLength(0);
    expect(off).toMatchObject({ state: "ok", plan: "Max 20x" });

    const on = await probeClaude(
      { type: "claude" },
      opts({ live: true, fetch: f.fetch, env: { CLAUDE_CONFIG_DIR: dir } }),
    );

    expect(f.calls).toHaveLength(1);
    expect((f.calls[0]!.init!.headers as Record<string, string>).Authorization).toBe("Bearer tok");
    expect(on.state).toBe("warn"); // 91 % used
    expect(on.meters![0]).toMatchObject({ label: "Session (5h)", usedPercent: 91 });
    expect({ text: readFileSync(file, "utf8"), mtime: statSync(file).mtimeMs }).toEqual(before);
  });

  it("reports failures without throwing", async () => {
    const dir = credsDir();
    const f   = fakeFetch({ "/api/oauth/usage": new Response("{}", { status: 401 }) });

    const res = await probeClaude(
      { type: "claude" },
      opts({ live: true, fetch: f.fetch, env: { CLAUDE_CONFIG_DIR: dir } }),
    );

    expect(res.state).toBe("warn");
    expect(res.error).toMatch(/unauthorized/);
  });

  it("prefers an API key and warns when not logged in", async () => {
    expect(
      await probeClaude({ type: "claude" }, opts({ env: { ANTHROPIC_API_KEY: "sk", CLAUDE_CONFIG_DIR: "/none" } })),
    ).toMatchObject({ state: "ok", headline: "API key" });

    expect(await probeClaude({ type: "claude" }, opts({ env: { CLAUDE_CONFIG_DIR: "/none" } }))).toMatchObject({
      state:    "warn",
      headline: "not logged in",
    });
  });
});

describe("Copilot probe", () => {
  it("parses premium request quota", () => {
    const res = parseCopilotUser(
      {
        copilot_plan:     "individual_pro",
        quota_reset_date: "2026-11-01",
        quota_snapshots: {
          chat:        { unlimited: true },
          completions: { unlimited: true },
          premium_interactions: {
            entitlement:       300,
            remaining:         120,
            percent_remaining: 40,
            unlimited:         false,
            overage_count:     0,
          },
        },
      },
      NOW,
    );

    expect(res.meters).toEqual([
      { label: "Premium requests", usedPercent: 60, detail: "120 / 300 left", resetsAt: Date.UTC(2026, 10, 1) },
    ]);
  });

  it("handles a response without snapshots", async () => {
    const f   = fakeFetch({ copilot_internal: { copilot_plan: "free" } });
    const res = await probeCopilot({ type: "copilot", apiKey: "gh-token" }, opts({ live: true, fetch: f.fetch }));

    expect(res.state).toBe("warn");
    expect(res.meters![0]!.note).toMatch(/no quota reported/);
    expect((f.calls[0]!.init!.headers as Record<string, string>).Authorization).toBe("token gh-token");
  });

  it("does not call GitHub unless live quota is on", async () => {
    const f   = fakeFetch({ copilot_internal: {} });
    const res = await probeCopilot({ type: "copilot" }, opts({ fetch: f.fetch, env: { GH_TOKEN: "x" } }));

    expect(f.calls).toHaveLength(0);
    expect(res.facts).toEqual([["Auth", "GH_TOKEN"]]);
  });
});

describe("Sign-in in the Den probes", () => {
  const signedIn = (detail: string, token?: string) => ({ status: { state: "ok" as const, detail }, token });
  const out      = { status: { state: "out" as const, detail: "not signed in" } };

  it("shows Copilot as signed in without live quota, and as not signed in when it is not", async () => {
    const f = fakeFetch({});

    const ok = await probeCopilot(
      { type: "copilot" },
      opts({ fetch: f.fetch, signIn: signedIn("GitHub CLI login (gh)") }),
    );

    expect(ok).toMatchObject({ state: "ok", headline: "signed in", facts: [["Auth", "GitHub CLI login (gh)"]] });

    const no = await probeCopilot({ type: "copilot" }, opts({ fetch: f.fetch, signIn: out }));

    expect(no).toMatchObject({ state: "warn", headline: "not signed in" });
    expect(f.calls).toHaveLength(0);
  });

  it("asks for live quota with the token the agents use (a token saved with /login)", async () => {
    const f = fakeFetch({ copilot_internal: { copilot_plan: "business", quota_snapshots: {} } });

    const res = await probeCopilot(
      { type: "copilot" },
      opts({ live: true, fetch: f.fetch, signIn: signedIn("token saved in MultiFox (keychain)", "github_pat_saved") }),
    );

    expect((f.calls[0]!.init!.headers as Record<string, string>).Authorization).toBe("token github_pat_saved");
    expect(res.headline).toBe("Business");
  });

  it("stays signed in when GitHub keeps the quota from a fine-grained token", async () => {
    const f = fakeFetch({ copilot_internal: () => new Response("{}", { status: 403 }) });

    const res = await probeCopilot(
      { type: "copilot" },
      opts({ live: true, fetch: f.fetch, signIn: signedIn("token saved in MultiFox (keychain)", "github_pat_saved") }),
    );

    expect(res.state).toBe("ok");
    expect(res.error).toBeUndefined();
    expect(res.meters![0]!.note).toMatch(/fine-grained tokens/);
  });

  it("explains that a Copilot CLI login keeps its token to itself", async () => {
    const res = await probeCopilot(
      { type: "copilot" },
      opts({ live: true, signIn: signedIn("Copilot CLI login (octocat)") }),
    );

    expect(res.state).toBe("ok");
    expect(res.meters![0]!.note).toMatch(/keychain/);
  });

  it("shows Claude signed in with a saved token even without a Claude Code login", async () => {
    const res = await probeClaude(
      { type: "claude" },
      opts({ env: { CLAUDE_CONFIG_DIR: "/nowhere" }, signIn: signedIn("long-lived token (claude setup-token)") }),
    );

    expect(res).toMatchObject({
      state:    "ok",
      headline: "token",
      facts:    [["Auth", "long-lived token (claude setup-token)"]],
    });
  });

  it("does not flag a built-in provider you never signed in to", async () => {
    env = tempEnv();
    mkdirSync(join(env.project, ".multifox"), { recursive: true });

    const { config, paths } = loadConfig(env.project, {});

    const usage = new UsageService({
      paths:  () => paths,
      config: () => config,
      fetch:  fakeFetch({}).fetch,
      env:    {},
      signIn: async (type) => (type === "copilot" ? out : undefined),
    });

    await usage.refresh("copilot", true);

    const s = usage.list().find((x) => x.name === "copilot")!;

    expect(s).toMatchObject({ state: "unknown", headline: "not signed in", signIn: { state: "out" } });
  });
});

describe("OpenAI-compatible probes", () => {
  it("detects the endpoint kind", () => {
    expect(compatKind({ type: "openai-compat", baseURL: "https://api.openai.com/v1" })).toBe("openai");
    expect(compatKind({ type: "openai-compat", baseURL: "https://openrouter.ai/api/v1" })).toBe("openrouter");
    expect(compatKind({ type: "openai-compat", baseURL: "http://localhost:11434/v1" })).toBe("ollama");
    expect(compatKind({ type: "openai-compat", baseURL: "http://localhost:1234/v1" })).toBe("generic");
  });

  it("flags a missing key without calling the network", async () => {
    const f = fakeFetch({});

    const res = await probeOpenAICompat(
      { type: "openai-compat", baseURL: "https://api.openai.com/v1", apiKey: "${env:OPENAI_API_KEY}" },
      opts({ fetch: f.fetch }),
    );

    expect(res).toMatchObject({ state: "warn", headline: "no key" });
    expect(f.calls).toHaveLength(0);
  });

  it("reads OpenRouter credits", async () => {
    expect(
      parseOpenRouterKey(
        { data: { limit: 20, limit_remaining: 12.4, usage: 7.6, usage_daily: 1.2, is_free_tier: false } },
        NOW,
      ),
    ).toMatchObject({
      state:    "ok",
      headline: "$12.40 left",
      plan:     "Paid",
      meters:   [{ label: "Credit limit", usedPercent: expect.closeTo(38, 5), detail: "$12.40 / $20.00 left" }],
    });

    const f = fakeFetch({ "/api/v1/key": { data: { limit: null, usage: 3 } } });

    const res = await probeOpenAICompat(
      { type: "openai-compat", baseURL: "https://openrouter.ai/api/v1", apiKey: "k" },
      opts({ fetch: f.fetch }),
    );

    expect(f.calls[0]!.url).toBe("https://openrouter.ai/api/v1/key");
    expect(res.headline).toBe("$3.00 used");
  });

  it("shows Ollama's installed and loaded models", async () => {
    const f = fakeFetch({
      "/api/version": { version: "0.12.0" },
      "/api/tags":    { models: [{ name: "qwen3-coder:latest" }, { name: "llama3.3:70b" }] },
      "/api/ps": {
        models: [{ name: "qwen3-coder:latest", size: 8e9, size_vram: 8e9, expires_at: "2026-10-28T12:05:00Z" }],
      },
    });

    const res = await probeOpenAICompat(
      { type: "openai-compat", baseURL: "http://localhost:11434/v1", defaultModel: "qwen3-coder" },
      opts({ fetch: f.fetch }),
    );

    expect(res).toMatchObject({ state: "ok", headline: "local", models: ["llama3.3:70b", "qwen3-coder:latest"] });

    expect(res.meters![0]).toMatchObject({
      label:     "Loaded · qwen3-coder:latest",
      resetsAt:  Date.UTC(2026, 9, 28, 12, 5),
      resetVerb: "unloads",
    });
  });

  it("reports an unreachable server", async () => {
    const res = await probeOpenAICompat(
      { type: "openai-compat", baseURL: "http://localhost:1/v1", apiKey: "k" },
      opts({}),
    );

    expect(res).toMatchObject({ state: "error", headline: "unreachable", error: "not running (connection refused)" });
  });
});

describe("UsageService", () => {
  const service = (fetchFn: typeof fetch, liveQuota: string[] = []) => {
    env = tempEnv();
    mkdirSync(join(env.project, ".multifox"), { recursive: true });

    const { config, paths } = loadConfig(env.project);

    config.den.liveQuota = liveQuota;

    return new UsageService({
      paths:  () => paths,
      config: () => config,
      fetch:  fetchFn,
      env:    { CLAUDE_CONFIG_DIR: "/none" },
      home:   env.home,
    });
  };

  it("lists providers without the built-in mock and caches probes", async () => {
    const f     = fakeFetch({});
    const usage = service(f.fetch);

    expect(usage.list().map((s) => s.name)).toEqual(["claude", "copilot", "openai", "ollama"]);
    expect(usage.list().every((s) => s.state === "checking")).toBe(true);
    await usage.refresh();

    const byName = Object.fromEntries(usage.list().map((s) => [s.name, s]));

    expect(byName.claude).toMatchObject({ state: "warn", live: "off" });

    // Built-in endpoints nobody set up are "not set up", not failures.
    expect(byName.openai).toMatchObject({ state: "unknown", headline: "not set up", live: "unsupported" });
    expect(byName.ollama).toMatchObject({ state: "unknown", headline: "offline" });

    const calls = f.calls.length;

    await usage.refresh();
    expect(f.calls.length).toBe(calls); // still fresh
    await usage.refresh("ollama", true);
    expect(f.calls.length).toBeGreaterThan(calls);
  });

  it("folds rate-limit headers from real traffic into the meters", async () => {
    const usage = service(fakeFetch({}).fetch);

    await usage.refresh("claude");

    const changes = vi.fn();

    usage.on("change", changes);

    usage.recordHeaders("claude", {
      "anthropic-ratelimit-requests-limit": "50",
      "anthropic-ratelimit-requests-remaining": "25",
      other: "x",
    });

    expect(changes).toHaveBeenCalled();

    expect(usage.list().find((s) => s.name === "claude")!.meters).toContainEqual(
      expect.objectContaining({ label: "Rate · requests", usedPercent: 50 }),
    );
  });

  it("marks live quota on only for opted-in providers", () => {
    const usage  = service(fakeFetch({}).fetch, ["copilot"]);
    const byName = Object.fromEntries(usage.list().map((s) => [s.name, s.live]));

    expect(byName).toMatchObject({ claude: "off", copilot: "on", openai: "unsupported" });
  });
});
