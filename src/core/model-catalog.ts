import { cleanLabel } from "./sanitize";
import { join } from "node:path";
import type { Config } from "../config/schema";
import type { MultiFoxPaths } from "../config/paths";
import { listProviders } from "../registry/providers";
import { getAdapter } from "../providers/provider";
import { isSafeKey, readJson, writeJson } from "../registry/fs-utils";

/** A model a provider offers, with whatever is known about it. */
export interface ModelInfo {
  /** Canonical id: `provider/model`. */
  ref: string;
  provider: string;
  model: string;

  /** Context window in tokens. */
  context?: number;

  /** USD per million tokens. */
  priceIn?: number;
  priceOut?: number;
  tools?: boolean;
  reasoning?: boolean;
}

type Meta = Pick<ModelInfo, "context" | "priceIn" | "priceOut" | "tools" | "reasoning">;

interface UserState {
  favorites: string[];
  recents: string[];
}

const MAX_RECENTS = 10;
const MODELS_DEV  = "https://models.dev/api.json";

/** Where the model came from the user's point of view: "claude/opus" → provider "claude", model "opus". */
export interface ModelRef {
  provider: string;
  model: string;
}

/** What the catalog needs from its owner; the manager's config and paths get replaced on reload. */
export interface CatalogHost {
  config: Config;
  paths: MultiFoxPaths;
}

const norm = (id: string) => id.toLowerCase().replace(/\./g, "-");

/**
 * Split `provider/model` or `provider:model` when the first part names a provider.
 * Model ids may contain slashes themselves (`openrouter/openai/gpt-5`).
 */
export function splitRef(input: string, providers: string[]): ModelRef | undefined {
  for (const sep of ["/", ":"]) {
    const i = input.indexOf(sep);

    if (i <= 0 || i === input.length - 1) {
      continue;
    }

    const provider = input.slice(0, i);

    if (providers.includes(provider)) {
      return { provider, model: input.slice(i + 1) };
    }
  }

  return undefined;
}

/** `200k`, `1M`, or undefined. */
export function formatContext(tokens?: number): string | undefined {
  if (!tokens) {
    return undefined;
  }

  return tokens >= 1_000_000 ? `${+(tokens / 1_000_000).toFixed(1)}M` : `${Math.round(tokens / 1000)}k`;
}

const money = (n: number) => `$${+n.toFixed(2)}`;

/** One line for the picker: context window, price per million tokens in/out, capabilities. */
export function describeModel(m: ModelInfo): string {
  const price =
    m.priceIn !== undefined || m.priceOut !== undefined
      ? `${money(m.priceIn ?? 0)}/${money(m.priceOut ?? 0)}`
      : undefined;

  return [formatContext(m.context), price, m.tools ? "tools" : undefined, m.reasoning ? "reasoning" : undefined]
    .filter(Boolean)
    .join(" · ");
}

/** How long the model list waits for a provider whose runtime has to start first. */
const RUNTIME_LIST_TIMEOUT_MS: Record<string, number> = { claude: 20_000, copilot: 30_000 };

/**
 * Every model the configured providers offer (their configured lists plus what their
 * APIs return), with metadata, favorites and recents. Favorites and recents live in
 * `~/.multifox/state.json`; metadata comes from the config (`modelInfo`) and from the
 * community-maintained models.dev data once `refreshMetadata()` has fetched it.
 */
export class ModelCatalog {
  private listed = new Map<string, string[]>();
  private meta = new Map<string, Meta>();
  private state: UserState;

  constructor(private host: CatalogHost) {
    const saved = readJson<Partial<UserState>>(this.stateFile());

    this.state = { favorites: saved?.favorites ?? [], recents: saved?.recents ?? [] };

    const cached = readJson<Record<string, Meta>>(this.cacheFile());

    for (const [id, m] of Object.entries(cached ?? {})) {
      if (isSafeKey(id) && m && typeof m === "object") {
        this.meta.set(id, m);
      }
    }
  }

  private stateFile = () => join(this.host.paths.global.root, "state.json");
  private cacheFile = () => join(this.host.paths.global.root, "state", "models-dev.json");
  private save = () => writeJson(this.stateFile(), this.state);

  providerNames(): string[] {
    return listProviders(this.host.paths).map((p) => p.name);
  }

  /** Models of one provider: configured, default and listed. */
  modelsOf(provider: string): string[] {
    const def = listProviders(this.host.paths).find((p) => p.name === provider)?.def;

    return [
      ...new Set([
        ...(def?.models ?? []),
        ...(def?.defaultModel ? [def.defaultModel] : []),
        ...(this.listed.get(provider) ?? []),
      ]),
    ];
  }

  /** Whether the provider has answered with its model list since the start. */
  hasListed = (provider: string): boolean => this.listed.has(provider);

  info(provider: string, model: string): ModelInfo {
    const ref   = `${provider}/${model}`;
    const over  = this.host.config.modelInfo[ref];
    const known = this.meta.get(norm(model)) ?? this.meta.get(norm(model.slice(model.lastIndexOf("/") + 1)));

    return { ref, provider, model, ...known, ...over };
  }

  /** A model by canonical id, even one the provider does not list (a favorite typed by hand). */
  byRef(ref: string): ModelInfo | undefined {
    const split = splitRef(ref, this.providerNames());

    return split?.model ? this.info(split.provider, split.model) : undefined;
  }

  entries(): ModelInfo[] {
    return this.providerNames().flatMap((p) => this.modelsOf(p).map((m) => this.info(p, m)));
  }

