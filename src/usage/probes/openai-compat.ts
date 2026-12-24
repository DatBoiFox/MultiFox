import type { ProviderDef } from "../../config/schema";
import { expandRecord, expandSecret } from "../../config/secrets";
import type { Meter, ProbeOptions, ProbeResult } from "../types";
import { metersFromHeaders } from "../headers";
import { parseReset } from "../resets";
import { describeError, getJson, usd } from "./http";
import { insecureBaseURL } from "../../registry/providers";

export type CompatKind = "openai" | "openrouter" | "ollama" | "generic";

export function compatKind(def: ProviderDef): CompatKind {
  let url: URL;

  try {
    url = new URL(def.baseURL ?? "");
  } catch {
    return "generic";
  }

  if (url.hostname === "api.openai.com") {
    return "openai";
  }

  if (url.hostname.endsWith("openrouter.ai")) {
    return "openrouter";
  }

  if (url.port === "11434" || url.hostname.includes("ollama")) {
    return "ollama";
  }

  return "generic";
}

/** The ${env:NAME} a key refers to when that variable is unset. */
function missingEnv(apiKey: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  const names = [...(apiKey ?? "").matchAll(/\$\{env:([A-Za-z0-9_]+)\}/g)].map((m) => m[1]!);

  return names.find((n) => !env[n]);
}

export async function probeOpenAICompat(def: ProviderDef, o: ProbeOptions): Promise<ProbeResult> {
  const kind = compatKind(def);
  const facts: Array<[string, string]> = [["Endpoint", def.baseURL ?? "(none)"]];

  if (!def.baseURL) {
    return { state: "error", headline: "no base URL", facts, error: "Set baseURL for this provider" };
  }

  // The probe sends the key too: never over plain http unless the user accepted it for this provider.
  if (insecureBaseURL(def.baseURL) && !def.allowHttp) {
    return {
      state:    "error",
      headline: "plain http",
      facts,
      error: "Not checked: the key would travel unencrypted. Use https, or re-add the provider with --allow-http.",
    };
  }

  const missing = missingEnv(def.apiKey, o.env);

  if (missing && kind !== "ollama") {
    return {
      state:    "warn",
      headline: "no key",
      facts:    [...facts, ["Fix", `set ${missing}, or reconnect with a key`]],
      meters:   metersFromHeaders(o.headers, o.now),
    };
  }

  if (kind === "ollama") {
    return probeOllama(def, o, facts);
  }

  if (kind === "openrouter") {
    return probeOpenRouter(def, o, facts);
  }

  const key     = expandSecret(def.apiKey);
  const headers = { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...expandRecord(def.headers) };
  const meters  = metersFromHeaders(o.headers, o.now);

  if (kind === "openai") {
    facts.push(["Credit balance", "n/a — see platform.openai.com"]);
  }

  const started = Date.now();

  try {
    const query = def.options?.apiVersion ? `?api-version=${encodeURIComponent(String(def.options.apiVersion))}` : "";

    const res = await getJson<{ data?: Array<{ id: string }> }>(
      o.fetch,
      `${def.baseURL.replace(/\/$/, "")}/models${query}`,
      headers,
    );

    const models = (res.data ?? []).map((m) => m.id).sort();

    facts.push(["Latency", `${Date.now() - started} ms`]);

    if (!meters.length) {
      meters.push({ label: "Rate limits", note: "shown after the first request in this session" });
    }

    return { state: "ok", headline: kind === "openai" ? "API key" : `${models.length} models`, facts, models, meters };
  } catch (err) {
    return { state: "error", headline: "unreachable", facts, meters, error: describeError(err) };
  }
}

type OpenRouterKey = {
  data?: {
    label?: string;
    limit?: number | null;
    limit_remaining?: number | null;
    limit_reset?: string | null;
    usage?: number;
    usage_daily?: number;
    usage_weekly?: number;
    usage_monthly?: number;
    is_free_tier?: boolean;
  };
};

