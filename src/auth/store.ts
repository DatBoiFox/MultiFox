import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import type { Account } from "./types";

const SERVICE = "multifox";

interface KeyringEntry {
  getPassword(): string | null;
  setPassword(value: string): void;
  deletePassword(): boolean;
}

type KeyringModule = { Entry: new (service: string, account: string) => KeyringEntry };

/** Load the OS keychain binding if it is installed. It is optional: the encrypted file is the fallback. */
async function loadKeyring(): Promise<KeyringModule | undefined> {
  try {
    const name = "@napi-rs/keyring";

    return (await import(/* @vite-ignore */ name)) as KeyringModule;
  } catch {
    return undefined;
  }
}

let syncKeyring: KeyringModule | null | undefined;

/** The keychain binding loaded with require (it is a native CommonJS module), for `getSync`. */
function loadKeyringSync(): KeyringModule | undefined {
  if (syncKeyring === undefined) {
    try {
      syncKeyring = createRequire(import.meta.url)("@napi-rs/keyring") as KeyringModule;
    } catch {
      syncKeyring = null;
    }
  }

  return syncKeyring ?? undefined;
}

/**
 * Secrets by reference. Uses the OS keychain when `@napi-rs/keyring` loads; otherwise an AES-256-GCM
 * file in the MultiFox home.
 *
 * The file is encrypted with a random 256-bit key kept in a separate owner-only file (`secrets.key`).
 * That keeps tokens out of plain text, backups and accidental copies of the folder. It is NOT protection
 * against malware or another process running as the same user, which can read both files: only the OS
 * keychain gives that. Files written by older versions (key derived from host and user name) are
 * migrated on first read.
 */
export class SecretStore {
  private keyring?: Promise<KeyringModule | undefined>;
  private masterKey?: Buffer;

  constructor(
    private readonly dir: string,
    private readonly useKeychain = true,
  ) {}

  private get file(): string {
    return join(this.dir, "secrets.enc.json");
  }

  private get keyFile(): string {
    return join(this.dir, "secrets.key");
  }

  private kr(): Promise<KeyringModule | undefined> {
    if (!this.useKeychain) {
      return Promise.resolve(undefined);
    }

    return (this.keyring ??= loadKeyring());
  }

  /** Legacy key (format v1): derivable by anyone who knows the host and user name. Read-only, for migration. */
  private legacyKey(): Buffer {
    return scryptSync(`${hostname()}:${userInfo().username}`, "multifox-secrets-v1", 32);
  }

