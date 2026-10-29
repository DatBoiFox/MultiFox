import type { AgentManager } from "../core/agent-manager";

export type ManageKind = "agents" | "skills" | "mcp" | "providers";

/** How the agents rail groups agents. */
export type GroupBy = "team" | "state" | "provider" | "group" | "worktree";
export const GROUP_MODES: GroupBy[] = ["team", "state", "provider", "group", "worktree"];

export type View =
  | { kind: "home" }
  | { kind: "session"; agentId: string }
  | { kind: "status" }
  | { kind: "tasks" }
  | { kind: "den" }
  | { kind: "manage"; what: ManageKind }
  | { kind: "help" }
  | { kind: "text"; title: string; text: string };

export interface WizardStep {
  key: string;
  prompt: string;
  default?: string | ((answers: Record<string, string>) => string | undefined);
  options?: string[] | ((answers: Record<string, string>) => string[]);
  optional?: boolean;
  when?: (answers: Record<string, string>) => boolean;
  validate?: (value: string, answers: Record<string, string>) => string | undefined;

  /** Mask what is typed (API keys). */
  secret?: boolean;
}

export interface WizardSpec {
  title: string;
  steps: WizardStep[];
  onDone: (answers: Record<string, string>) => Promise<string | void> | string | void;
}

/** What commands may do to the UI. The CLI provides a headless implementation. */
export interface UiController {
  openWindow(agentId: string): void;
  closeWindow(agentId: string): void;
  setView(view: View): void;
  activeAgentId(): string | undefined;
  notify(message: string, level?: "info" | "ok" | "warn" | "error"): void;
  startWizard(spec: WizardSpec): void;

  /** Change how the agents rail groups agents. */
  groupBy(mode: GroupBy): void;
  exit(): void;
}

export interface CommandContext {
  manager: AgentManager;
  ui: UiController;

  /** Re-read config files (after /config, /init, registry edits). */
  reload(): void;
}

export interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | true>;
  rest: string;
}

export interface Command {
  name: string;
  aliases?: string[];
  usage: string;
  description: string;
  group: "Agents & windows" | "Collaboration" | "Manage" | "General";
  run(args: ParsedArgs, ctx: CommandContext): Promise<void> | void;
}
