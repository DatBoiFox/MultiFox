import type { ZodRawShape } from "zod";
import type { DeleteList } from "./delete-list";

/** Why a tool call is asked every time, as the approval box shows it. */
export interface ApprovalInfo {
  /** The call reaches outside the working folders: the path or command part that does. */
  outside?: string;

  /** For a delete that reaches outside: what it would remove. */
  deletes?: DeleteList;

  /** The call installs, downloads or clones: what, in one line. */
  install?: string;

  /** The call reaches an address without https, or turns certificate checks off: which, in one line. */
  insecure?: string;

  /** What the security scan found in the command (`curl … | sh`), one line each. */
  warnings?: string[];

  /** The tool (custom, script or MCP) can delete files, as the capability registry found: why. */
  canDelete?: string;
}

/** Lifecycle state of a running agent. */
export type AgentState =
  | "starting"
  | "idle"
  | "thinking"
  | "tool"
  | "waiting" // waiting on a permission prompt or a helper agent
  | "done"
  | "error"
  | "stopped";

export const AGENT_ROLES = ["lead", "helper", "solo"] as const;
export const PERMISSION_MODES = ["ask", "auto-edits", "yolo"] as const;
export const WORKSPACE_MODES = ["shared", "worktree", "path"] as const;
export const TASK_STATUSES = ["open", "claimed", "in_progress", "done", "failed"] as const;

export type AgentRole = (typeof AGENT_ROLES)[number];
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export interface WorkspaceSpec {
  mode: (typeof WORKSPACE_MODES)[number];
  path?: string;
}

/** A resolved, ready-to-run agent definition. */
export interface AgentSpec {
  name: string;

  /** What the agent is for, in a few words (shown in the rail and window header, and told to the agent). */
  purpose?: string;

  /** Provider reference: "claude" | "copilot" | "openai-compat:<name>" | "mock" */
  provider: string;
  model?: string;
  icon?: string;
  systemPrompt?: string;
  role: AgentRole;
  skills: string[];
  mcp: string[];
  tools: { allow?: string[]; deny?: string[] };
  workspace: WorkspaceSpec;
  permissions: PermissionMode;

  /** Mode the agent starts in. */
  mode?: string;
  maxTurns?: number;

  /** As a subagent: "shared" carries the parent's conversation in, "isolated" (default) starts clean. */
  context?: "shared" | "isolated";
}

/** Normalized event stream emitted by every provider adapter. */
export type AgentEvent =
  | { type: "text"; text: string; delta?: boolean }
  | { type: "thinking"; text: string }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; name?: string; output: string; isError?: boolean }
  | { type: "status"; state: AgentState; detail?: string }
  | {
      type: "usage";
      inputTokens: number;
      outputTokens: number;
      costUsd?: number;
      cacheReadTokens?: number;
    }

  /**
   * Size of the conversation the model saw on its latest call (what the context meter shows);
   * `window` when the provider also says how much fits.
   */
  | { type: "context"; tokens: number; window?: number }
  | { type: "error"; message: string }

  /** A provider progress note (a retry, compaction, a subagent); hidden when display.progress is off. */
  | { type: "progress"; text: string }
  | { type: "turn_done"; result?: string };

/** A line in the agent's transcript (what the session window renders). */
export interface TranscriptEntry {
  ts: number;
  kind: "user" | "assistant" | "thinking" | "tool_call" | "tool_result" | "system" | "error" | "message";
  text: string;
  meta?: Record<string, unknown>;
}

export interface Task {
  id: string;
  title: string;
  description?: string;
  owner?: string; // agent id
  createdBy?: string;
  status: (typeof TASK_STATUSES)[number];
  progress: number; // 0..100
  result?: string;
  createdAt: number;
  updatedAt: number;
}

export interface BusMessage {
  id: string;
  ts: number;
  from: string; // agent id or "user"
  to: string; // agent id or "*"
  text: string;
}

export interface FileLock {
  path: string; // normalized absolute path
  owner: string; // agent id
  acquiredAt: number;
  expiresAt: number;
}

/** A tool definition that is portable across all providers. */
export interface PortableTool {
  name: string;
  description: string;
  shape: ZodRawShape;

  // Each tool's arguments have their own shape (checked against `shape` at run time).
  // `signal` ends a running shell command when the user interrupts the turn.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handler: (args: any, signal?: AbortSignal) => Promise<string>;

  /**
   * A user-defined tool (YAML shell or script). Its name says nothing about what it does, so it is
   * always policy-checked as "other", never auto-allowed as a read or an edit (providers/policy.ts).
   */
  custom?: boolean;
}

/** Snapshot the UI renders for each agent. */
export interface AgentSnapshot {
  id: string;
  name: string;

  /** What the agent is for (/new --purpose, /purpose, or its template's description). */
  purpose?: string;
  icon?: string;
  role: AgentRole;
  provider: string;
  model: string;

  /** Active mode and its icon. */
  mode?: string;
  modeIcon?: string;
  state: AgentState;
  detail?: string;
  cwd: string;
  task?: string;
  progress?: number;
  startedAt: number;
  activeMs: number;
  turnStartedAt?: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;

  /** Tokens in the context on the latest model call, and the model's window when known. */
  contextTokens?: number;
  contextWindow?: number;

  /** The window above is a budget smaller than the model's (helpers in a team). */
  contextBudgeted?: boolean;

  /** Share of input tokens served from the prompt cache, 0..100; undefined when the provider reports none. */
  cacheHitPct?: number;
  parentId?: string;
  pendingPermission?: { id: string; toolName: string; input: unknown; always?: string } & ApprovalInfo;
  unread: number;

  /** Git worktree branch, when the agent works in its own worktree. */
  worktree?: string;

  /** User-chosen group (/new --group, /group). */
  group?: string;
  pinned?: boolean;
  archived?: boolean;

  /** Runs inside the project's sandbox. */
  sandboxed?: boolean;

  /** Has no session right now, and why (e.g. "sandbox stopped"). */
  paused?: string;
}
