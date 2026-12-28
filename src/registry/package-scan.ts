import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { McpServerDef } from "../config/schema";
import { isScannable, readFolder, type FolderFile } from "./capability-scan";
import { scanItem, scanText, type Finding } from "./security-scan";

/**
 * The package check for MCP servers started with `npx` (or `bunx`, `pnpm dlx`, `npm exec`): before
 * the first start, and whenever the version changes, the package is downloaded with `npm pack`
 * into a quarantine folder, without running anything in it, and its files and metadata are
 * scanned. Only the package name (and version) goes to the npm registry.
 */

export interface PackageSpec {
  name: string;

  /** As written; undefined means "the latest". */
  version?: string;
}

export interface PackageScan {
  name: string;

  /** The version that was checked. */
  version: string;
  findings: Finding[];
  scannedAt: number;

  /** Why it could not be checked (offline, npm missing): the server is then blocked until a check works. */
  error?: string;
}

/** Downloads a package's tarball into `dir`: its path, and the name and version npm resolved. */
export type FetchPackage = (spec: string, dir: string) => Promise<{ tarball: string; name: string; version: string }>;

/** When the package was first published (ms), if known. */
export type PackageCreated = (name: string) => Promise<number | undefined>;

const NAME_RE = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/i;

/** Versions and tags only: no range characters, which a shell would read as syntax. */
const VER_RE = /^[\w.+-]{1,64}$/;

/** The npm package an MCP server is started from, or undefined (not npx, a local path, a URL). */
export function npxPackage(def: McpServerDef): PackageSpec | undefined {
  if (!("command" in def)) {
    return undefined;
  }

  const prog = (def.command.split(/[\\/]/).pop() ?? def.command).replace(/\.(exe|cmd|bat)$/i, "").toLowerCase();
  let args   = def.args ?? [];

  if (prog === "npm" && (args[0] === "exec" || args[0] === "x")) {
    args = args.slice(1);
  } else if (prog === "pnpm" && args[0] === "dlx") {
    args = args.slice(1);
  } else if (!["npx", "bunx", "pnpx"].includes(prog)) {
    return undefined;
  }

  let raw: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;

    if (a === "--package" || a === "-p") {
      raw = args[i + 1];
      break;
    }

    if (a.startsWith("--package=")) {
      raw = a.slice("--package=".length);
      break;
    }

    if (a === "--") {
      raw = args[i + 1];
      break;
    }

    if (!a.startsWith("-")) {
      raw = a;
      break;
    }
  }

  if (!raw) {
    return undefined;
  }

  const at   = raw.lastIndexOf("@");
  const name = at > 0 ? raw.slice(0, at) : raw;
  const ver  = at > 0 ? raw.slice(at + 1) : undefined;

  if (!NAME_RE.test(name)) {
    return undefined;
  }

  // A range (`^1.2`) is checked as the latest release, which is what it most likely gets.
  return { name, ...(ver && ver !== "latest" && VER_RE.test(ver) ? { version: ver } : {}) };
}

/** Whether a version names one exact release (`1.2.3`), not a range or a tag. */
export function exactVersion(v: string | undefined): boolean {
  return Boolean(v && /^\d+\.\d+\.\d+([-+][\w.-]+)?$/.test(v));
}

function run(cmd: string, args: string[], cwd: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    // npm is a .cmd on Windows, which only starts through a shell. Every argument was checked
    // against NAME_RE / VER_RE above, or is a temporary folder: quoted, nothing in it can be read
    // as shell syntax.
    const win  = process.platform === "win32";
    const line = [`${cmd}.cmd`, ...args.map((a) => (/\s/.test(a) ? `"${a.replace(/"/g, "")}"` : a))].join(" ");

    const child = spawn(win ? line : cmd, win ? [] : args, {
      cwd,
      shell:       win,
      windowsHide: true,
      env:         { ...process.env, npm_config_ignore_scripts: "true", npm_config_audit: "false", npm_config_fund: "false" },
    });

    let out = "";
    let err = "";

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("npm did not answer in time"));
    }, timeoutMs);

    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));

    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });

    child.on("close", (code) => {
      clearTimeout(timer);

      if (code === 0) {
        resolve(out);
      } else {
        reject(new Error(err.trim().split("\n").pop()?.slice(0, 200) || `npm exited with ${code}`));
      }
    });
  });
}

/** `npm pack <spec> --ignore-scripts` into `dir`: downloads the tarball only, runs nothing. */
export const npmPack: FetchPackage = async (spec, dir) => {
  const out  = await run("npm", ["pack", spec, "--ignore-scripts", "--json", "--pack-destination", dir], dir, 60_000);
  const info = (JSON.parse(out) as Array<{ filename: string; name: string; version: string }>)[0];

  if (!info) {
    throw new Error("npm pack returned nothing");
  }

  const file = readdirSync(dir).find((f) => f.endsWith(".tgz")) ?? info.filename;

  return { tarball: join(dir, file), name: info.name, version: info.version };
};

