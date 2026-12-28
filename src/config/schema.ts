import { z } from "zod";
import { AGENT_ROLES, PERMISSION_MODES, WORKSPACE_MODES, type WorkspaceSpec } from "../core/types";
import { COMPACT_AT, PRUNE_AT } from "../core/tokens";
import { REVIEW_LEVELS, SCAN_LEVELS, SECURITY_DEFAULTS } from "./security";

export const PermissionModeSchema = z.enum(PERMISSION_MODES);

/** A workspace written as `shared`, `worktree` or `path:<dir>` (anything else stays as given). */
export function parseWorkspace(w: string): WorkspaceSpec {
  return w.startsWith("path:") ? { mode: "path", path: w.slice(5) } : { mode: w as WorkspaceSpec["mode"] };
}

const WorkspaceSchema = z
  .union([
    z.enum(["shared", "worktree"]),
    z.string().regex(/^path:.+/),
    z.object({ mode: z.enum(WORKSPACE_MODES), path: z.string().optional() }),
  ])
  .transform((w) => (typeof w === "object" ? w : parseWorkspace(w)));

/** "a, b" as ["a", "b"]: the comma-separated list form Claude Code files use. */
export function commaList(v: string): string[] {
  return v
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
}

/** A list written as YAML list or as "a, b" (Claude Code style). */
const listOf = (item: z.ZodString) => z.preprocess((v) => (typeof v === "string" ? commaList(v) : v), z.array(item));

const ToolsSchema = z.preprocess(

  // `tools: [read, grep]` is an allowlist (Claude Code / OpenCode style); `{ allow, deny }` is the long form.
  (v) =>
    Array.isArray(v) || typeof v === "string"
      ? {
          allow: typeof v === "string" ? commaList(v) : v,
        }
      : v,
  z.object({ allow: z.array(z.string()).optional(), deny: z.array(z.string()).optional() }),
);

/** Agent, mode and workflow names end up in file paths and git branch names. */
export const SHORT_NAME_RE = /^[A-Za-z0-9_-]{1,40}$/;
export const SHORT_NAME_HINT = "use 1-40 letters, digits, - and _";

export const AgentDefSchema = z.object({
  name:         z.string().regex(SHORT_NAME_RE, SHORT_NAME_HINT),
  description:  z.string().optional(),
  provider:     z.string().optional(),
  model:        z.string().optional(),
  icon:         z.string().optional(),
  systemPrompt: z.string().optional(),
  role:         z.enum(AGENT_ROLES).default("solo"),
  skills:       listOf(z.string()).default([]),
  mcp:          listOf(z.string()).default([]),
  tools:        ToolsSchema.default({}),
  workspace:    WorkspaceSchema.default({ mode: "shared" }),
  permissions:  PermissionModeSchema.optional(),

  /** Mode the agent starts in (see .multifox/modes). */
  mode:     z.string().optional(),
  maxTurns: z.number().int().positive().optional(),

  /** "isolated" = fresh context when used as a subagent; only a summary comes back. */
  context: z.enum(["shared", "isolated"]).optional(),
});

export type AgentDef = z.infer<typeof AgentDefSchema>;

export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

/** A mode: prompt addendum, tool policy, permission level and optionally a model and effort. The prompt is the markdown body. */
export const ModeDefSchema = z.object({
  name:        z.string().regex(SHORT_NAME_RE, SHORT_NAME_HINT),
  icon:        z.string().optional(),
  description: z.string().default(""),

  /** `allow` limits the agent to these tools (names or categories); `deny` removes tools. */
  tools: z.object({ allow: z.array(z.string()).optional(), deny: z.array(z.string()).optional() }).default({}),

  /** Regex: file edits are only allowed on paths that match (e.g. `\.mdx?$`). */
  editFiles:   z.string().optional(),
  permissions: PermissionModeSchema.optional(),

  /** Alias, `provider/model` or a model of the agent's provider. */
  model:  z.string().optional(),
  effort: z.enum(EFFORT_LEVELS).optional(),

  /** Suggested next mode. */
  exitTo: z.string().optional(),
  prompt: z.string().default(""),
});

export type ModeDef = z.infer<typeof ModeDefSchema>;

export const ProviderDefSchema = z.object({
  /** Adapter type. "openai-compat" is the BYOM adapter. */
  type:    z.enum(["claude", "copilot", "openai-compat", "mock"]),
  baseURL: z.string().optional(),

  /** Literal key or reference like ${env:OPENAI_API_KEY}. */
  apiKey:       z.string().optional(),
  defaultModel: z.string().optional(),
  models:       z.array(z.string()).optional(),
  headers:      z.record(z.string(), z.string()).optional(),

  /** Accept a plain http:// baseURL on another machine (the key travels unencrypted). Set by --allow-http. */
  allowHttp: z.boolean().optional(),

  /** Extra adapter options (e.g. Copilot cliPath, Azure apiVersion). */
  options: z.record(z.string(), z.unknown()).optional(),
});

