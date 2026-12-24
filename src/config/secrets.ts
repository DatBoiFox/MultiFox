import { homedir } from "node:os";
import { join } from "node:path";
import { SecretStore } from "../auth/store";

/**
 * Config values reference secrets instead of holding them:
 * - `${env:NAME}` reads an environment variable;
 * - `${secret:provider:<name>}` reads a key MultiFox saved in the keychain (or its encrypted file)
 *   when the user pasted one into `/den add` or `provider add -k`;
 * - `${secret:mcp:<server>:<VAR>}` reads a token saved from an MCP server's env or headers.
 * A key saved at project scope carries the project's id (`provider:<name>@<id>`), so projects never
 * share or overwrite each other's keys, nor the global one. Only these namespaces can be
 * referenced, so a config file cannot pull out other stored tokens (such as the Copilot login).
 */
const SECRET_ID = "(?:provider:[A-Za-z0-9_-]{1,64}|mcp:[A-Za-z0-9_.-]{1,64}:[A-Za-z0-9_-]{1,128})(?:@[a-f0-9]{12})?";
const REF_RE    = new RegExp(`\\$\\{(?:env:([A-Za-z0-9_]+)|secret:(${SECRET_ID}))\\}`, "g");

/** Every `${secret:…}` reference in a value, with the stored name it reads. */
export const SECRET_REF_RE = new RegExp(`\\$\\{secret:(${SECRET_ID})\\}`, "g");

const ANY_REF_RE = /\$\{(env|secret):[^}]*\}/;

/** Where `${secret:...}` values live: the global SecretStore unless replaced (tests). */
export interface SecretBackend {
  get(ref: string): string | undefined;
  set(ref: string, value: string): void;
  delete(ref: string): void;
}

let backend: SecretBackend | undefined;

function secrets(): SecretBackend {
  if (!backend) {
    const s = new SecretStore(process.env.MULTIFOX_HOME ?? join(homedir(), ".multifox"));

    backend = {
      get:    (ref) => s.getSync(ref),
      set:    (ref, value) => s.setSync(ref, value),
      delete: (ref) => void s.delete(ref).catch(() => undefined),
    };
  }

  return backend;
}

/** Swap the secret backend (tests); undefined goes back to the global store. */
export function setSecretBackend(b: SecretBackend | undefined): void {
  backend = b;
}

/** The store key of a provider's saved API key; `project` is the project's id for project scope. */
export function providerSecretKey(provider: string, project?: string): string {
  return `provider:${provider}${project ? `@${project}` : ""}`;
}

/** What goes in providers.yaml in place of a pasted key. */
export function providerSecretRef(provider: string, project?: string): string {
  return `\${secret:${providerSecretKey(provider, project)}}`;
}

/** The store key of a token from an MCP server's env or headers. */
export function mcpSecretKey(server: string, name: string, project?: string): string {
  return `mcp:${server}:${name}${project ? `@${project}` : ""}`;
}

/** Save an MCP token in the secret store and return the reference to write in its place. */
export function storeMcpSecret(server: string, name: string, value: string, project?: string): string {
  secrets().set(mcpSecretKey(server, name, project), value);

  return `\${secret:${mcpSecretKey(server, name, project)}}`;
}

/** Forget the tokens saved for an MCP server (when it is removed). */
export function forgetMcpSecrets(refs: string[]): void {
  for (const ref of refs) {
    try {
      secrets().delete(ref);
    } catch {
      // nothing stored
    }
  }
}

/** True for a non-empty value that is the secret itself rather than a reference to one. */
export function isLiteralSecret(value: string | undefined): value is string {
  return !!value && !ANY_REF_RE.test(value);
}

/** Expand ${env:NAME} and ${secret:provider:NAME} references. */
export function expandSecret(value: string | undefined): string | undefined {
  if (!value) {
    return value;
  }

  // One pass, so the value of an env var is never expanded again.
  return value.replace(REF_RE, (_, env: string | undefined, ref: string | undefined) => {
    if (env) {
      return process.env[env] ?? "";
    }

    try {
      return secrets().get(ref!) ?? "";
    } catch {
      return "";
    }
  });
}

/** Forget a provider's saved key (when the provider is removed). */
export function forgetProviderKey(provider: string, project?: string): void {
  try {
    secrets().delete(providerSecretKey(provider, project));
  } catch {
    // nothing stored
  }
}

/** Save a pasted key in the secret store and return the reference to write in its place. */
export function storeProviderKey(provider: string, key: string, project?: string): string {
  secrets().set(providerSecretKey(provider, project), key);

  return providerSecretRef(provider, project);
}

export function expandRecord(rec: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!rec) {
    return rec;
  }

  return Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, expandSecret(v) ?? ""]));
}

/** Mask a secret for display. */
export function mask(value: string | undefined): string {
  if (!value) {
    return "(none)";
  }

  if (ANY_REF_RE.test(value)) {
    return value;
  }

  return value.length <= 8 ? "****" : `${value.slice(0, 4)}…${value.slice(-4)}`;
}

/** Keys whose values are credentials (api keys, tokens, passwords, auth headers). */
const CREDENTIAL_KEY = /(key|token|secret|passw|pwd|credential|auth|cookie|session|bearer)/i;

/**
 * A copy of a config entry for display: every literal value under a credential-like key (`apiKey`,
 * `GITHUB_TOKEN`, `Authorization`) is masked. `${env:…}` and `${secret:…}` references stay readable.
 */
export function maskSecrets<T>(value: T, key = ""): T {
  if (typeof value === "string") {
    return (CREDENTIAL_KEY.test(key) && isLiteralSecret(value) ? mask(value) : value) as T;
  }

  if (Array.isArray(value)) {
    return value.map((v) => maskSecrets(v, key)) as T;
  }

  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskSecrets(v, k)])) as T;
  }

  return value;
}
