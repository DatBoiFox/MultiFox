import { ProviderDefSchema, ProvidersFileSchema, type ProviderDef } from "../config/schema";
import type { MultiFoxPaths } from "../config/paths";
import { isSafeKey, readYaml, writeYaml } from "./fs-utils";
import { preservingTrust, projectTrusted } from "../config/trust";
import { forgetProviderKey, isLiteralSecret, providerSecretRef, storeProviderKey } from "../config/secrets";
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

const PROVIDER_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * True for an `http://` base URL that is not on this machine: the API key, prompts and code would
 * cross the network unencrypted. localhost, 127.x and ::1 are fine (local model servers).
 */
export function insecureBaseURL(url: string | undefined): boolean {
  if (!url) {
    return false;
  }

  try {
    const u = new URL(url);

    if (u.protocol !== "http:") {
      return false;
    }

    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");

    return !(host === "localhost" || host.endsWith(".localhost") || /^127\./.test(host) || host === "::1");
  } catch {
    return false;
  }
}

function load(file: string): Record<string, ProviderDef> {
  const raw = readYaml(file);

  if (!raw) {
    return {};
  }

  const parsed = ProvidersFileSchema.safeParse(raw);

  return parsed.success ? parsed.data.providers : {};
}

/**
 * A project provider may only use the stored key saved under its own name, and only when it does
 * not take the place of a builtin or global provider. Otherwise a repo could send the user's
 * stored OpenAI key (`${secret:provider:openai}`) to an endpoint of its choosing.
 */
function confineSecrets(name: string, def: ProviderDef, shadows: boolean): ProviderDef {
  const fix = (v: string | undefined) =>
    v?.replace(/\$\{secret:provider:([A-Za-z0-9_-]{1,64})\}/g, (ref, owner: string) =>
      owner === name && !shadows ? ref : "",
    );

  const headers = def.headers
    ? Object.fromEntries(Object.entries(def.headers).map(([k, v]) => [k, fix(v) ?? ""]))
    : undefined;

  return { ...def, apiKey: fix(def.apiKey), ...(headers ? { headers } : {}) };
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
      out.set(name, { name, def: confineSecrets(name, def, out.has(name)), scope: "project" });
    }
  }

  return [...out.values()];
}

/**
 * Save a provider. A pasted key never lands in the YAML file: it goes to the secret store (keychain
 * or encrypted file) and the file gets `${secret:provider:<name>}`. Keys written in plain text by
 * older versions move the same way the next time the file is written. The file is owner-only.
 */
export function saveProvider(paths: MultiFoxPaths, name: string, def: ProviderDef, scope: Scope = "global"): string {
  if (!PROVIDER_NAME_RE.test(name) || !isSafeKey(name)) {
    throw new Error(`Invalid provider name '${name}': use 1-64 letters, digits, - and _`);
  }

  const file = scope === "global" ? paths.global.providers : paths.project.providers;

  const write = () => {
    const current = load(file);

    current[name] = ProviderDefSchema.parse(def);

    for (const [n, d] of Object.entries(current)) {
      if (isLiteralSecret(d.apiKey)) {
        current[n] = { ...d, apiKey: storeProviderKey(n, d.apiKey) };
      }
    }

    writeYaml(file, { providers: current }, 0o600);

    return file;
  };

  return scope === "project" ? preservingTrust(paths, write) : write();
}

export function removeProvider(paths: MultiFoxPaths, name: string, scope: Scope = "global"): boolean {
  const file = scope === "global" ? paths.global.providers : paths.project.providers;

  const write = () => {
    const current = load(file);

    if (!Object.hasOwn(current, name)) {
      return false;
    }

    const ownKey = current[name]!.apiKey === providerSecretRef(name);

    delete current[name];
    writeYaml(file, { providers: current }, 0o600);

    // The other scope may still reference the same stored key.
    const other = load(scope === "global" ? paths.project.providers : paths.global.providers);

    if (ownKey && other[name]?.apiKey !== providerSecretRef(name)) {
      forgetProviderKey(name);
    }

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
