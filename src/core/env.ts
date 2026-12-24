/**
 * Environments for the processes MultiFox starts (agent shells, custom tools, workflow shell steps,
 * the Claude Code and Copilot runtimes, stdio MCP servers).
 *
 * The environment is an allowlist: only variables a shell or a toolchain needs to work (paths, the
 * home and temp folders, locale, terminal, proxy and certificate settings, toolchain homes) are
 * passed. Anything else (an SSH agent socket, cloud credentials, tokens) stays behind unless the user
 * names it in `bash.env.allow`, or turns on `bash.passSecrets` to hand the whole environment through.
 * Names that look like credentials are dropped even when an allowlist pattern matches them.
 */

/** Names that look like credentials. */
const SECRET_NAME =
  /(_API_KEY|_TOKEN|_SECRET|_PASSWORD|_CREDENTIALS?)$|^(ANTHROPIC_|OPENAI_|AZURE_OPENAI_|COPILOT_|GH_TOKEN$|GITHUB_TOKEN$|AWS_SECRET|AWS_SESSION)/i;

export function isSecretName(name: string): boolean {
  return SECRET_NAME.test(name);
}

/** Variables passed by name (compared case-insensitively, as Windows does). */
const SAFE_NAMES = new Set(
  [
    // paths, users, shells
    "PATH",
    "PATHEXT",
    "HOME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "USER",
    "USERNAME",
    "LOGNAME",
    "USERDOMAIN",
    "COMPUTERNAME",
    "HOSTNAME",
    "SHELL",
    "COMSPEC",
    "SYSTEMROOT",
    "SYSTEMDRIVE",
    "WINDIR",
    "OS",
    "PWD",
    "OLDPWD",
    "SHLVL",
    "TEMP",
    "TMP",
    "TMPDIR",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "PROGRAMW6432",
    "COMMONPROGRAMFILES",
    "COMMONPROGRAMFILES(X86)",
    "COMMONPROGRAMW6432",
    "ALLUSERSPROFILE",
    "PUBLIC",
    "DRIVERDATA",
    "PSMODULEPATH",
    "NUMBER_OF_PROCESSORS",
    "NODEFAULTCURRENTDIRECTORYINEXEPATH",
    "MANPATH",
    "INFOPATH",

    // locale, terminal, editor
    "LANG",
    "LANGUAGE",
    "TZ",
    "TERM",
    "COLORTERM",
    "TERM_PROGRAM",
    "TERM_PROGRAM_VERSION",
    "NO_COLOR",
    "FORCE_COLOR",
    "EDITOR",
    "VISUAL",
    "PAGER",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "WT_SESSION",
    "WSLENV",
    "WSL_DISTRO_NAME",
    "MSYSTEM",
    "CI",

    // network: proxies and certificates
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "ALL_PROXY",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "REQUESTS_CA_BUNDLE",

    // toolchains
    "NODE_OPTIONS",
    "NODE_PATH",
    "NODE_ENV",
    "NVM_DIR",
    "NVM_BIN",
    "PNPM_HOME",
    "BUN_INSTALL",
    "DENO_DIR",
    "GOPATH",
    "GOROOT",
    "GOBIN",
    "PYTHONPATH",
    "PYTHONHOME",
    "VIRTUAL_ENV",
    "CONDA_PREFIX",
    "CONDA_DEFAULT_ENV",
    "DOTNET_ROOT",
    "ANDROID_SDK_ROOT",
  ].map((n) => n.toUpperCase()),
);

/** Families of variables that configure locale, desktop folders, git, the CPU or a toolchain's home. */
const SAFE_PATTERNS = [
  /^LC_/i,
  /^XDG_/i,
  /^PROCESSOR_/i,

  // Not GIT_CONFIG_COUNT / KEY_n / VALUE_n: CI sets tokens through them (http.extraHeader).
  /^GIT_(AUTHOR|COMMITTER|CONFIG_(GLOBAL|SYSTEM|NOSYSTEM)$|EDITOR|PAGER|SSH_COMMAND$|EXEC_PATH$)/i,
  /_HOME$/i,
];

