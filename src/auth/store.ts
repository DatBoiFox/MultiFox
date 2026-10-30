import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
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

/**
 * Secrets by reference. Uses the OS keychain when `@napi-rs/keyring` is available; otherwise an
 * AES-256-GCM file in the MultiFox home. The file key is derived from the machine and user name, so
 * it keeps tokens out of plain text and backups but is not protection against local malware.
 */
export class SecretStore {
  private keyring?: Promise<KeyringModule | undefined>;

  constructor(
    private readonly dir: string,
    private readonly useKeychain = true,
  ) {}

  private get file(): string {
    return join(this.dir, "secrets.enc.json");
  }

  private kr(): Promise<KeyringModule | undefined> {
    if (!this.useKeychain) {
      return Promise.resolve(undefined);
    }

    return (this.keyring ??= loadKeyring());
  }

  private key(): Buffer {
    return scryptSync(`${hostname()}:${userInfo().username}`, "multifox-secrets-v1", 32);
  }

  private readFile(): Record<string, string> {
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as { iv: string; tag: string; data: string };
      const d   = createDecipheriv("aes-256-gcm", this.key(), Buffer.from(raw.iv, "base64"));

      d.setAuthTag(Buffer.from(raw.tag, "base64"));

      return JSON.parse(Buffer.concat([d.update(Buffer.from(raw.data, "base64")), d.final()]).toString("utf8"));
    } catch {
      return {};
    }
  }

  private writeFile(all: Record<string, string>): void {
    const iv   = randomBytes(12);
    const c    = createCipheriv("aes-256-gcm", this.key(), iv);
    const data = Buffer.concat([c.update(JSON.stringify(all), "utf8"), c.final()]);

    mkdirSync(this.dir, { recursive: true });

    writeFileSync(
      this.file,
      JSON.stringify({
        iv:   iv.toString("base64"),
        tag:  c.getAuthTag().toString("base64"),
        data: data.toString("base64"),
      }),
    );

    try {
      chmodSync(this.file, 0o600);
    } catch {
      // not supported on this filesystem
    }
  }

  /** Where new secrets go, for display. */
  async backend(): Promise<"keychain" | "encrypted file"> {
    return (await this.kr()) ? "keychain" : "encrypted file";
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

    return this.readFile()[ref];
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

    this.writeFile({ ...this.readFile(), [ref]: value });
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
