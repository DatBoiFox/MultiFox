import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { commandStart, shellSegments, SHELLS, verbKey, type Segment, type Word } from "./delete-check";
import { scanText, type Finding } from "../registry/security-scan";

/**
 * Installs, downloads and clones in a shell command line, read from its text. Best effort, like the
 * delete check: it knows the usual package managers, package runners (`npx`, `uvx`), download
 * commands of POSIX shells and PowerShell, `git clone`, and the commands that add Claude, Copilot
 * or editor plugins and MCP servers; the same inside `bash -c "…"` or `powershell -Command "…"`.
 * A script that is downloaded and run at once (`curl … | sh`) is found by the security scan's
 * rules.
 */
export type InstallKind = "package" | "run-package" | "download" | "download-run" | "clone" | "extension";

export interface InstallCall {
  kind: InstallKind;

  /** The command as the user reads it: `npm install`, `curl -o`, `git clone`. */
  command: string;

  /** Its other words as written: package names, options, an address. Empty: what the project lists. */
  args: string[];
}

export interface InstallOptions {
  /**
   * Whether a package runner (`npx vitest`) finds the program already installed in the project, so
   * it downloads nothing. Without it every `npx` counts.
   */
  localBin?: (name: string) => boolean;
}

/** A sub-command path, e.g. `["pip", "install"]` under `uv`. */
type Path = string[];

interface Manager {
  kind: InstallKind;
  paths: Path[];
}

const pkg = (...paths: Array<string | Path>): Manager => ({
  kind:  "package",
  paths: paths.map((p) => (typeof p === "string" ? [p] : p)),
});

/** Package managers and the sub-commands of theirs that install or update packages. */
const MANAGERS: Record<string, Manager> = {
  // `isntall` and friends are npm's own aliases of install.
  npm: pkg(
    "install",
    "i",
    "in",
    "ins",
    "inst",
    "insta",
    "instal",
    "isnt",
    "isnta",
    "isntal",
    "isntall",
    "add",
    "ci",
    "update",
    "up",
    "upgrade",
    "udpate",
  ),
  pnpm:       pkg("install", "i", "add", "update", "up", "upgrade"),
  yarn:       pkg("install", "add", "upgrade", "up", ["global", "add"]),
  bun:        pkg("install", "i", "add", "update"),
  deno:       pkg("install", "add"),
  pip:        pkg("install", "download"),
  pipx:       pkg("install", "inject", "upgrade", "upgrade-all", "reinstall"),
  uv:         pkg("add", "sync", ["pip", "install"], ["pip", "sync"], ["tool", "install"], ["tool", "upgrade"]),
  poetry:     pkg("add", "install", "update"),
  pdm:        pkg("add", "install", "update", "sync"),
  conda:      pkg("install", "update"),
  mamba:      pkg("install", "update"),
  micromamba: pkg("install", "update"),
  cargo:      pkg("install", "binstall"),
  go:         pkg("install", "get"),
  gem:        pkg("install", "update"),
  bundle:     pkg("install", "add", "update"),
  composer:   pkg("require", "install", "update", ["global", "require"]),
  brew:       pkg("install", "reinstall", "upgrade", "tap"),
  port:       pkg("install"),
  apt:        pkg("install", "reinstall", "upgrade", "full-upgrade", "dist-upgrade"),
  "apt-get":  pkg("install", "reinstall", "upgrade", "dist-upgrade"),
  aptitude:   pkg("install", "upgrade"),
  dnf:        pkg("install", "reinstall", "upgrade", "update"),
  yum:        pkg("install", "reinstall", "upgrade", "update"),
  zypper:     pkg("install", "in", "update", "up"),
  apk:        pkg("add"),
  snap:       pkg("install", "refresh"),
  flatpak:    pkg("install", "update"),
  nix:        pkg(["profile", "install"], ["profile", "add"], "shell", "run"),
  "nix-env":  pkg("-i", "--install"),
  winget:     pkg("install", "add", "upgrade", "update"),
  choco:      pkg("install", "upgrade"),
  scoop:      pkg("install", "update", ["bucket", "add"]),
  dotnet:     pkg(["add", "package"], ["tool", "install"], ["tool", "update"], ["workload", "install"]),
  nuget:      pkg("install"),
  vcpkg:      pkg("install"),
  conan:      pkg("install"),

  // Plugins and MCP servers of the coding agents and editors.
  claude: {
    kind: "extension",
    paths: [
      ["mcp", "add"],
      ["mcp", "add-json"],
      ["mcp", "add-from-claude-desktop"],
      ["plugin", "install"],
      ["plugin", "i"],
      ["plugin", "marketplace", "add"],
      ["plugins", "install"],
    ],
  },
  copilot: {
    kind: "extension",
    paths: [
      ["plugin", "install"],
      ["plugin", "marketplace", "add"],
      ["mcp", "add"],
    ],
  },
  gh: {
    kind: "extension",
    paths: [
      ["extension", "install"],
      ["ext", "install"],
      ["extension", "upgrade"],
    ],
  },
};

