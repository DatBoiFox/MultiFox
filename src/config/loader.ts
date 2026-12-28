import { watch, type FSWatcher } from "node:fs";
import { EventEmitter } from "node:events";
import { ConfigSchema, type Config } from "./schema";
import { resolvePaths, type MultiFoxPaths } from "./paths";
import { deepMerge, isSafeKey, readYaml, ensureDir, existsSync, readText, writeText } from "../registry/fs-utils";
import { join } from "node:path";
import YAML from "yaml";
import { zodIssues } from "../registry/frontmatter";
import { hasTrustFiles, isTrusted, preservingTrust, trustProject } from "./trust";

export interface LoadedConfig {
  config: Config;
  paths: MultiFoxPaths;

  /** Config that was left out, for the caller to show. */
  problems?: string[];
}

/**
 * Project config keys that apply before the project is trusted (an allowlist, so new keys default
 * to needing trust). The default provider, model and aliases are left out: they decide which
 * provider (and whose paid key) gets the user's prompts and code.
 */
const UNTRUSTED_PROJECT_KEYS = new Set(["icons", "mouse", "theme", "modelInfo", "nudges", "limits", "rail"]);

/** Limits an untrusted project may lower but never raise (more agents, deeper delegation, longer runs). */
const CAPPED_LIMITS = ["maxConcurrentAgents", "maxDelegationDepth", "maxTurns"] as const;

function capUntrustedLimits(projectRaw: Record<string, unknown>, globalRaw: unknown): void {
  const limits = projectRaw.limits;

  if (!limits || typeof limits !== "object") {
    return;
  }

  const base = ConfigSchema.safeParse(deepMerge({}, globalRaw as Record<string, unknown>));
  const own  = { ...(limits as Record<string, unknown>) };

  for (const k of CAPPED_LIMITS) {
    const v   = own[k];
    const max = base.success ? base.data.limits[k] : undefined;

    if (typeof v === "number" && (max === undefined || v > max)) {
      delete own[k];
    }
  }

  projectRaw.limits = own;
}

/**
 * The project's `sandbox` block, cut to what it may set. `required` is global only. Until the
 * project is trusted it may only make things stricter: turn the sandbox on and deny hosts, never
 * turn it off, allow hosts, pass env or pick an image.
 */
export function projectSandbox(
  raw: unknown,
  trusted: boolean,
  globalRaw: unknown = {},
): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }

  const { required: _global, ...own } = raw as Record<string, unknown>;

  const denyOf = (v: unknown): unknown[] => {
    const d = (v as { network?: { deny?: unknown } } | undefined)?.network?.deny;

    return Array.isArray(d) ? d : [];
  };

  // Deny lists add up: a project never drops a host the global config denies.
  const deny                         = [...new Set([...denyOf((globalRaw as { sandbox?: unknown })?.sandbox), ...denyOf(own)])];
  const network                      = { ...(trusted && isObject(own.network) ? own.network : {}), ...(deny.length ? { deny } : {}) };
  const out: Record<string, unknown> = trusted ? { ...own } : {};

  if (!trusted && own.enabled === true) {
    out.enabled = true;
  }

  if (Object.keys(network).length) {
    out.network = network;
  } else {
    delete out.network;
  }

  return out;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Said when a project config has a `security:` block. */
export const SECURITY_PROJECT_PROBLEM =
  "Project config: `security` is ignored; security settings apply only from ~/.multifox/config.yaml (or a one-run CLI flag)";