/** OpenRouter's documented GET /api/v1/key. */
export function parseOpenRouterKey(json: OpenRouterKey, now = Date.now()): ProbeResult {
  const d = json.data ?? {};
  const meters: Meter[] = [];
  const facts: Array<[string, string]> = [];

  if (typeof d.limit === "number" && d.limit > 0) {
    const remaining = d.limit_remaining ?? d.limit - (d.usage ?? 0);

    meters.push({
      label:       "Credit limit",
      usedPercent: Math.max(0, Math.min(100, ((d.limit - remaining) / d.limit) * 100)),
      detail:      `${usd(remaining)} / ${usd(d.limit)} left`,
      resetsAt:    d.limit_reset && d.limit_reset !== "never" ? parseReset(d.limit_reset, now) : undefined,
      note:        d.limit_reset ? `${d.limit_reset} limit` : undefined,
    });
  } else {
    meters.push({ label: "Credit limit", note: "no limit on this key" });
  }

  if (d.usage_daily !== undefined) {
    facts.push(["Spend today", usd(d.usage_daily)]);
  }

  if (d.usage_weekly !== undefined) {
    facts.push(["Spend this week", usd(d.usage_weekly)]);
  }

  if (d.usage_monthly !== undefined) {
    facts.push(["Spend this month", usd(d.usage_monthly)]);
  }

  if (d.usage !== undefined) {
    facts.push(["Spend total", usd(d.usage)]);
  }

  if (d.label) {
    facts.push(["Key", d.label]);
  }

  const plan     = d.is_free_tier ? "Free tier" : "Paid";
  const headline = typeof d.limit_remaining === "number" ? `${usd(d.limit_remaining)} left` : `${usd(d.usage)} used`;

  return { state: "ok", plan, headline, meters, facts };
}

async function probeOpenRouter(
  def: ProviderDef,
  o: ProbeOptions,
  facts: Array<[string, string]>,
): Promise<ProbeResult> {
  const key = expandSecret(def.apiKey);

  try {
    const origin = new URL(def.baseURL!).origin;

    const res = parseOpenRouterKey(
      await getJson<OpenRouterKey>(o.fetch, `${origin}/api/v1/key`, key ? { Authorization: `Bearer ${key}` } : {}),
      o.now,
    );

    return {
      ...res,
      facts:  [...facts, ...(res.facts ?? [])],
      meters: [...(res.meters ?? []), ...metersFromHeaders(o.headers, o.now)],
    };
  } catch (err) {
    return { state: "error", headline: "unreachable", facts, error: describeError(err) };
  }
}

type OllamaModel = { name: string; size?: number; size_vram?: number; expires_at?: string };

const gb = (bytes: number | undefined) => (bytes ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : "");

async function probeOllama(def: ProviderDef, o: ProbeOptions, facts: Array<[string, string]>): Promise<ProbeResult> {
  const origin = def.baseURL!.replace(/\/v1\/?$/, "").replace(/\/$/, "");

  try {
    const [version, tags, ps] = await Promise.all([
      getJson<{ version?: string }>(o.fetch, `${origin}/api/version`, {}, 3000),
      getJson<{ models?: OllamaModel[] }>(o.fetch, `${origin}/api/tags`, {}, 3000),
      getJson<{ models?: OllamaModel[] }>(o.fetch, `${origin}/api/ps`, {}, 3000).catch(() => ({
        models: [] as OllamaModel[],
      })),
    ]);

    const installed = (tags.models ?? []).map((m) => m.name).sort();
    const loaded    = ps.models ?? [];

    facts.push(["Server", `Ollama ${version.version ?? ""}`.trim()]);
    facts.push(["Installed", `${installed.length} models`]);

    const meters: Meter[] = loaded.map((m) => ({
      label:     `Loaded · ${m.name}`,
      detail:    m.size_vram !== undefined ? `${gb(m.size_vram)} in VRAM` : gb(m.size),
      resetsAt:  parseReset(m.expires_at, o.now),
      resetVerb: "unloads",
    }));

    if (!meters.length) {
      meters.push({ label: "Loaded", note: "no model in memory — the first request loads one" });
    }

    if (
      def.defaultModel &&
      installed.length &&
      !installed.some((n) => n === def.defaultModel || n.startsWith(`${def.defaultModel}:`))
    ) {
      facts.push(["Warning", `default model ${def.defaultModel} is not installed (ollama pull ${def.defaultModel})`]);
    }

    return { state: "ok", plan: "Local", headline: "local", facts, models: installed, meters };
  } catch (err) {
    return {
      state:    "error",
      plan:     "Local",
      headline: "offline",
      facts:    [...facts, ["Fix", "start it with `ollama serve`"]],
      error:    describeError(err),
    };
  }
}