/** Run a package, downloading it first when it is not installed. */
const RUNNERS: Record<string, { paths: Path[]; local: boolean }> = {
  npx:  { paths: [[]], local: true },
  bunx: { paths: [[]], local: true },
  pnpx: { paths: [[]], local: false },
  uvx:  { paths: [[]], local: false },
  npm:  { paths: [["exec"], ["x"]], local: true },
  pnpm: { paths: [["dlx"]], local: false },
  yarn: { paths: [["dlx"]], local: false },
  bun:  { paths: [["x"]], local: true },
  pipx: { paths: [["run"]], local: false },
  uv:   { paths: [["tool", "run"]], local: false },
};

/** Sub-commands that fetch a whole repository. */
const CLONES: Record<string, Path[]> = {
  git: [["clone"], ["submodule", "add"]],
  gh:  [["repo", "clone"]],
  svn: [["checkout"], ["co"], ["export"]],
  hg:  [["clone"]],
};

/** Options before the sub-command that take a value (`npm --prefix dir install`). */
const VALUE_OPTIONS = new Set([
  "-c",
  "-C",
  "--prefix",
  "--cwd",
  "--dir",
  "--filter",
  "-F",
  "-w",
  "--workspace",
  "--manifest-path",
  "--directory",
  "--project",
  "--python",
  "-p",
]);

/** PowerShell commands that install modules or packages. */
const PS_INSTALLS = new Set([
  "install-module",
  "install-package",
  "install-script",
  "install-psresource",
  "save-module",
  "save-package",
  "install-packageprovider",
]);

/** Editors that take `--install-extension`. */
const EDITORS = new Set(["code", "code-insiders", "codium", "cursor", "windsurf"]);

/** Downloaders that write to a file whatever their options say. */
const ALWAYS_DOWNLOAD = new Set(["start-bitstransfer", "aria2c", "axel"]);

const URL_RE = /\b(?:https?|ftp|git|ssh|file):\/\/[^\s'"`]+|\b[\w.-]+@[\w.-]+:[^\s'"`]+/i;

/** Words that are not options. */
function positional(args: Word[]): string[] {
  const out: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const t = args[i]!.text;

    if (VALUE_OPTIONS.has(t)) {
      i++;
    } else if (!t.startsWith("-")) {
      out.push(t.toLowerCase());
    }
  }

  return out;
}

/** The sub-command path of `paths` the words start with, and where its arguments begin. */
function matchPath(args: Word[], paths: Path[]): { path: Path; rest: Word[] } | undefined {
  const pos = positional(args);

  for (const path of paths) {
    if (path.length && path.every((p, i) => pos[i] === p)) {
      // The arguments start after the last word of the path.
      let seen = 0;
      let i    = 0;

      for (; i < args.length && seen < path.length; i++) {
        if (VALUE_OPTIONS.has(args[i]!.text)) {
          i++;
        } else if (args[i]!.text.toLowerCase() === path[seen]) {
          seen++;
        }
      }

      return { path, rest: args.slice(i) };
    }

    // `nix-env -i x`: the path is an option.
    if (path.length === 1 && path[0]!.startsWith("-")) {
      const i = args.findIndex((a) => a.text === path[0]);

      if (i >= 0) {
        return { path, rest: args.slice(i + 1) };
      }
    }
  }

  return undefined;
}

/** The package a runner runs: its first word that is not an option (`-p x` / `--package x` first). */
function runnerPackage(args: Word[]): { name?: string; noInstall: boolean } {
  let noInstall = false;

  for (let i = 0; i < args.length; i++) {
    const t = args[i]!.text;

    if (t === "--no-install" || t === "--no" || t === "--offline") {
      noInstall = true;
    } else if (t === "-p" || t === "--package") {
      return { name: args[i + 1]?.text, noInstall };
    } else if (t.startsWith("--package=")) {
      return { name: t.slice("--package=".length), noInstall };
    } else if (t === "--") {
      return { name: args[i + 1]?.text, noInstall };
    } else if (!t.startsWith("-")) {
      return { name: t, noInstall };
    }
  }

  return { noInstall };
}

