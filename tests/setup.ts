import { beforeEach } from "vitest";
import { setSecretBackend } from "../src/config/secrets";

/** The mock provider runs fast in tests (ms per step); a test may set its own speed. */
process.env.MULTIFOX_MOCK_SPEED = "5";

/** Capability scans read on the main thread in tests; tests/scan-worker.test.ts starts the real worker. */
process.env.MULTIFOX_SCAN_WORKER = "0";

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