function inAllowList(name: string, allow: string[]): boolean {
  const upper = name.toUpperCase();

  return allow.some((a) => {
    const want = a.toUpperCase();

    return want.endsWith("*") ? upper.startsWith(want.slice(0, -1)) : upper === want;
  });
}

/**
 * Only the variables the user named in `bash.env.allow` (not the default allowlist): what is worth
 * carrying into the sandbox, whose own environment already has a PATH, a HOME and so on.
 */
export function namedEnv(allow: string[] | undefined, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};

  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && allow?.length && inAllowList(k, allow)) {
      out[k] = v;
    }
  }

  return out;
}

/** A proxy setting with a user and password in it (`http://user:pass@proxy:8080`). */
function carriesCredentials(name: string, value: string): boolean {
  return /PROXY$/i.test(name) && /:\/\/[^/@\s]+@/.test(value);
}

/** Whether a variable passes the default allowlist (before the credential check). */
export function isSafeEnvName(name: string): boolean {
  return SAFE_NAMES.has(name.toUpperCase()) || SAFE_PATTERNS.some((p) => p.test(name));
}

export interface ScrubOptions {
  /** `bash.passSecrets`: hand the whole environment through. */
  passSecrets?: boolean;

  /** `bash.env.allow`: more names (or `PREFIX*` patterns) to pass, e.g. `SSH_AUTH_SOCK`. */
  allow?: string[];

  /** Credentials the process needs for itself (e.g. the Claude runtime's own login). */
  keep?: (name: string) => boolean;

  /** Variables set on top (e.g. an MCP server's own `env:`, a custom tool's arguments). */
  extra?: Record<string, string | undefined>;
}

/** The allowlisted part of the environment, plus what the caller adds. */
export function scrubbedEnv(opts: ScrubOptions = {}, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  const allow                       = opts.allow ?? [];

  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) {
      continue;
    }

    const pass =
      opts.passSecrets ||
      opts.keep?.(k) ||

      // Named by the user: passed even when the name looks like a credential.
      inAllowList(k, allow) ||
      (isSafeEnvName(k) && !isSecretName(k) && !carriesCredentials(k, v));

    if (pass) {
      out[k] = v;
    }
  }

  // Windows: a bare command name never resolves to a program in the current folder (a repo).
  // (With passSecrets the environment is passed as it is; cli.ts sets the same flag at start-up.)
  if (process.platform === "win32" && !opts.passSecrets) {
    out.NoDefaultCurrentDirectoryInExePath = "1";
  }

  for (const [k, v] of Object.entries(opts.extra ?? {})) {
    if (v !== undefined) {
      out[k] = v;
    }
  }

  return out;
}

/** The `bash` config section, as the processes MultiFox starts see it. */
export interface BashSettings {
  shell?: string;
  timeoutMs: number;
  passSecrets?: boolean;
  env?: { allow?: string[] };
}

/** scrubbedEnv options from the `bash` config. */
export function envOptions(
  bash: Pick<BashSettings, "passSecrets" | "env"> | undefined,
): Pick<ScrubOptions, "passSecrets" | "allow"> {
  return { passSecrets: bash?.passSecrets, allow: bash?.env?.allow };
}

/** What the Claude Code runtime needs to sign in (API key, OAuth token, Bedrock or Vertex). */
export function claudeKeeps(env: NodeJS.ProcessEnv = process.env): (name: string) => boolean {
  const bedrock = !!env.CLAUDE_CODE_USE_BEDROCK;
  const vertex  = !!env.CLAUDE_CODE_USE_VERTEX;

  return (name) =>
    /^(ANTHROPIC_|CLAUDE_)/i.test(name) ||
    (bedrock && /^AWS_/i.test(name)) ||
    (vertex && /^(GOOGLE_|CLOUD_ML_|GCLOUD_)/i.test(name));
}

/**
 * The Copilot runtime gets its token from the SDK (COPILOT_GITHUB_TOKEN included, see copilotToken);
 * it keeps only its own settings and the GitHub host, so its shell tool never sees a token.
 */
export const copilotKeeps = (name: string): boolean =>
  /^(COPILOT_|GH_HOST$)/i.test(name) && !/(_TOKEN|_SECRET|_PASSWORD|_KEY)$/i.test(name);