export type ProviderDef = z.infer<typeof ProviderDefSchema>;

export const McpServerSchema = z.union([
  z.object({
    type:     z.literal("stdio").optional(),
    command:  z.string(),
    args:     z.array(z.string()).optional(),
    env:      z.record(z.string(), z.string()).optional(),
    disabled: z.boolean().optional(),
  }),
  z.object({
    type:     z.enum(["http", "sse"]),
    url:      z.string(),
    headers:  z.record(z.string(), z.string()).optional(),
    disabled: z.boolean().optional(),
  }),
]);

export type McpServerDef = z.infer<typeof McpServerSchema>;

export const ConfigSchema = z.object({
  defaultProvider: z.string().default("claude"),
  defaultModel:    z.string().optional(),
  defaultAgent:    z.string().optional(),
  permissions:     PermissionModeSchema.default("ask"),
  icons:           z.enum(["auto", "emoji", "ascii"]).default("auto"),

  /** Click, double click and wheel in the TUI (needs a terminal with SGR mouse reporting). */
  mouse: z.boolean().default(true),
  theme: z.string().default("fox"),

  /** What the session window shows besides the answer. Change with /thinking or Ctrl+O. */
  display: z
    .object({
      /** Model thinking: a one-line "thinking…" (collapsed), the full text (expanded), or nothing (hidden). */
      thinking: z.enum(["collapsed", "expanded", "hidden"]).default("collapsed"),

      /** Provider progress notes: retries, compaction, subagents. Warnings always show. */
      progress: z.boolean().default(true),
    })
    .default({ thinking: "collapsed", progress: true }),

  /** Short names for models, e.g. `fast: claude/haiku`. Used by /model, --model and /new --model. */
  aliases: z.record(z.string(), z.string()).default({}),

  /** Metadata overrides for models the catalog does not know, keyed by `provider/model`. */
  modelInfo: z
    .record(
      z.string(),
      z.object({
        context: z.number().int().positive().optional(),

        /** USD per million tokens. */
        priceIn:   z.number().nonnegative().optional(),
        priceOut:  z.number().nonnegative().optional(),
        tools:     z.boolean().optional(),
        reasoning: z.boolean().optional(),
      }),
    )
    .default({}),

  /** Prompts offered to the user to save tokens. */
  nudges: z
    .object({
      /** "Start a fresh chat?" when a prompt has little to do with the conversation. */
      topicShift: z.boolean().default(true),

      /** "Carry a summary only?" when the mode changes (plan → build). */
      phaseHandoff: z.boolean().default(true),
    })
    .default({ topicShift: true, phaseHandoff: true }),
  limits: z
    .object({
      maxConcurrentAgents: z.number().int().positive().default(8),
      maxDelegationDepth:  z.number().int().min(0).default(2),
      lockTtlSeconds:      z.number().int().positive().default(600),
      maxTurns:            z.number().int().positive().default(50),

      /** Share of the context window (0..1) at which MultiFox-run providers summarize older turns; 0 turns it off. */
      compactAt: z.number().min(0).max(1).default(COMPACT_AT),

      /** Share of the window (0..1) at which MultiFox-run providers clear old tool output (file reads, searches, command output); 0 turns it off. */
      pruneAt: z.number().min(0).max(1).default(PRUNE_AT),

      /** Share of the model's window a helper may use (0..1); compaction and pruning count against this smaller budget. 0 or 1 = no budget. Only for OpenAI-compatible providers, which MultiFox runs itself. */
      helperContextShare: z.number().min(0).max(1).default(0.5),
    })
    .default({
      maxConcurrentAgents: 8,
      maxDelegationDepth:  2,
      lockTtlSeconds:      600,
      maxTurns:            50,
      compactAt:           COMPACT_AT,
      pruneAt:             PRUNE_AT,
      helperContextShare:  0.5,
    }),
  cleanup: z
    .object({
      /**
       * Days to keep tool output cleared from agents' contexts and long helper answers after they were
       * last touched; older ones are deleted at startup. Transcripts are always kept. 0 = never delete.
       */
      keepDays: z.number().min(0).default(30),
    })
    .default({ keepDays: 30 }),
  bash: z
    .object({
      shell:     z.string().optional(),
      timeoutMs: z.number().default(120000),

      /** Pass API keys/tokens from the environment to agent shell commands (off by default). */
      passSecrets: z.boolean().default(false),
      env: z
        .object({
          /**
           * More environment variables (names, or `PREFIX*`) for agent shells, custom tools, workflow
           * steps and MCP servers, on top of the built-in allowlist (PATH, HOME, TEMP, locale, proxies…).
           * E.g. `SSH_AUTH_SOCK` to let agents use your SSH agent.
           */
          allow: z.array(z.string()).default([]),
        })
        .default({ allow: [] }),
    })
    .default({ timeoutMs: 120000, passSecrets: false, env: { allow: [] } }),

  /**
   * More working folders for every agent, besides its own working directory (e.g. the backend and
   * frontend of one product kept in separate repos). Absolute, `~/…`, or relative to the project.
   * Agents may read and change files there like in their own folder; anything outside still asks.
   */
  additionalDirectories: z.array(z.string()).default([]),
  web: z
    .object({
      /** Hosts (and their subdomains) that web tools (WebFetch, Copilot URL access) may reach without asking. */
      allowDomains: z.array(z.string()).default([]),
    })
    .default({ allowDomains: [] }),
  den: z
    .object({
      /** Providers whose live quota probe is on (reads the provider CLI's login, read-only). */
      liveQuota: z.array(z.string()).default([]),

      /** Re-check providers every few minutes while the Den is open. */
      autoRefresh: z.boolean().default(true),
    })
    .default({ liveQuota: [], autoRefresh: true }),
  rail: z
    .object({
      /** Minutes a finished agent may sit idle before it moves to the archived section (0 = never). */
      autoArchiveMinutes: z.number().min(0).default(30),
    })
    .default({ autoArchiveMinutes: 30 }),
  sandbox: z
    .object({
      /** Run agents inside a sandbox (one per project). CLI --sandbox / --no-sandbox. */
      enabled: z.boolean().default(false),

      /** Never run agents unsandboxed: they refuse to start when the sandbox is unavailable. Global config only. */
      required: z.boolean().default(false),

      /**
       * sbx (Docker Sandboxes microVM, the default) or docker (a plain container: weaker isolation,
       * only when set here). There is no fallback between them. The old value "auto" reads as sbx.
       */
      backend: z.preprocess((v) => (v === "auto" ? "sbx" : v), z.enum(["sbx", "docker"]).default("sbx")),

      /** Container image with the tools preinstalled, instead of the default kit (sbx) or image (docker). */
      template: z.string().nullable().default(null),
      network: z
        .object({
          /** Hosts this project's sandbox may reach on top of the global sbx policy (docker: the default allowlist). */
          allow: z.array(z.string()).default([]),

          /** Hosts this project's sandbox may not reach. */
          deny: z.array(z.string()).default([]),
        })
        .default({ allow: [], deny: [] }),
      docker: z
        .object({
          /**
           * allowlist: no route out except a proxy container that lets through only the default
           * hosts and network.allow. open: Docker's default network, any host.
           */
          network: z.enum(["allowlist", "open"]).default("allowlist"),
        })
        .default({ network: "allowlist" }),

      /** Host environment variables passed into the sandbox (visible to agents there). */
      env: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "an environment variable name")).default([]),

      /** What happens to the sandbox when MultiFox closes: stop it, remove it, or keep it running. */
      onExit: z.enum(["stop", "remove", "keep"]).default("stop"),
    })
    .default({
      enabled:  false,
      required: false,
      backend:  "sbx",
      template: null,
      network:  { allow: [], deny: [] },
      docker:   { network: "allowlist" },
      env:      [],
      onExit:   "stop",
    }),

  /**
   * Protections that are on by default. Read only from the global config (~/.multifox/config.yaml)
   * or a one-run CLI flag: a project, agent, mode or workflow can't turn anything off, and --yolo
   * changes none of them. Outside deletes are always asked.
   */
  security: z
    .object({
      /** Malware scan of tools, skills, plugins and MCP servers: block flagged items, warn only, or off. */
      scan: z.enum(SCAN_LEVELS).default(SECURITY_DEFAULTS.scan),

      /** A model explains flagged items (all: every item with a finding). It never clears a flag. */
      modelReview: z.enum(REVIEW_LEVELS).default(SECURITY_DEFAULTS.modelReview),

      /** Ask before every install, download and clone, in every mode. CLI --no-install-approval. */
      askInstalls: z.boolean().default(SECURITY_DEFAULTS.askInstalls),

      /** Ask before every address without https and every option that turns certificate checks off. */
      askInsecureUrls: z.boolean().default(SECURITY_DEFAULTS.askInsecureUrls),

      /** Check the npm package of an npx MCP server before it first starts. */
      npmPackageScan: z.boolean().default(SECURITY_DEFAULTS.npmPackageScan),

      /** Flagged items Claude Code or Copilot load by themselves: stop the agent, warn, or not scanned. */
      providerItems: z.enum(SCAN_LEVELS).default(SECURITY_DEFAULTS.providerItems),

      /** List the files an outside delete would remove in the approval box (it is asked either way). */
      listDeletes: z.boolean().default(SECURITY_DEFAULTS.listDeletes),
    })
    .default({ ...SECURITY_DEFAULTS }),
});

export type Config = z.infer<typeof ConfigSchema>;
export type SandboxConfig = Config["sandbox"];

export const SkillFrontmatterSchema = z.object({
  name:        z.string(),
  description: z.string().default(""),
});

export interface SkillDef {
  name: string;
  description: string;
  body: string;
  dir: string;
  scope: "global" | "project" | "builtin";
}