/** When a package was first published, from `npm view <name> time.created`. */
export const npmCreated: PackageCreated = async (name) => {
  try {
    const out = await run("npm", ["view", name, "time.created", "--json"], tmpdir(), 30_000);
    const t   = Date.parse(JSON.parse(out) as string);

    return Number.isNaN(t) ? undefined : t;
  } catch {
    return undefined;
  }
};

const MAX_FILES = 400;
const MAX_BYTES = 512 * 1024;

/**
 * The files of an npm tarball (`.tgz`), read in memory: never written out, so nothing in it can
 * run. Only scannable files, without the leading `package/`, at most MAX_FILES of MAX_BYTES each.
 */
export function readTarball(data: Buffer): { files: FolderFile[]; manifest?: Record<string, unknown> } {
  const tar                 = gunzipSync(data, { maxOutputLength: 256 * 1024 * 1024 });
  const files: FolderFile[] = [];
  let manifest: Record<string, unknown> | undefined;
  let longName: string | undefined;
  let pos = 0;

  while (pos + 512 <= tar.length && files.length < MAX_FILES) {
    const header = tar.subarray(pos, pos + 512);

    if (header.every((b) => b === 0)) {
      break;
    }

    const field = (a: number, b: number) => header.subarray(a, b).toString("utf8").replace(/\0.*$/s, "");
    const size  = parseInt(field(124, 136).trim() || "0", 8) || 0;
    const type  = String.fromCharCode(header[156] || 48);
    const body  = tar.subarray(pos + 512, pos + 512 + size);
    let name    = longName ?? (field(345, 500) ? `${field(345, 500)}/${field(0, 100)}` : field(0, 100));

    longName = undefined;
    pos += 512 + Math.ceil(size / 512) * 512;

    if (type === "L") {
      longName = body.toString("utf8").replace(/\0.*$/s, "");

      continue;
    }

    if (type === "x") {
      const m = /\d+ path=([^\n]*)\n/.exec(body.toString("utf8"));

      longName = m?.[1];

      continue;
    }

    if (type !== "0" && type !== "\0" && type !== "7") {
      continue;
    }

    name = name.replace(/\\/g, "/").split("/").slice(1).join("/");

    if (!name || name.split("/").includes("..")) {
      continue;
    }

    if (name === "package.json") {
      try {
        manifest = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
      } catch {
        // an unreadable manifest is scanned as text below
      }
    }

    if (isScannable(name) && !/(^|\/)(LICENSE|CHANGELOG)/i.test(name)) {
      files.push({ name, text: body.subarray(0, MAX_BYTES).toString("utf8") });
    }
  }

  return { files, manifest };
}

/** Popular packages whose names a copycat would imitate. */
const POPULAR = [
  "@modelcontextprotocol/server-filesystem",
  "@modelcontextprotocol/server-github",
  "@modelcontextprotocol/server-memory",
  "@modelcontextprotocol/server-everything",
  "@modelcontextprotocol/server-sequential-thinking",
  "@modelcontextprotocol/server-puppeteer",
  "@modelcontextprotocol/server-brave-search",
  "@modelcontextprotocol/server-postgres",
  "@modelcontextprotocol/server-slack",
  "@modelcontextprotocol/server-gdrive",
  "@modelcontextprotocol/inspector",
  "@modelcontextprotocol/sdk",
  "@playwright/mcp",
  "@upstash/context7-mcp",
  "mcp-remote",
  "firecrawl-mcp",
  "@notionhq/notion-mcp-server",
  "@supabase/mcp-server-supabase",
  "@sentry/mcp-server",
  "@azure/mcp",
  "@browsermcp/mcp",
  "chrome-devtools-mcp",
  "@stripe/mcp",
  "figma-developer-mcp",
  "tavily-mcp",
  "exa-mcp-server",
  "@anthropic-ai/claude-code",
  "@anthropic-ai/sdk",
  "@github/copilot",
  "typescript",
  "express",
  "lodash",
  "axios",
  "chalk",
  "commander",
  "playwright",
  "puppeteer",
  "prettier",
  "eslint",
  "dotenv",
  "nodemon",
  "webpack",
  "zod",
  "yargs",
  "uuid",
  "moment",
  "request",
  "colors",
];

/** Edit distance up to 1 (a letter added, removed, changed, or two swapped). */
function oneApart(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) {
    return false;
  }

  let i = 0;

  while (i < a.length && i < b.length && a[i] === b[i]) {
    i++;
  }

  if (a.length === b.length) {
    return (
      a.slice(i + 1) === b.slice(i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2))
    );
  }

  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}

/** The popular package a name imitates (one letter away), if any. */
export function nearPopular(name: string): string | undefined {
  const lower = name.toLowerCase();

  if (POPULAR.includes(lower) || lower.length < 5) {
    return undefined;
  }

  return POPULAR.find(
    (p) =>
      oneApart(lower, p) ||
      (p.includes("/") &&
        lower.includes("/") &&
        oneApart(lower.split("/")[0]!, p.split("/")[0]!) &&
        lower.split("/")[1] === p.split("/")[1]),
  );
}

