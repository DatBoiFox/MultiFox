import { Box, Text } from "ink";
import { theme } from "./theme";
import type { Command, WizardStep } from "../commands/types";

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

export interface PromptLineProps {
  line: LineState;
  active: boolean;
  placeholder: string;
  label: string;
  suggestions: Command[];
  wizard?: { title: string; step: WizardStep; index: number; total: number; options: string[]; def?: string };
  width: number;
}

export function PromptLine({ line, active, placeholder, label, suggestions, wizard, width }: PromptLineProps) {
  const before = line.value.slice(0, line.cursor);
  const at     = line.value[line.cursor] ?? " ";
  const after  = line.value.slice(line.cursor + 1);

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
            <Text color={theme.muted} wrap="truncate">
              options: {wizard.options.join(", ")}
            </Text>
          ) : null}
        </Box>
      ) : null}
      <Box borderStyle="round" borderColor={active ? theme.fox : theme.muted} paddingX={1} width={width}>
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
          </Text>
        )}
      </Box>
      {suggestions.length ? (
        <Box flexDirection="column" paddingX={2}>
          {suggestions.map((c, i) => (
            <Text key={c.name} color={i === 0 ? theme.accent : theme.muted} wrap="truncate">
              {c.usage.padEnd(50)} {c.description}
            </Text>
          ))}
        </Box>
      ) : null}
    </Box>
  );
}
