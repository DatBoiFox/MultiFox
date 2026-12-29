import type { AgentEvent, PermissionMode, PortableTool } from "../core/types";
import type { ListedMcpTool } from "../mcp/client";
import type { McpServerDef, ProviderDef } from "../config/schema";
import type { ToolPolicy } from "./policy";
import type { ProtectedRoots } from "../core/path-guard";
import type { BashSettings } from "../core/env";
import type { ToolHost } from "../sandbox/tool-host";
import type { SandboxAgentHost } from "../sandbox/claude";
import type { SessionContext } from "../core/context-report";
import type { ClaudeSwitches, CopilotSwitches } from "../registry/switches";

export interface ProviderContext {
  agentName: string;
  providerName: string;
  def: ProviderDef;
  model?: string;
  cwd: string;

  /** Config and .git folders agents may not write (see core/path-guard.ts). */
  protectedRoots?: ProtectedRoots;

  /** Whether the project's own config is trusted (gates loading project-level provider settings/hooks). */
  projectTrusted: boolean;
  systemPrompt: string;

  /** MCP servers attached to this agent, secrets already expanded. */
  mcpServers: Record<string, McpServerDef>;

  /** Harness tools (collaboration) injected into every agent. */
  tools: PortableTool[];

  /** Read at every tool call: a mode change takes effect without restarting the session. */
  permissions: PermissionMode;
  toolPolicy: ToolPolicy;

  /** The agent's own deny list, fixed for the session (modes add to toolPolicy.deny on top of it). */
  agentDeny?: string[];

  /** Active mode, for the message a denied call gets. */
  modeName?: string;

  /** Reasoning effort of the active mode (providers that have no such setting ignore it). */
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  maxTurns: number;

  /** Context window of the current model in tokens, when known. */
  contextWindow?(): number | undefined;

  /** Share of the window (0..1) at which the provider compacts its own history; 0 = never. */
  compactAt?: number;

  /** Share of the window (0..1) at which the provider clears old tool output; 0 = never. */
  pruneAt?: number;

  /** Folder of this session on disk; cleared context is kept under it so `recall` can return it. */
  sessionDir?: string;

  /** Cheaper model of the same provider for summaries (the `fast` alias), when there is one. */
  compactModel?: string;
  bash: BashSettings;

  /**
   * Where MultiFox's own tools do their work (file and shell tools, custom tools, stdio MCP servers):
   * on this machine, or inside the project's sandbox. Absent means on this machine.
   */
  toolHost?: ToolHost;

  /**
   * Set when the agent's own runtime runs inside the project's sandbox (Claude Code, the Copilot runtime). Absent means
   * the runtime runs on this machine.
   */
  sandbox?: SandboxAgentHost;

  /** Ask the user (via the TUI) to approve a tool call. */
  requestPermission(toolName: string, input: unknown): Promise<boolean>;

  /** Advisory file-lock check before a write. */
  checkWrite(path: string): { ok: boolean; holder?: string };
  emit(event: AgentEvent): void;

  /** Show a non-fatal note in the agent's transcript (e.g. an MCP server that failed to connect). */
  notice?(text: string): void;

  /** Pass response headers so the Den can show rate limits (only rate-limit headers are kept). */
  recordHeaders?(headers: Headers): void;

  /**
   * Told the tools of each MCP server MultiFox connects to (the capability registry keeps them).
   * Returns a reason when the server must not be used (the security scan flagged a tool).
   */
  onMcpTools?(server: string, def: McpServerDef, tools: ListedMcpTool[]): string | undefined | void;

  /**
   * Items the user turned off in /capabilities, as Claude Code's and Copilot's own options. Read
   * when the provider starts its session.
   */
  switches?: { claude: ClaudeSwitches; copilot: CopilotSwitches };

  /**
   * Why a tool call would use an item the user turned off, or undefined. Asked at every call
   * (gate), so a switch changed while the agent runs applies at once.
   */
  isOff?(toolName: string, input: unknown): string | undefined;
}

export interface ProviderSession {
  /** Run one user turn to completion (resolves when the agent is idle again). */
  send(prompt: string): Promise<void>;
  interrupt(): Promise<void>;
  close(): Promise<void>;

  /** Switch model for subsequent turns, keeping history. */
  setModel?(model: string): Promise<void>;

  /** Summarize older turns to free context; resolves to a report line, or undefined when there was nothing to cut. */
  compact?(): Promise<string | undefined>;

  /** Apply the reasoning effort of a new mode to a running session. */
  setEffort?(effort: ProviderContext["effort"]): Promise<void>;

  /** What fills the context window now, and the state of the MCP servers (/context). */
  contextInfo?(): Promise<SessionContext>;
}

export interface ProviderAdapter {
  type: ProviderDef["type"];
  createSession(ctx: ProviderContext): Promise<ProviderSession>;
  listModels?(def: ProviderDef): Promise<string[]>;

  /** Cheap connectivity/auth check used by `multifox provider test`. */
  test?(def: ProviderDef, model?: string): Promise<string>;
}

const adapters = new Map<string, () => Promise<ProviderAdapter>>();

/** Adapters are registered lazily so unused SDKs are never loaded. */
export function registerAdapter(type: string, load: () => Promise<ProviderAdapter>): void {
  adapters.set(type, load);
}

export async function getAdapter(type: string): Promise<ProviderAdapter> {
  const load = adapters.get(type);

  if (!load) {
    throw new Error(`No adapter for provider type '${type}'. Known: ${[...adapters.keys()].join(", ")}`);
  }

  return load();
}

registerAdapter("mock", async () => (await import("./mock")).mockAdapter);
registerAdapter("openai-compat", async () => (await import("./openai-compat")).openAICompatAdapter);
registerAdapter("claude", async () => (await import("./claude")).claudeAdapter);
registerAdapter("copilot", async () => (await import("./copilot")).copilotAdapter);