/** A package spec without its version: `vitest@1.2` → `vitest`, `@scope/x@2` → `@scope/x`. */
function bareName(spec: string): string {
  const at = spec.indexOf("@", 1);

  return at > 0 ? spec.slice(0, at) : spec;
}

/** The program a package runs by default: `@scope/cli` → `cli`. */
function binName(spec: string): string {
  return bareName(spec).split("/").pop() ?? spec;
}

/** Whether `curl` writes what it fetches to a file. */
function curlToFile(args: Word[], seg: Segment): boolean {
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!.text;

    if (t === "-o" || t === "--output") {
      return args[i + 1]?.text !== "-";
    }

    if (/^(-O|--remote-name|--remote-name-all|--output-dir)$/.test(t) || /^--output=/.test(t)) {
      return true;
    }

    // `-fsSLo file`, `-sSLO`: short options in one word.
    if (/^-[a-zA-Z]+$/.test(t) && /[oO]/.test(t)) {
      return !(t.endsWith("o") && args[i + 1]?.text === "-");
    }

    // PowerShell 5.1: `curl` is Invoke-WebRequest.
    if (/^-outf/i.test(t)) {
      return true;
    }
  }

  return seg.toFile === true;
}

/** Whether `wget` writes what it fetches to a file (it does unless told to print it or only check). */
function wgetToFile(args: Word[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!.text;

    if (t === "--spider" || t === "-O-" || /^-\w*O-$/.test(t) || t === "--output-document=-") {
      return false;
    }

    if ((t === "-O" || t === "--output-document" || /^-\w*O$/.test(t)) && args[i + 1]?.text === "-") {
      return false;
    }
  }

  return true;
}