/** Merge order: built-in defaults <- global <- project <- CLI overrides. */
export function loadConfig(cwd = process.cwd(), overrides: Partial<Config> = {}): LoadedConfig {
  const paths     = resolvePaths(cwd);
  const globalRaw = readYaml(paths.global.config) ?? {};

  paths.trusted = isTrusted(paths);

  const fileRaw = readYaml<Record<string, unknown>>(paths.project.config) ?? {};

  // Until the project is trusted only display and housekeeping settings apply. Everything else
  // (permissions, bash, web, den probes that read credentials, the default agent, keys added
  // later) could widen what agents do or what MultiFox reads, so it waits for trust.
  const projectRaw = paths.trusted
    ? { ...fileRaw }
    : Object.fromEntries(Object.entries(fileRaw).filter(([k]) => UNTRUSTED_PROJECT_KEYS.has(k)));

  if (!paths.trusted) {
    capUntrustedLimits(projectRaw, globalRaw);
  }

  const sandbox = projectSandbox(fileRaw.sandbox, !!paths.trusted, globalRaw);

  if (sandbox) {
    projectRaw.sandbox = sandbox;
  } else {
    delete projectRaw.sandbox;
  }

  const problems: string[] = [];

  // Security settings are the user's own: a project (trusted or not) can't turn a protection off.
  if ("security" in fileRaw) {
    delete projectRaw.security;
    problems.push(SECURITY_PROJECT_PROBLEM);
  }

  const merged = deepMerge(deepMerge(deepMerge({}, globalRaw), projectRaw), overrides);
  let parsed   = ConfigSchema.safeParse(merged);

  // A bad value in an untrusted project's config: that config is left out instead of failing.
  if (!parsed.success && !paths.trusted) {
    const without = ConfigSchema.safeParse(deepMerge(deepMerge({}, globalRaw), overrides));

    if (without.success) {
      problems.push(`Project config ignored (${zodIssues(parsed.error.issues, "config")})`);
      parsed = without;
    }
  }

  if (!parsed.success) {
    throw new Error(`Invalid MultiFox config: ${zodIssues(parsed.error.issues, "config")}`);
  }

  return { config: parsed.data, paths, ...(problems.length ? { problems } : {}) };
}

export function setConfigValue(
  paths: MultiFoxPaths,
  key: string,
  value: unknown,
  scope: "global" | "project" = "project",
): void {
  const file  = scope === "global" ? paths.global.config : paths.project.config;
  const parts = key.split(".");

  if (parts.some((p) => !p || !isSafeKey(p))) {
    throw new Error(`Invalid config key '${key}'`);
  }

  if (parts[0] === "security" && scope !== "global") {
    throw new Error("Security settings are global only: save them with --global (~/.multifox/config.yaml)");
  }

  // Edited as a YAML document, so the user's comments and layout stay.
  const doc = YAML.parseDocument(readText(file) ?? "");

  if (doc.errors.length) {
    throw new Error(`${file} is not valid YAML (${doc.errors[0]!.message.split("\n")[0]}): fix it first`);
  }

  for (let i = 1; i < parts.length; i++) {
    const at = doc.getIn(parts.slice(0, i));

    if (at !== undefined && !YAML.isMap(at)) {
      doc.setIn(parts.slice(0, i), doc.createNode({}));
    }
  }

  if (value === undefined) {
    doc.deleteIn(parts);
  } else {
    doc.setIn(parts, value);
  }

  // Checked before it is written: a bad value saved would stop every command, the fix included.
  const parsed = ConfigSchema.safeParse(doc.toJS() ?? {});

  if (!parsed.success) {
    throw new Error(`Not saved: ${zodIssues(parsed.error.issues, "config")}`);
  }

  const write = () => {
    writeText(file, doc.toString());
  };

  if (scope === "project") {
    preservingTrust(paths, write);
  } else {
    write();
  }
}

/** Emits "change" when any config file in either scope changes (debounced). */
/**
 * A file event the config watcher skips: MultiFox's own state, worktrees and logs (the folder
 * itself too: on Windows writing inside `state` also reports a bare `state`), and temp files.
 * Without this, writing state wakes the watcher, whose reload scans again and writes state.
 */
export function ignoredChange(file: string): boolean {
  return /^(state|worktrees|logs)([\\/]|$)|state\.json$|\.tmp$/.test(file);
}

export class ConfigWatcher extends EventEmitter {
  private watchers: FSWatcher[] = [];
  private timer?: NodeJS.Timeout;

