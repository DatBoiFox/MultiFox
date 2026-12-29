import type { AgentManager } from "../core/agent-manager";
import type { Config } from "../config/schema";
import type { ContextReport } from "../core/context-report";
import type { KeyPlace } from "./keys";
import type { DeletePlan } from "../registry/item-delete";

export type DisplaySettings = Config["display"];

export type ManageKind = "agents" | "skills" | "tools" | "mcp" | "providers";

/** What /capabilities lists: everything, what the scan found something in, or what can delete, write or run commands. */
export type CapFilter = "all" | "flagged" | "delete" | "write" | "shell" | "off";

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
  | { kind: "welcome" }

  /** `?`: the keys of the screen it was opened from, and what to go back to. */
  | { kind: "keys"; place: KeyPlace; back: { view: View; selected: number; scroll: number; rail: boolean } }
  | { kind: "workspaces" }
  | { kind: "sandbox" }
  | { kind: "context"; agentId: string; report: ContextReport; all?: boolean }

  /** /capabilities: the list, one entry's details (`detail` = its id), a delete waiting for a yes, or the Security panel. */
  | { kind: "capabilities"; filter: CapFilter; detail?: string; confirm?: DeletePlan; settings?: boolean }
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

  /** Fetch fresher entries while the picker is already open (e.g. from a provider's API). An error is shown as a warning. */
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

/** One row of a form: typed text, a value picked from a list, or an on/off switch. */
export interface FormField {
  key: string;
  label: string;
  kind: "text" | "choice" | "toggle";

  /** Shown in the empty field. */
  placeholder?: string;

  /** Listed under "more" until it is opened. */
  advanced?: boolean;

  /** For `choice`: the entries of the list that Enter or a click opens. Any other text can be typed too. */
  choices?(values: Record<string, string>): Suggestion[];

  /** For `choice`: fetch the full list while it is already open (see PickerSpec.reload). */
  reload?(values: Record<string, string>): Promise<Suggestion[]>;
}

interface FormButton {
  label: string;

  /** Does the work; an error keeps the form open and shows the message. A string is shown as a notice. */
  run(values: Record<string, string>): Promise<string | void> | string | void;
}

/**
 * Several questions on one screen, all with an answer filled in: arrows move between rows, Enter
 * on a text row presses the first button, and every row and button can be clicked.
 */
export interface FormSpec {
  title: string;
  fields: FormField[];
  values: Record<string, string>;

  /**
   * After the user changed `key`: the values to use instead (e.g. a new provider resets the model).
   * `touched` holds the fields the user changed, which should be left alone.
   */
  onChange?(key: string, values: Record<string, string>, touched: Set<string>): Record<string, string>;

  /** Checked before every button; a message keeps the form open. */
  validate?(values: Record<string, string>): string | undefined;
  buttons: FormButton[];
}

export interface WizardSpec {
  title: string;
  steps: WizardStep[];
  onDone: (answers: Record<string, string>) => Promise<string | void> | string | void;

  /** Called when the wizard is closed without finishing (Esc, or another wizard replaced it). */
  onCancel?: () => void;
}

/** What commands may do to the UI. */
export interface UiController {
  openWindow(agentId: string): void;
  closeWindow(agentId: string): void;
  setView(view: View): void;
  activeAgentId(): string | undefined;
  notify(message: string, level?: "info" | "ok" | "warn" | "error"): void;
  startWizard(spec: WizardSpec): void;

  /** Show a form over the window (see FormSpec). */
  form(spec: FormSpec): void;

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

/** A `--flag` a command takes, offered when the user types `-` (and its values after it). */
export interface FlagSpec {
  name: string;
  detail: string;

  /** Takes a value (`--name x`); without this it is a switch (`--worktree`). */
  value?: boolean;

  /** Offer the flag only when this holds for what is typed so far (e.g. no --provider after `/new claude`). */
  when?(ctx: CommandContext, args: ParsedArgs): boolean;

  /** Values to offer after the flag; `args` holds what is typed so far. */
  values?(ctx: CommandContext, args: ParsedArgs): Suggestion[];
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

  /** Flags offered by completion (see completeArgs). */
  flags?: FlagSpec[];

  /** Run without any argument: open a picker instead of running `run`. */
  pick?(ctx: CommandContext): PickerSpec | Promise<PickerSpec>;
}
