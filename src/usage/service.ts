import { EventEmitter } from "node:events";
import { homedir } from "node:os";
import type { Config, ProviderDef } from "../config/schema";
import type { MultiFoxPaths } from "../config/paths";
import { listProviders, type ScopedProvider } from "../registry/providers";
import type { ProbeOptions, ProbeResult, ProviderStatus, SignIn } from "./types";
import { cleanLabel } from "../core/sanitize";
import { metersFromHeaders, pickRateLimitHeaders } from "./headers";
import { probeClaude } from "./probes/claude";
import { probeCopilot } from "./probes/copilot";
import { probeOpenAICompat } from "./probes/openai-compat";

/** Probe results are reused for this long unless the user refreshes. */
export const USAGE_TTL_MS = 60_000;

/** What the opt-in live quota probe reads, per adapter type. */
const LIVE_SOURCES: Partial<Record<ProviderDef["type"], string>> = {
  claude:  "reads your Claude Code login (read-only)",
  copilot: "reads your GitHub token (read-only)",
};

export interface UsageServiceOptions {
  paths: () => MultiFoxPaths;
  config: () => Config;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  home?: string;

  /** The sign-in for an adapter type you sign in to (claude, copilot); undefined for the rest. */
  signIn?: (type: ProviderDef["type"]) => Promise<SignIn | undefined>;
}

/**
 * A probe's text with terminal escapes removed: model names, errors and plan names come from
 * provider endpoints (or a local server) and end up on screen in Den and the model picker.
 */
function cleanResult(r: ProbeResult): ProbeResult {
  const c   = (s: string | undefined) => (s === undefined ? s : cleanLabel(String(s)));
  const out = { ...r };

  for (const k of ["headline", "plan", "error"] as const) {
    if (out[k] !== undefined) {
      out[k] = c(out[k]);
    }
  }

  if (r.models) {
    out.models = r.models.map((m) => cleanLabel(String(m)));
  }

  if (r.facts) {
    out.facts = r.facts.map(([k, v]) => [cleanLabel(String(k)), cleanLabel(String(v))] as [string, string]);
  }

  if (r.meters) {
    out.meters = r.meters.map((m) => {
      const meter = { ...m, label: cleanLabel(String(m.label)) };

      for (const k of ["detail", "note", "resetVerb"] as const) {
        if (meter[k] !== undefined) {
          meter[k] = c(meter[k]);
        }
      }

      return meter;
    });
  }

  return out;
}

async function probe(def: ProviderDef, o: ProbeOptions): Promise<ProbeResult> {
  return cleanResult(await probeRaw(def, o));
}

async function probeRaw(def: ProviderDef, o: ProbeOptions): Promise<ProbeResult> {
  switch (def.type) {
    case "claude":
      return probeClaude(def, o);
    case "copilot":
      return probeCopilot(def, o);
    case "openai-compat":
      return probeOpenAICompat(def, o);
    case "mock":
      return {
        state:    "ok",
        headline: "offline",
        facts:    [["Purpose", "offline test provider, no network"]],
        models:   def.models ?? [def.defaultModel ?? "mock"],
      };
  }
}

/**
 * Provider health and usage limits for the Den. Probes are cached, run in parallel and never
 * throw; rate-limit headers from real agent traffic are folded in as they arrive. Emits "change".
 */
export class UsageService extends EventEmitter {
  private cache = new Map<string, ProviderStatus>();
  private inflight = new Map<string, Promise<void>>();
  private headers = new Map<string, Record<string, string>>();

  constructor(private opts: UsageServiceOptions) {
    super();
  }

  /** Providers shown in the Den (the built-in mock only when it is the default). */
  providers(): ScopedProvider[] {
    const def = this.opts.config().defaultProvider;

    return listProviders(this.opts.paths()).filter(
      (p) => !(p.scope === "builtin" && p.name === "mock" && def !== "mock"),
    );
  }

  liveEnabled(name: string): boolean {
    return this.opts.config().den.liveQuota.includes(name);
  }