  constructor(paths: MultiFoxPaths) {
    super();

    for (const dir of [paths.global.root, paths.project.root]) {
      if (!existsSync(dir)) {
        continue;
      }

      try {
        this.watchers.push(
          watch(dir, { recursive: true }, (_e, file) => {
            if (file && ignoredChange(String(file))) {
              return;
            }

            clearTimeout(this.timer);
            this.timer = setTimeout(() => this.emit("change"), 250);
          }),
        );
      } catch {
        // recursive watch unsupported: hot reload is a convenience only
      }
    }
  }

  close(): void {
    clearTimeout(this.timer);

    for (const w of this.watchers) {
      w.close();
    }
  }
}

const PROJECT_CONFIG_TEMPLATE = `# MultiFox project config (overrides ~/.multifox/config.yaml)
# defaultProvider: claude        # claude | copilot | <byom provider name>
# defaultModel: claude-sonnet-5-5
# permissions: ask               # ask | auto-edits | yolo
# icons: auto                    # auto | emoji | ascii
# mouse: true                    # click tabs, rows and buttons; Shift+drag still selects text
# limits:
#   maxConcurrentAgents: 8
#   maxDelegationDepth: 2
#   lockTtlSeconds: 600
`;

const EXAMPLE_AGENT = `# Example agent definition. Copy and edit; file name = agent name.
name: example
description: Example helper agent
provider: claude                 # claude | copilot | openai | ollama | <your BYOM provider>
# model: claude-sonnet-5-5
role: helper                     # lead | helper | solo
icon: coder                      # lead | helper | scout | coder | reviewer | tester | writer | ...
systemPrompt: |
  You are a careful coding agent.
skills: []
mcp: []                          # [] or * = every enabled MCP server | [a, b] = only those | [none] = no MCP
tools:
  deny: []
workspace: shared                # shared | worktree | path:<dir>
`;

/** Scaffold .multifox/ in the project root and the global home. Idempotent. */
export function initProject(cwd = process.cwd()): { created: string[]; paths: MultiFoxPaths } {
  // init always targets cwd, even if a parent directory already has a .multifox/.
  const target            = resolvePaths(cwd, { exactRoot: true });
  const created: string[] = [];

  // Files that came with the repository (.claude settings, .mcp.json, workspaces.json, a cloned
  // .multifox/) are not the user's own, so init does not trust them.
  const cameWithRepo = hasTrustFiles(target);

  const mk = (dir: string) => {
    if (!existsSync(dir)) {
      ensureDir(dir);
      created.push(dir);
    }
  };

  const file = (path: string, content: string) => {
    if (!existsSync(path)) {
      writeText(path, content);
      created.push(path);
    }
  };

  for (const scope of [target.global, target.project]) {
    mk(scope.root);
    mk(scope.agents);
    mk(scope.skills);
  }

  mk(target.global.logs);
  mk(target.project.state);
  file(target.project.config, PROJECT_CONFIG_TEMPLATE);

  file(
    target.global.config,
    PROJECT_CONFIG_TEMPLATE.replace("project config (overrides ~/.multifox/config.yaml)", "global config"),
  );

  file(target.project.mcp, JSON.stringify({ mcpServers: {} }, null, 2) + "\n");
  file(join(target.project.agents, "example.yaml.sample"), EXAMPLE_AGENT);
  file(join(target.project.root, ".gitignore"), "state/\nworktrees/\nruns/\nproviders.yaml\n");

  // Same entries in the repo's own .gitignore, when it is a git repo.
  const repoIgnore = join(target.projectRoot, ".gitignore");

  if (existsSync(join(target.projectRoot, ".git"))) {
    const text    = readText(repoIgnore) ?? "";
    const want    = [".multifox/state/", ".multifox/worktrees/", ".multifox/runs/", ".multifox/providers.yaml"];
    const lines   = new Set(text.split(/\r?\n/).map((l) => l.trim()));
    const missing = lines.has(".multifox/") || lines.has(".multifox") ? [] : want.filter((w) => !lines.has(w));

    if (missing.length) {
      writeText(repoIgnore, `${text}${text && !text.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`);
    }
  }

  // init created .multifox/ just now, so its contents are the user's own. A project that already had
  // files trust covers stays untrusted until the user reviews them.
  if (created.includes(target.project.root) && !cameWithRepo) {
    trustProject(target);
  }

  return { created, paths: target };
}
