import { Box, Text } from "ink";
import { theme } from "./theme";
import { Clickable } from "./Clickable";
import type { WizardStep } from "../commands/types";
import { mask } from "../config/secrets";

export interface LineState {
  value: string;
  cursor: number;
}

export const emptyLine: LineState = { value: "", cursor: 0 };

type Key = {
  leftArrow: boolean;
  rightArrow: boolean;
  backspace: boolean;
  delete: boolean;
  home: boolean;
  end: boolean;
  ctrl: boolean;
  meta: boolean;
};

/** Start of the word left of the cursor (skips the spaces before it first). */
export function wordLeft(value: string, cursor: number): number {
  return value.slice(0, cursor).replace(/\S+\s*$|\s+$/, "").length;
}

/** End of the word right of the cursor (skips the spaces after it first). */
export function wordRight(value: string, cursor: number): number {
  const match = /^\s*\S+|^\s+/.exec(value.slice(cursor));

  return cursor + (match ? match[0].length : 0);
}

/**
 * Minimal line editor. Returns undefined if the key was not an editing key.
 *
 * Word keys: Ctrl+Backspace (arrives as Alt+Backspace, see remapKeys), Alt+Backspace and Ctrl+W delete the
 * word to the left, Ctrl+Delete the word to the right, Ctrl+Left/Right jump by words.
 */
export function editLine(state: LineState, input: string, key: Key): LineState | undefined {
  const { value, cursor } = state;
  const word              = key.ctrl || key.meta;

  if (key.leftArrow) {
    return { value, cursor: word ? wordLeft(value, cursor) : Math.max(0, cursor - 1) };
  }

  if (key.rightArrow) {
    return { value, cursor: word ? wordRight(value, cursor) : Math.min(value.length, cursor + 1) };
  }

  if (key.home || (key.ctrl && input === "a")) {
    return { value, cursor: 0 };
  }

  if (key.end || (key.ctrl && input === "e")) {
    return { value, cursor: value.length };
  }

  if (key.ctrl && input === "u") {
    return emptyLine;
  }

  if ((key.ctrl && input === "w") || (key.backspace && word)) {
    const start = wordLeft(value, cursor);

    return { value: value.slice(0, start) + value.slice(cursor), cursor: start };
  }

  if (key.delete && word) {
    return { value: value.slice(0, cursor) + value.slice(wordRight(value, cursor)), cursor };
  }

  if (key.backspace) {
    if (cursor === 0) {
      return state;
    }

    return { value: value.slice(0, cursor - 1) + value.slice(cursor), cursor: cursor - 1 };
  }

  // Ink 8 reports Backspace (0x7f and 0x08) as `backspace`; `delete` is the Delete key (ESC [3~).
  if (key.delete) {
    return { value: value.slice(0, cursor) + value.slice(cursor + 1), cursor };
  }

  if (key.ctrl || key.meta || !input) {
    return undefined;
  }

  const clean = input.replace(/\r\n?|\n/g, " ").replace(/[\x00-\x1f]/g, "");

  if (!clean) {
    return undefined;
  }

  return { value: value.slice(0, cursor) + clean + value.slice(cursor), cursor: cursor + clean.length };
}

/** One row of the completion list above the prompt. */
export interface PromptSuggestion {
  label: string;
  detail?: string;

  /** What the line becomes when it is accepted. */
  fill: string;

  /** Cursor after accepting; the end of the line if unset. */
  cursor?: number;
}

export interface PromptLineProps {
  line: LineState;
  active: boolean;
  placeholder: string;
  label: string;
  suggestions: PromptSuggestion[];

  /** Highlighted suggestion. */
  suggestionIndex?: number;

  /** Dim completion shown after the cursor; Tab accepts it. */
  ghost?: string;
  wizard?: { title: string; step: WizardStep; index: number; total: number; options: string[]; def?: string };
  width: number;

  /** Click on a command suggestion. */
  onPickSuggestion?: (suggestion: PromptSuggestion) => void;

  /** Click on a wizard option. */
  onPickOption?: (option: string) => void;

  /** Click inside the input box; column is the character index in the line. */
  onClickInput?: (column: number) => void;
}

/** Terminal cells taken by the label (emoji are two cells wide). */
const cells = (s: string) => [...s].reduce((n, ch) => n + ((ch.codePointAt(0) ?? 0) >= 0x1f000 ? 2 : 1), 0);

export function PromptLine({
  line,
  active,
  placeholder,
  label,
  suggestions,
  suggestionIndex = 0,
  ghost,
  wizard,
  width,
  onPickSuggestion,
  onPickOption,
  onClickInput,
}: PromptLineProps) {
  // Secret wizard steps show dots, unless the value is an ${env:NAME} reference.
  const shown  = wizard?.step.secret && !line.value.startsWith("${") ? "•".repeat(line.value.length) : line.value;
  const before = shown.slice(0, line.cursor);
  const at     = shown[line.cursor] ?? " ";
  const after  = shown.slice(line.cursor + 1);

  return (
    <Box flexDirection="column">
      {wizard ? (
        <Box flexDirection="column">
          <Text>
            <Text color={theme.fox} bold>
              {wizard.title}
            </Text>
            <Text color={theme.muted}>
              {" "}
              ({wizard.index + 1}/{wizard.total}) · Enter to accept{wizard.def ? " default" : ""} · Esc to cancel
            </Text>
          </Text>
          <Text>
            {wizard.step.prompt}
            {wizard.def ? (
              <Text color={theme.muted}> [{wizard.step.secret ? mask(wizard.def) : wizard.def}]</Text>
            ) : null}
            {wizard.step.optional ? <Text color={theme.muted}> (optional)</Text> : null}
          </Text>
          {wizard.options.length ? (
            <Box flexWrap="wrap">
              <Text color={theme.muted}>options: </Text>
              {wizard.options.map((o, i) => (
                <Clickable key={o} onClick={() => onPickOption?.(o)}>
                  <Text color={onPickOption ? theme.accent : theme.muted}>{o}</Text>
                  {i < wizard.options.length - 1 ? <Text color={theme.muted}>, </Text> : null}
                </Clickable>
              ))}
            </Box>
          ) : null}
        </Box>
      ) : null}
      <Clickable
        borderStyle="round"
        borderColor={active ? theme.fox : theme.muted}
        paddingX={1}
        width={width}
        onClick={({ x }) => onClickInput?.(Math.max(0, Math.min(line.value.length, x - 2 - cells(label) - 1)))}
      >
        <Text color={theme.fox}>{label} </Text>
        {line.value.length === 0 ? (
          <Text>
            {active ? <Text inverse> </Text> : null}
            <Text color={theme.muted}>{placeholder}</Text>
          </Text>
        ) : (
          <Text>
            {before}
            {active ? <Text inverse>{at}</Text> : at}
            {after}
            {ghost ? <Text color={theme.muted}>{ghost}</Text> : null}
          </Text>
        )}
      </Clickable>
      {suggestions.length ? (
        <Box flexDirection="column" paddingX={2}>
          {suggestions.map((c, i) => (
            <Clickable key={c.fill} onClick={() => onPickSuggestion?.(c)}>
              <Text color={i === suggestionIndex ? theme.accent : theme.muted} wrap="truncate">
                {i === suggestionIndex ? "› " : "  "}
                {c.label.padEnd(48)} {c.detail}
              </Text>
            </Clickable>
          ))}
        </Box>
      ) : null}
    </Box>
  );
}