  /**
   * Turn what the user typed into a provider and model: an alias, `provider/model`,
   * `provider:model`, or a bare model name (taken from the current provider, or the
   * only provider that offers it).
   */
  resolve(input: string, currentProvider?: string): ModelRef | undefined {
    let text      = input.trim();
    const aliases = this.host.config.aliases;

    for (let hops = 0; hops < 3 && Object.hasOwn(aliases, text) && typeof aliases[text] === "string"; hops++) {
      text = aliases[text]!;
    }

    if (!text) {
      return undefined;
    }

    const providers = this.providerNames();
    const split     = splitRef(text, providers);

    if (split) {
      return split;
    }

    if (providers.includes(text)) {
      return { provider: text, model: "" };
    }

    if (
      currentProvider &&
      (this.modelsOf(currentProvider).includes(text) || !providers.some((p) => this.modelsOf(p).includes(text)))
    ) {
      return { provider: currentProvider, model: text };
    }

    const owners = providers.filter((p) => this.modelsOf(p).includes(text));

    return owners.length === 1 ? { provider: owners[0]!, model: text } : undefined;
  }

  // ── Favorites and recents ───────────────────────────────────────────
  favorites = (): string[] => [...this.state.favorites];
  recents = (): string[] => [...this.state.recents];
  isFavorite = (ref: string): boolean => this.state.favorites.includes(ref);

  toggleFavorite(ref: string): boolean {
    const on = !this.isFavorite(ref);

    this.state.favorites = on ? [...this.state.favorites, ref] : this.state.favorites.filter((r) => r !== ref);
    this.save();

    return on;
  }

  /** Remember a model the user switched to. */
  touch(ref: string): void {
    this.state.recents = [ref, ...this.state.recents.filter((r) => r !== ref)].slice(0, MAX_RECENTS);
    this.save();
  }

  /** The model after `current` in the cycle of recents and favorites (undefined if there is nothing else). */
  next(current: string, dir: 1 | -1 = 1): string | undefined {
    const ring = [...new Set([...this.state.recents, ...this.state.favorites])];

    if (!ring.some((r) => r !== current)) {
      return undefined;
    }

    const at = ring.indexOf(current);

    if (at < 0) {
      return dir === 1 ? ring[0] : ring.at(-1);
    }

    return ring[(at + dir + ring.length) % ring.length];
  }

  // ── Refreshing ──────────────────────────────────────────────────────
  /** Ask providers for their model lists (best effort; a slow or failing one is skipped). */
  async refresh(provider?: string, timeoutMs = 3000): Promise<void> {
    // Claude and Copilot list models through their runtimes, which take a while to start.
    const wait = (type: string) => Math.max(timeoutMs, RUNTIME_LIST_TIMEOUT_MS[type] ?? 0);

    const defs = listProviders(this.host.paths).filter((p) => !provider || p.name === provider);

    await Promise.all(
      defs.map(async (p) => {
        try {
          const adapter = await getAdapter(p.def.type);

          if (!adapter.listModels) {
            return;
          }

          const models = await Promise.race([
            adapter.listModels(p.def),
            new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), wait(p.def.type)).unref()),
          ]);

          // A model id with control or escape characters is not a real id: drop it rather than show it.
          const clean = models.filter((m) => typeof m === "string" && m && cleanLabel(m) === m);

          if (clean.length) {
            this.listed.set(p.name, clean);
          }
        } catch {
          // listing is best effort
        }
      }),
    );
  }

  /** Fetch context windows, prices and capabilities from models.dev. Returns how many models it learned. */
  async refreshMetadata(fetchFn: typeof fetch = fetch): Promise<number> {
    const res = await fetchFn(MODELS_DEV, { signal: AbortSignal.timeout(10_000) });

    if (!res.ok) {
      throw new Error(`models.dev answered ${res.status}`);
    }

    const data = (await res.json()) as Record<string, { models?: Record<string, ModelsDevEntry> } | null>;

    // A Map, not an object, so a listing with an id like `__proto__` can't reach Object.prototype.
    const learned = new Map<string, Meta>();

    for (const provider of Object.values(data ?? {})) {
      const models = provider && typeof provider === "object" ? provider.models : undefined;

      for (const [id, m] of Object.entries(models && typeof models === "object" ? models : {})) {
        if (!m || typeof m !== "object") {
          continue;
        }

        const meta: Meta = {
          context:   num(m.limit?.context),
          priceIn:   num(m.cost?.input),
          priceOut:  num(m.cost?.output),
          tools:     bool(m.tool_call),
          reasoning: bool(m.reasoning),
        };

        // The first provider to list a model wins; its short id counts too (`openai/gpt-5` → `gpt-5`).
        // Later listings only fill in what the first one left out (some entries carry no price).
        for (const key of [norm(id), norm(id.slice(id.lastIndexOf("/") + 1))]) {
          if (!isSafeKey(key)) {
            continue;
          }

          const have = learned.get(key);

          if (!have) {
            learned.set(key, { ...meta });
          } else {
            for (const k of Object.keys(meta) as Array<keyof Meta>) {
              (have as Record<string, unknown>)[k] ??= meta[k];
            }
          }
        }
      }
    }

    this.meta = learned;
    writeJson(this.cacheFile(), Object.fromEntries(learned));

    return this.meta.size;
  }
}

const num  = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const bool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);

interface ModelsDevEntry {
  limit?: { context?: number };
  cost?: { input?: number; output?: number };
  tool_call?: boolean;
  reasoning?: boolean;
}
