import { Box, Text } from "ink";
import { theme } from "./theme";
import { Clickable } from "./Clickable";
import type { WizardStep } from "../commands/types";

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

/** Minimal line editor. Returns undefined if the key was not an editing key. */
export function editLine(state: LineState, input: string, key: Key): LineState | undefined {
  const { value, cursor } = state;

  if (key.leftArrow) {
    return { value, cursor: Math.max(0, cursor - 1) };
  }

  if (key.rightArrow) {
    return { value, cursor: Math.min(value.length, cursor + 1) };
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

  if (key.ctrl && input === "w") {
    const left = value.slice(0, cursor).replace(/\S+\s*$/, "");

    return { value: left + value.slice(cursor), cursor: left.length };
  }

  // Most terminals send DEL (0x7f) for Backspace, which Ink reports as `delete`.
  if (key.backspace || key.delete) {
    if (cursor === 0) {
      return state;
    }

    return { value: value.slice(0, cursor - 1) + value.slice(cursor), cursor: cursor - 1 };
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
            {wizard.def ? <Text color={theme.muted}> [{wizard.def}]</Text> : null}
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
