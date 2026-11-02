import { beforeEach } from "vitest";
import { setSecretBackend } from "../src/config/secrets";

/** Keys saved through config (`${secret:...}`) go to memory in tests, never to the real keychain. */
export const memorySecrets = new Map<string, string>();

beforeEach(() => {
  memorySecrets.clear();

  setSecretBackend({
    get:    (ref) => memorySecrets.get(ref),
    set:    (ref, value) => void memorySecrets.set(ref, value),
    delete: (ref) => void memorySecrets.delete(ref),
  });
});
