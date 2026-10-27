import { ProviderDefSchema, ProvidersFileSchema, type ProviderDef } from "../config/schema";
import type { MultiFoxPaths } from "../config/paths";
import { readYaml, writeYaml } from "./fs-utils";
import { preservingTrust, projectTrusted } from "../config/trust";
import type { Scope } from "./agents";

export interface ScopedProvider {
  name: string;
  def: ProviderDef;
  scope: Scope | "builtin";
}

/** Providers available out of the box. BYOM entries are added by the user. */
export const BUILTIN_PROVIDERS: Record<string, ProviderDef> = {
  claude: {
    type:         "claude",
    defaultModel: "claude-sonnet-5-5",
    models:       ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"],
  },

  // No default model: Copilot picks the account's default unless one is set.
  copilot: { type: "copilot" },
  openai: {
    type:         "openai-compat",
    baseURL:      "https://api.openai.com/v1",
    apiKey:       "${env:OPENAI_API_KEY}",
    defaultModel: "gpt-5",
  },
  ollama: {
    type:         "openai-compat",
    baseURL:      "http://localhost:11434/v1",
    apiKey:       "ollama",
    defaultModel: "qwen3-coder",
  },
  mock: { type: "mock", defaultModel: "mock-fox-1" },
};

function load(file: string): Record<string, ProviderDef> {
  const raw = readYaml(file);

  if (!raw) {
    return {};
  }

  const parsed = ProvidersFileSchema.safeParse(raw);

  return parsed.success ? parsed.data.providers : {};
}

export function listProviders(paths: MultiFoxPaths): ScopedProvider[] {
  const out = new Map<string, ScopedProvider>();

  for (const [name, def] of Object.entries(BUILTIN_PROVIDERS)) {
    out.set(name, { name, def, scope: "builtin" });
  }

  for (const [name, def] of Object.entries(load(paths.global.providers))) {
    out.set(name, { name, def, scope: "global" });
  }

  // Project providers can point at any endpoint with ${env:KEY}; only honour them once trusted.
  if (projectTrusted(paths)) {
    for (const [name, def] of Object.entries(load(paths.project.providers))) {
      out.set(name, { name, def, scope: "project" });
    }
  }

  return [...out.values()];
}

export function saveProvider(paths: MultiFoxPaths, name: string, def: ProviderDef, scope: Scope = "global"): string {
  const file = scope === "global" ? paths.global.providers : paths.project.providers;

  const write = () => {
    const current = load(file);

    current[name] = ProviderDefSchema.parse(def);
    writeYaml(file, { providers: current });

    return file;
  };

  return scope === "project" ? preservingTrust(paths, write) : write();
}

export function removeProvider(paths: MultiFoxPaths, name: string, scope: Scope = "global"): boolean {
  const file = scope === "global" ? paths.global.providers : paths.project.providers;

  const write = () => {
    const current = load(file);

    if (!(name in current)) {
      return false;
    }

    delete current[name];
    writeYaml(file, { providers: current });

    return true;
  };

  return scope === "project" ? preservingTrust(paths, write) : write();
}

/**
 * Resolve a provider reference. Accepts "claude", "ollama", "openai-compat:ollama",
 * and the "provider:model" shorthand used by /new (e.g. "ollama:llama3.3").
 */
export function resolveProviderRef(
  paths: MultiFoxPaths,
  ref: string,
): { name: string; def: ProviderDef; model?: string } | undefined {
  const providers = listProviders(paths);
  const find      = (n: string) => providers.find((p) => p.name === n);
  let name        = ref;
  let model: string | undefined;

  if (ref.startsWith("openai-compat:")) {
    name = ref.slice("openai-compat:".length);
  }

  if (!find(name) && name.includes(":")) {
    const idx = name.indexOf(":");

    model = name.slice(idx + 1);
    name  = name.slice(0, idx);

    if (name === "openai-compat") {
      return undefined;
    }
  }

  const p = find(name);

  return p ? { name: p.name, def: p.def, model } : undefined;
}
