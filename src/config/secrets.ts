import { homedir } from "node:os";
import { join } from "node:path";
import { SecretStore } from "../auth/store";

/**
 * Config values reference secrets instead of holding them:
 * - `${env:NAME}` reads an environment variable;
 * - `${secret:provider:<name>}` reads a key MultiFox saved in the keychain (or its encrypted file)
 *   when the user pasted one into /connect or `provider add -k`.
 * Only the `provider:` namespace can be referenced, so a config file cannot pull out other stored
 * tokens (such as the Copilot login).
 */
const REF_RE     = /\$\{(?:env:([A-Za-z0-9_]+)|secret:(provider:[A-Za-z0-9_-]{1,64}))\}/g;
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

/** The store key of a provider's saved API key. */
export function providerSecretKey(provider: string): string {
  return `provider:${provider}`;
}

/** What goes in providers.yaml in place of a pasted key. */
export function providerSecretRef(provider: string): string {
  return `\${secret:${providerSecretKey(provider)}}`;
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
export function forgetProviderKey(provider: string): void {
  try {
    secrets().delete(providerSecretKey(provider));
  } catch {
    // nothing stored
  }
}

/** Save a pasted key in the secret store and return the reference to write in its place. */
export function storeProviderKey(provider: string, key: string): string {
  secrets().set(providerSecretKey(provider), key);

  return providerSecretRef(provider);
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