  status(p: ScopedProvider): ProviderStatus {
    const live   = LIVE_SOURCES[p.def.type] ? (this.liveEnabled(p.name) ? "on" : "off") : "unsupported";
    const cached = this.cache.get(p.name);

    const base: ProviderStatus = cached ?? {
      name:   p.name,
      type:   p.def.type,
      scope:  p.scope,
      state:  "checking",
      meters: [],
      facts:  [],
      live,
    };

    return { ...base, name: p.name, type: p.def.type, scope: p.scope, live, liveSource: LIVE_SOURCES[p.def.type] };
  }

  list(): ProviderStatus[] {
    return this.providers().map((p) => this.status(p));
  }

  /** Refresh one provider or all of them; without `force` only stale entries are probed. */
  async refresh(name?: string, force = false): Promise<void> {
    const now = Date.now();

    const targets = this.providers().filter(
      (p) => (!name || p.name === name) && (force || now - (this.cache.get(p.name)?.fetchedAt ?? 0) > USAGE_TTL_MS),
    );

    await Promise.all(targets.map((p) => this.refreshOne(p)));
  }

  private refreshOne(p: ScopedProvider): Promise<void> {
    const running = this.inflight.get(p.name);

    if (running) {
      return running;
    }

    const prev = this.cache.get(p.name);

    this.cache.set(p.name, {
      ...(prev ?? { name: p.name, type: p.def.type, scope: p.scope, meters: [], facts: [], live: "unsupported" }),
      state: "checking",
    });

    this.emit("change");

    const task = (async () => {
      const now = Date.now();
      let res: ProbeResult;
      const signIn = await this.opts.signIn?.(p.def.type).catch(() => undefined);

      try {
        res = await probe(p.def, {
          signIn,
          live:    this.liveEnabled(p.name),
          fetch:   this.opts.fetch ?? fetch,
          env:     this.opts.env ?? process.env,
          home:    this.opts.home ?? homedir(),
          headers: this.headers.get(p.name),
          now,
        });
      } catch (err) {
        res = { state: "error", error: cleanLabel(String((err as Error).message)) };
      }

      // Built-in endpoints the user never set up (no OpenAI key, no Ollama running) aren't failures.
      if (p.scope === "builtin" && p.def.type === "openai-compat" && (res.state === "warn" || res.state === "error")) {
        res = { ...res, state: "unknown", headline: res.headline === "no key" ? "not set up" : res.headline };
      }

      // Nor is a built-in Claude or Copilot you never signed in to.
      if (p.scope === "builtin" && signIn?.status.state === "out" && res.state === "warn") {
        res = { ...res, state: "unknown" };
      }

      this.cache.set(p.name, {
        name:   p.name,
        type:   p.def.type,
        scope:  p.scope,
        live:   "unsupported",
        meters: [],
        facts:  [],
        ...res,
        signIn:    signIn?.status,
        state:     res.state ?? "ok",
        models:    res.models ?? p.def.models,
        fetchedAt: now,
      });
    })().finally(() => {
      this.inflight.delete(p.name);
      this.emit("change");
    });

    this.inflight.set(p.name, task);

    return task;
  }

  /** Remember rate-limit headers seen on a real response and update that provider's meters. */
  recordHeaders(name: string, headers: Headers | Record<string, string>): void {
    const picked = pickRateLimitHeaders(headers);

    if (!Object.keys(picked).length) {
      return;
    }

    this.headers.set(name, picked);

    const cached = this.cache.get(name);

    if (cached) {
      const fromHeaders = metersFromHeaders(picked);
      const labels      = new Set(fromHeaders.map((m) => m.label));

      const kept = cached.meters.filter(
        (m) => !labels.has(m.label) && m.label !== "Rate limits" && m.label !== "Throttled",
      );

      this.cache.set(name, { ...cached, meters: [...kept, ...fromHeaders] });
    }

    this.emit("change");
  }

  /** Forget a provider (after it was removed or its settings changed). */
  forget(name: string): void {
    this.cache.delete(name);
    this.headers.delete(name);
    this.emit("change");
  }
}