const DAY = 24 * 60 * 60 * 1000;

/** The findings about a package itself: its install scripts, its age, its name. */
export function packageFindings(
  name: string,
  version: string,
  manifest: Record<string, unknown> | undefined,
  created?: number,
  now = Date.now(),
): Finding[] {
  const out: Finding[] = [];
  const at             = `${name}@${version}`;
  const scripts        = (manifest?.scripts ?? {}) as Record<string, unknown>;

  for (const hook of ["preinstall", "install", "postinstall"]) {
    const cmd = scripts[hook];

    if (typeof cmd !== "string") {
      continue;
    }

    out.push({
      rule:     "install-script",
      group:    "package",
      severity: "medium",
      why:      `runs a ${hook} script when installed`,
      file:     `${at}/package.json`,
      line:     0,
      excerpt:  cmd.slice(0, 140),
    });

    out.push(...scanText(`${hook}.sh`, cmd).map((f) => ({ ...f, file: `${at}/package.json (${hook})`, line: 0 })));
  }

  if (created !== undefined && now - created < 30 * DAY) {
    out.push({
      rule:     "new-package",
      group:    "package",
      severity: "medium",
      why:      `first published ${Math.max(0, Math.floor((now - created) / DAY))} days ago`,
      file:     at,
      line:     0,
      excerpt:  "",
    });
  }

  const like = nearPopular(name);

  if (like) {
    out.push({
      rule:     "lookalike-name",
      group:    "package",
      severity: "high",
      why:      `its name is one letter away from the popular package ${like}`,
      file:     at,
      line:     0,
      excerpt:  name,
    });
  }

  return out;
}

/**
 * Download and scan one package. Errors (offline, npm missing, no such package) come back as
 * `error`, never thrown: the registry blocks a server whose package could not be checked.
 */
export async function scanPackage(
  spec: PackageSpec,
  opts: { fetch?: FetchPackage; created?: PackageCreated; now?: number } = {},
): Promise<PackageScan> {
  const dir  = mkdtempSync(join(tmpdir(), "multifox-pkg-"));
  const want = spec.version ? `${spec.name}@${spec.version}` : spec.name;

  try {
    const [got, created] = await Promise.all([
      (opts.fetch ?? npmPack)(want, dir),
      (opts.created ?? npmCreated)(spec.name).catch(() => undefined),
    ]);

    const { files, manifest } = readTarball(readFileSync(got.tarball));
    const at                  = `${got.name}@${got.version}`;

    const findings = [
      ...packageFindings(got.name, got.version, manifest, created, opts.now),
      ...scanItem(files).map((f) => ({ ...f, file: `${at}/${f.file}` })),
    ];

    return { name: got.name, version: got.version, findings, scannedAt: Date.now() };
  } catch (err) {
    return {
      name:      spec.name,
      version:   spec.version ?? "latest",
      findings:  [],
      scannedAt: Date.now(),
      error:     (err as Error).message.slice(0, 200),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The packages in a project's node_modules: `name` and `@scope/name`. Empty when there is none. */
export function nodePackages(cwd: string): Set<string> {
  const out  = new Set<string>();
  const root = join(cwd, "node_modules");

  const list = (dir: string): string[] => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  };

  for (const e of list(root)) {
    if (e.startsWith(".")) {
      continue;
    }

    if (e.startsWith("@")) {
      for (const s of list(join(root, e))) {
        out.add(`${e}/${s}`);
      }
    } else {
      out.add(e);
    }
  }

  return out;
}

/** A package that appeared in node_modules and runs a script when installed. */
export interface InstalledScan {
  name: string;
  version: string;

  /** The scripts it runs when installed: `postinstall`, … */
  hooks: string[];
  findings: Finding[];
}

/**
 * The packages that appeared in `cwd`'s node_modules since `before` and run a script when
 * installed, with what the scan finds in them. Packages without install scripts are left out:
 * nothing in them ran yet.
 */
export function scanNewPackages(cwd: string, before: Set<string>): InstalledScan[] {
  const out: InstalledScan[] = [];

  for (const name of nodePackages(cwd)) {
    if (before.has(name)) {
      continue;
    }

    const dir = join(cwd, "node_modules", ...name.split("/"));
    let manifest: Record<string, unknown>;

    try {
      manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Record<string, unknown>;
    } catch {
      continue;
    }

    const scripts = (manifest.scripts ?? {}) as Record<string, unknown>;
    const hooks   = ["preinstall", "install", "postinstall"].filter((h) => typeof scripts[h] === "string");

    if (!hooks.length) {
      continue;
    }

    const version = typeof manifest.version === "string" ? manifest.version : "?";
    const at      = `${name}@${version}`;
    const files   = readFolder(dir).files;

    out.push({
      name,
      version,
      hooks,
      findings: [
        ...packageFindings(name, version, manifest),
        ...scanItem(files).map((f) => ({ ...f, file: `${at}/${f.file}` })),
      ],
    });
  }

  return out;
}
