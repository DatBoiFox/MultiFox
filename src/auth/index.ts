import { homedir } from "node:os";
import { join } from "node:path";
import type { MultiFoxPaths } from "../config/paths";
import { AccountBook, SecretStore } from "./store";
import { ClaudeAuth } from "./claude";
import { CopilotAuth } from "./copilot";
import type { AuthProvider, AuthStatus } from "./types";

export * from "./types";
export { SecretStore, AccountBook } from "./store";
export { storedCopilotToken } from "./copilot";

export interface AuthService {
  store: SecretStore;
  book: AccountBook;
  providers: AuthProvider[];
  get(id: string): AuthProvider | undefined;
}

export function createAuth(paths: MultiFoxPaths): AuthService {
  const store = new SecretStore(paths.global.root);
  const book  = new AccountBook(paths.global.root);

  const providers: AuthProvider[] = [
    new ClaudeAuth(undefined, undefined, undefined, store),
    new CopilotAuth(store, book),
  ];

  return { store, book, providers, get: (id) => providers.find((p) => p.id === id) };
}

/** Status of every provider that can warn about expiry. */
export async function authStatuses(auth: AuthService): Promise<Array<{ provider: AuthProvider; status: AuthStatus }>> {
  return Promise.all(auth.providers.map(async (provider) => ({ provider, status: await provider.status() })));
}

/** The global secret store, for code that has no MultiFoxPaths at hand (provider adapters). */
export function defaultSecretStore(): SecretStore {
  return new SecretStore(process.env.MULTIFOX_HOME ?? join(homedir(), ".multifox"));
}
