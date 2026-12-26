import { ProviderDefSchema, type ProviderDef } from "../config/schema";
import type { MultiFoxPaths } from "../config/paths";
import { isSafeKey, readYaml, writeYaml } from "./fs-utils";
import { preservingTrust, projectSecretId, projectTrusted } from "../config/trust";
import {
  forgetProviderKey,
  isLiteralSecret,
  providerSecretKey,
  providerSecretRef,
  SECRET_REF_RE,
  storeProviderKey,
} from "../config/secrets";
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

/** Claude and Copilot connect by signing in; the rest by URL and key. */
export function signsIn(type: string): boolean {
  return type === "claude" || type === "copilot";
}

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

interface LoadedFile {
  /** Entries that are valid. */
  providers: Record<string, ProviderDef>;

  /** Every entry as written, valid or not, so a save never drops one it could not read. */
  raw: Record<string, unknown>;
  problems: string[];

  /** The file is not valid YAML: nothing may be written over it. */
  broken?: string;
}

/** Reads one file. A bad entry (or a YAML typo) is reported, and the other providers still load. */
function loadFile(file: string): LoadedFile {
  const out: LoadedFile = { providers: {}, raw: {}, problems: [] };
  let doc: unknown;

  try {
    doc = readYaml(file);
  } catch (err) {
    out.broken = `${file}: not valid YAML (${(err as Error).message.split("\n")[0]})`;
    out.problems.push(out.broken);

    return out;
  }

  const entries = (doc as { providers?: unknown } | undefined)?.providers;

  if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
    return out;
  }

  for (const [name, def] of Object.entries(entries as Record<string, unknown>)) {
    out.raw[name] = def;

    const parsed = ProviderDefSchema.safeParse(def);

    if (parsed.success) {
      out.providers[name] = parsed.data;
    } else {
      out.problems.push(`${file}: provider '${name}' skipped (${parsed.error.issues[0]?.message ?? "invalid"})`);
    }
  }

  return out;
}

const load = (file: string) => loadFile(file).providers;

/** Provider entries that could not be read, so a missing provider is never silent. */
export function providerProblems(paths: MultiFoxPaths): string[] {
  return [...loadFile(paths.global.providers).problems, ...loadFile(paths.project.providers).problems];
}

/** The entries to write back: every one as it was, so a bad entry stays for the user to fix. */
function writable(file: string): Record<string, unknown> {
  const f = loadFile(file);

  if (f.broken) {
    throw new Error(`${f.broken}. Fix the file first; MultiFox does not write over it.`);
  }

  return f.raw;
}

/**
 * A project provider may only use the key saved for it in this project (`provider:<name>@<id>`),
 * or a key saved under its bare name when it does not take the place of a builtin or global
 * provider. Every other stored secret reads as empty: otherwise a repo could send the user's stored
 * OpenAI key (`${secret:provider:openai}`) to an endpoint of its choosing.
 */
function confineSecrets(name: string, def: ProviderDef, shadows: boolean, project: string): ProviderDef {
  const fix = (v: string | undefined) =>
    v?.replace(SECRET_REF_RE, (ref, id: string) =>
      id === providerSecretKey(name, project) || (id === providerSecretKey(name) && !shadows) ? ref : "",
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
      out.set(name, { name, def: confineSecrets(name, def, out.has(name), projectSecretId(paths)), scope: "project" });
    }
  }

  return [...out.values()];
}

/**
 * Save a provider. A pasted key never lands in the YAML file: it goes to the secret store (keychain
 * or encrypted file) and the file gets `${secret:provider:<name>}` (with the project's id at project
 * scope). A key someone typed into the file by hand moves the same way the next time the file is
 * written. The file is owner-only.
 */
export function saveProvider(paths: MultiFoxPaths, name: string, def: ProviderDef, scope: Scope = "global"): string {
  if (!PROVIDER_NAME_RE.test(name) || !isSafeKey(name)) {
    throw new Error(`Invalid provider name '${name}': use 1-64 letters, digits, - and _`);
  }

  const file = scope === "global" ? paths.global.providers : paths.project.providers;

  // Project keys are stored per project, so they never replace another project's or the global key.
  const project = scope === "project" ? projectSecretId(paths) : undefined;

  const write = () => {
    const current = writable(file);

    current[name] = ProviderDefSchema.parse(def);

    for (const [n, d] of Object.entries(current)) {
      const key = (d as { apiKey?: unknown } | null)?.apiKey;

      if (typeof key === "string" && isLiteralSecret(key)) {
        current[n] = { ...(d as object), apiKey: storeProviderKey(n, key, project) };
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
    const current = writable(file);

    if (!Object.hasOwn(current, name)) {
      return false;
    }

    const project = scope === "project" ? projectSecretId(paths) : undefined;
    const apiKey  = (current[name] as { apiKey?: unknown } | null)?.apiKey;

    delete current[name];
    writeYaml(file, { providers: current }, 0o600);

    // A key saved for this provider in this scope goes with it.
    if (project && apiKey === providerSecretRef(name, project)) {
      forgetProviderKey(name, project);
    } else if (apiKey === providerSecretRef(name)) {
      // A bare-name key may still be used by the other scope.
      const other = load(scope === "global" ? paths.project.providers : paths.global.providers);

      if (other[name]?.apiKey !== providerSecretRef(name)) {
        forgetProviderKey(name);
      }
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