/** The address a download command names, for the approval box. */
function addressOf(args: Word[]): string[] {
  // A full address first: `curl -o x.sh https://…` names a file that looks like a host.
  const url = args.find((a) => URL_RE.test(a.text)) ?? args.find((a) => /^[\w.-]+\.[a-z]{2,}\//i.test(a.text));

  return url
    ? [url.text]
    : args
        .filter((a) => !a.text.startsWith("-"))
        .map((a) => a.text)
        .slice(0, 1);
}

function call(kind: InstallKind, command: string, rest: Word[]): InstallCall {
  return { kind, command, args: rest.map((w) => w.text) };
}

/** What one command (its words, wrappers like `sudo` already skipped) installs or fetches. */
export function installOf(words: Word[], seg: Segment, opts: InstallOptions, depth: number): InstallCall[] {
  const verb = words[0]!.text;
  let key    = verbKey(verb);
  let args   = words.slice(1);

  // `python -m pip install x`, `py -3 -m pip install x`.
  if (/^(python[0-9.]*|py)$/.test(key)) {
    const m = args.findIndex((a) => a.text === "-m");

    if (m < 0 || !args[m + 1]) {
      return [];
    }

    key  = verbKey(args[m + 1]!.text);
    args = args.slice(m + 2);
  }

  // `pip3`, `pip3.12`, `gem2.7` are the same tools.
  const base = key.replace(/[0-9.]+$/, "");
  const name = MANAGERS[key] || RUNNERS[key] || CLONES[key] ? key : base;

  if (SHELLS[key]) {
    const flag = SHELLS[key]!;
    const i    = args.findIndex((a) => flag.test(a.text));

    const inner =
      i >= 0
        ? args
            .slice(i + 1)
            .map((a) => a.text)
            .join(" ")
        : undefined;

    return inner ? findInstalls(inner, opts, depth + 1) : [];
  }

  const runner = RUNNERS[name] && matchRunner(name, args);

  if (runner) {
    const { name: spec, noInstall } = runnerPackage(runner.rest);

    if (!spec || noInstall || (RUNNERS[name]!.local && opts.localBin?.(binName(spec)))) {
      return [];
    }

    return [call("run-package", [name, ...runner.path].join(" "), runner.rest)];
  }

  // `yarn` on its own installs what package.json lists.
  if (name === "yarn" && !positional(args).length) {
    return [call("package", "yarn", args)];
  }

  if (MANAGERS[name]) {
    const hit = matchPath(args, MANAGERS[name]!.paths);

    if (hit) {
      return [call(MANAGERS[name]!.kind, [name, ...hit.path].join(" "), hit.rest)];
    }
  }

  // Arch: `pacman -S x`, `-Syu`; also its helpers.
  if (["pacman", "yay", "paru"].includes(name)) {
    const i = args.findIndex((a) => /^-S[a-z]*$/i.test(a.text) && !/^-S[a-z]*[sigl]/.test(a.text));

    return i >= 0 ? [call("package", `${name} ${args[i]!.text}`, args.slice(i + 1))] : [];
  }

  if (CLONES[name]) {
    const hit = matchPath(args, CLONES[name]!);

    if (hit) {
      return [call("clone", [name, ...hit.path].join(" "), hit.rest)];
    }
  }

  if (PS_INSTALLS.has(key)) {
    return [call("package", verb, args)];
  }

  if (EDITORS.has(key)) {
    const i = args.findIndex((a) => a.text === "--install-extension");

    return i >= 0 ? [call("extension", `${key} --install-extension`, args.slice(i + 1))] : [];
  }

  if (key === "curl" && curlToFile(args, seg)) {
    return [{ kind: "download", command: "curl", args: addressOf(args) }];
  }

  if (key === "wget" && wgetToFile(args)) {
    return [{ kind: "download", command: "wget", args: addressOf(args) }];
  }

  if (["iwr", "invoke-webrequest", "irm", "invoke-restmethod", "wget"].includes(key)) {
    if (args.some((a) => /^-outf/i.test(a.text)) || seg.toFile) {
      return [{ kind: "download", command: verb, args: addressOf(args) }];
    }
  }

  if (ALWAYS_DOWNLOAD.has(key)) {
    return [{ kind: "download", command: verb, args: addressOf(args) }];
  }

  // Windows tools that can fetch files: `certutil -urlcache -f URL out`, `bitsadmin /transfer`.
  if (key === "certutil" && args.some((a) => /^[-/]urlcache$/i.test(a.text))) {
    return [{ kind: "download", command: "certutil -urlcache", args: addressOf(args) }];
  }

  if (key === "bitsadmin" && args.some((a) => /^[-/](transfer|addfile)$/i.test(a.text))) {
    return [{ kind: "download", command: "bitsadmin", args: addressOf(args) }];
  }

  return [];
}

function matchRunner(name: string, args: Word[]): { path: Path; rest: Word[] } | undefined {
  const paths = RUNNERS[name]!.paths;

  if (paths.length === 1 && paths[0]!.length === 0) {
    return { path: [], rest: args };
  }

  return matchPath(args, paths);
}

/**
 * Download-and-run findings in a command line (`curl … | sh`): the same rules the security scan
 * applies to skills and tools.
 */
export function downloadRunFindings(command: string): Finding[] {
  return scanText("command.sh", command).filter((f) => f.group === "download-run" && f.severity === "high");
}

/** Every install, download or clone in `command`. */
export function findInstalls(command: string, opts: InstallOptions = {}, depth = 0): InstallCall[] {
  const out: InstallCall[] = [];

  if (depth > 3 || command.length > 100_000) {
    return out;
  }

  for (const seg of shellSegments(command)) {
    const words = seg.words.slice(commandStart(seg.words));

    if (words.length) {
      out.push(...installOf(words, seg, opts, depth));
    }
  }

  if (depth === 0) {
    for (const f of downloadRunFindings(command)) {
      const url = URL_RE.exec(command)?.[0];

      out.push({ kind: "download-run", command: f.why, args: url ? [url] : [] });
    }
  }

  return out;
}

/**
 * Whether `name` is a program installed in the project's node_modules, in `cwd` or a folder above
 * it, as `npx` looks for it.
 */
export function nodeBinIn(cwd: string): (name: string) => boolean {
  return (name) => {
    for (let dir = cwd; ; dir = dirname(dir)) {
      for (const file of [name, `${name}.cmd`]) {
        if (existsSync(join(dir, "node_modules", ".bin", file))) {
          return true;
        }
      }

      if (dirname(dir) === dir) {
        return false;
      }
    }
  };
}

/** One install as the approval box shows it: `npm install left-pad`, `curl https://x/y.sh`. */
export function installLabel(c: InstallCall): string {
  const args = c.args.join(" ");
  const text = c.kind === "download-run" ? `${c.command}${args ? ` (${args})` : ""}` : `${c.command} ${args}`.trim();

  return text.length > 120 ? `${text.slice(0, 119)}…` : text;
}

/** What a command installs, in one line: the first two, and how many more. */
export function installSummary(calls: InstallCall[]): string {
  const labels = [...new Set(calls.map(installLabel))];
  const more   = labels.length > 2 ? ` (+${labels.length - 2} more)` : "";

  return labels.slice(0, 2).join("; ") + more;
}
