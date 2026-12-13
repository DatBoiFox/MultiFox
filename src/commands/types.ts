import type { AgentManager } from "../core/agent-manager";
import type { Config } from "../config/schema";

export type DisplaySettings = Config["display"];

export type ManageKind = "agents" | "skills" | "tools" | "mcp" | "providers";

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
  | { kind: "workspaces" }
  | { kind: "sandbox" }
  | { kind: "text"; title: string; text: string };

/** One completion for a command argument, e.g. a model name for /model. */
export interface Suggestion {
  value: string;
  label?: string;
  detail?: string;
  group?: string;
}

/** An extra key a picker answers to (Ctrl+<letter>), e.g. Ctrl+F to star the highlighted entry. */
export interface PickerAction {
  ctrl: string;
  label: string;

  /** May return the new list of entries to show. */
  run(item: Suggestion): Suggestion[] | void;
}

/** A list the user picks one entry from (opened by a command that is run without its argument). */
export interface PickerSpec {
  title: string;
  items: Suggestion[];

  /** Value of the entry that is in use now; it is marked and selected first. */
  current?: string;

  /** Shown when there is nothing to pick. */
  empty?: string;
  onSelect(item: Suggestion): Promise<void> | void;
  actions?: PickerAction[];

  /** Fetch fresher entries while the picker is already open (e.g. from a provider's API). */
  reload?(): Promise<Suggestion[]>;
}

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

  /** Called when the wizard is closed without finishing (Esc, or another wizard replaced it). */
  onCancel?: () => void;
}

/** What commands may do to the UI. The CLI provides a headless implementation. */
export interface UiController {
  openWindow(agentId: string): void;
  closeWindow(agentId: string): void;
  setView(view: View): void;
  activeAgentId(): string | undefined;
  notify(message: string, level?: "info" | "ok" | "warn" | "error"): void;
  startWizard(spec: WizardSpec): void;

  /** Open a fuzzy-searchable list over the window. */
  pick(spec: PickerSpec): void;

  /** Change how the agents rail groups agents. */
  groupBy(mode: GroupBy): void;

  /** Change what the session window shows (thinking, progress notes); saved to the global config. */
  setDisplay(patch: Partial<DisplaySettings>): void;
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

  /**
   * Completions for the argument being typed (`/model cl█`). `argIndex` counts positional
   * arguments only (flags are skipped); `prev` holds the ones before it.
   */
  complete?(ctx: CommandContext, argIndex: number, partial: string, prev: string[]): Suggestion[];

  /** Run without any argument: open a picker instead of running `run`. */
  pick?(ctx: CommandContext): PickerSpec | Promise<PickerSpec>;
}