  private readKeyFile(): Buffer | undefined {
    try {
      const k = Buffer.from(readFileSync(this.keyFile, "utf8").trim(), "base64");

      return k.length === 32 ? k : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The random file key; created owner-only on first use. Created with `wx`, so two processes
   * starting at once cannot each write their own key (the loser reads the winner's). An existing
   * key file that cannot be read is never replaced: that would make the secrets file unreadable.
   */
  private key(create: boolean): Buffer | undefined {
    if (this.masterKey) {
      return this.masterKey;
    }

    const existing = this.readKeyFile();

    if (existing) {
      return (this.masterKey = existing);
    }

    if (!create) {
      return undefined;
    }

    if (existsSync(this.keyFile)) {
      throw new Error(`${this.keyFile} exists but is not a valid key; not replacing it. Move it aside to start over.`);
    }

    const k = randomBytes(32);

    mkdirSync(this.dir, { recursive: true });

    try {
      writeFileSync(this.keyFile, k.toString("base64"), { mode: 0o600, flag: "wx" });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") {
        throw e;
      }

      const theirs = this.readKeyFile();

      if (!theirs) {
        throw new Error(`${this.keyFile} was created by another process but cannot be read yet; try again.`);
      }

      return (this.masterKey = theirs);
    }

    return (this.masterKey = k);
  }

  private decrypt(raw: { iv: string; tag: string; data: string }, key: Buffer): Record<string, string> {
    const tag = Buffer.from(raw.tag, "base64");

    // A short tag would weaken GCM's integrity check; only the full 16 bytes are accepted.
    if (tag.length !== 16) {
      throw new Error("bad authentication tag");
    }

    const d = createDecipheriv("aes-256-gcm", key, Buffer.from(raw.iv, "base64"), { authTagLength: 16 });

    d.setAuthTag(tag);

    return JSON.parse(Buffer.concat([d.update(Buffer.from(raw.data, "base64")), d.final()]).toString("utf8"));
  }

  /**
   * The decrypted secrets. A missing file is empty. A file that cannot be decrypted reads as empty
   * for lookups, but with `forWrite` it throws: writing then would replace every secret in it.
   */
  private readFile(forWrite = false): Record<string, string> {
    if (!existsSync(this.file)) {
      return {};
    }

    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as { v?: number; iv: string; tag: string; data: string };

      if (raw.v === 2) {
        const key = this.key(false);

        if (!key) {
          throw new Error("its key file secrets.key is missing");
        }

        return this.decrypt(raw, key);
      }

      const all = this.decrypt(raw, this.legacyKey());

      this.writeFile(all); // migrate to the random key

      return all;
    } catch (e) {
      if (forWrite) {
        throw new Error(
          `Cannot decrypt ${this.file} (${(e as Error).message}); not saving, so nothing stored in it is lost. Fix or move the file aside, then try again.`,
        );
      }

      return {};
    }
  }

  /**
   * Start-up check for a secrets file in the old format (v1: its key is derived from the host and
   * user name, so anyone with a copy can decrypt it). It is migrated (to the keychain when there is
   * one, else to the random-key format) or, if unreadable, deleted, whatever the backend. Returns a
   * one-time notice for the user, or undefined when there was nothing to do.
   */
  async migrateLegacy(): Promise<string | undefined> {
    if (!existsSync(this.file)) {
      return undefined;
    }

    let raw: { v?: number; iv: string; tag: string; data: string };

    try {
      raw = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      return undefined; // not ours to judge; a later write refuses with an error instead
    }

    if (raw.v === 2) {
      return undefined;
    }

    let all: Record<string, string> | undefined;

    try {
      all = this.decrypt(raw, this.legacyKey());
    } catch {
      all = undefined;
    }

    if (!all) {
      rmSync(this.file, { force: true });

      return "Deleted an old-format secrets file that could not be decrypted. Log in again where needed, and revoke any tokens it may have held.";
    }

    const kr = await this.kr();
    const left: Record<string, string> = {};

    for (const [ref, value] of Object.entries(all)) {
      try {
        if (!kr) {
          throw new Error("no keychain");
        }

        new kr.Entry(SERVICE, ref).setPassword(value);
      } catch {
        left[ref] = value;
      }
    }

    if (Object.keys(left).length) {
      this.writeFile(left);
    } else {
      rmSync(this.file, { force: true });
    }

    const n = Object.keys(all).length;

    return `Moved ${n} secret${n === 1 ? "" : "s"} out of an old-format secrets file whose key could be derived from this machine's host and user name. If that file was ever copied, synced or backed up, revoke those tokens and log in again.`;
  }

  private writeFile(all: Record<string, string>): void {
    const key  = this.key(true)!;
    const iv   = randomBytes(12);
    const c    = createCipheriv("aes-256-gcm", key, iv);
    const data = Buffer.concat([c.update(JSON.stringify(all), "utf8"), c.final()]);

    const body = JSON.stringify({
      v:    2,
      iv:   iv.toString("base64"),
      tag:  c.getAuthTag().toString("base64"),
      data: data.toString("base64"),
    });

    // Write to a private temp file and rename, so a crash never leaves a half-written secrets file.
    const tmp = `${this.file}.${process.pid}.tmp`;

    writeFileSync(tmp, body, { mode: 0o600 });
    renameSync(tmp, this.file);

    try {
      chmodSync(this.file, 0o600);
    } catch {
      // not supported on this filesystem (Windows relies on the profile folder's ACL)
    }
  }

  /** Where new secrets go, for display. */
  async backend(): Promise<"keychain" | "encrypted file"> {
    return (await this.kr()) ? "keychain" : "encrypted file";
  }

  /**
   * Synchronous read for `${secret:...}` references in config, which are expanded where no await is
   * possible. Same lookup order as `get` (keychain, then the file), without the migration.
   */
  getSync(ref: string): string | undefined {
    const kr = this.useKeychain ? loadKeyringSync() : undefined;

    if (kr) {
      try {
        const v = new kr.Entry(SERVICE, ref).getPassword();

        if (v) {
          return v;
        }
      } catch {
        // fall through to the file
      }
    }

    return this.readFile()[ref];
  }

  /** Synchronous write, for config saves that move a pasted key out of a YAML file. */
  setSync(ref: string, value: string): void {
    const kr = this.useKeychain ? loadKeyringSync() : undefined;

    if (kr) {
      try {
        new kr.Entry(SERVICE, ref).setPassword(value);

        return;
      } catch {
        // keychain locked or unavailable: use the file
      }
    }

    this.writeFile({ ...this.readFile(true), [ref]: value });
  }

  async get(ref: string): Promise<string | undefined> {
    const kr = await this.kr();

    if (kr) {
      try {
        const v = new kr.Entry(SERVICE, ref).getPassword();

        if (v) {
          return v;
        }
      } catch {
        // fall through to the file
      }
    }

    const all = this.readFile();
    const v   = all[ref];

    if (v && kr) {
      // A token saved before the keychain was available: move it there and drop the file copy.
      try {
        new kr.Entry(SERVICE, ref).setPassword(v);
        delete all[ref];
        this.writeFile(all);
      } catch {
        // keychain refused; the file copy stays
      }
    }

    return v;
  }

  async set(ref: string, value: string): Promise<void> {
    const kr = await this.kr();

    if (kr) {
      try {
        new kr.Entry(SERVICE, ref).setPassword(value);

        return;
      } catch {
        // keychain locked or unavailable: use the file
      }
    }

    this.writeFile({ ...this.readFile(true), [ref]: value });
  }

  async delete(ref: string): Promise<void> {
    const kr = await this.kr();

    if (kr) {
      try {
        new kr.Entry(SERVICE, ref).deletePassword();
      } catch {
        // not stored there
      }
    }

    // An unreadable file reads as empty here, so nothing is written to it.
    const all = this.readFile();

    if (ref in all) {
      delete all[ref];
      this.writeFile(all);
    }
  }
}

/** accounts.json: who is logged in where. Holds references only, never tokens. */
export class AccountBook {
  constructor(private readonly dir: string) {}

  private get file(): string {
    return join(this.dir, "accounts.json");
  }

  list(provider?: string): Account[] {
    try {
      if (!existsSync(this.file)) {
        return [];
      }

      const all = (JSON.parse(readFileSync(this.file, "utf8")) as { accounts?: Account[] }).accounts ?? [];

      return provider ? all.filter((a) => a.provider === provider) : all;
    } catch {
      return [];
    }
  }

  add(account: Account): void {
    this.save([...this.list().filter((a) => a.id !== account.id), account]);
  }

  remove(id: string): Account | undefined {
    const all  = this.list();
    const gone = all.find((a) => a.id === id);

    if (gone) {
      this.save(all.filter((a) => a.id !== id));
    }

    return gone;
  }

  private save(accounts: Account[]): void {
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(this.file, JSON.stringify({ accounts }, null, 2));
  }
}
