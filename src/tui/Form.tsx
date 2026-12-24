import { Box, Text } from "ink";
import type { FormField, FormSpec } from "../commands/types";
import { theme } from "./theme";
import { Clickable, Hints } from "./Clickable";

/** A row the focus can be on: a field, the "more" switch, or a button. */
export type FormRow =
  { kind: "field"; field: FormField } | { kind: "more"; fields: FormField[] } | { kind: "button"; index: number };

/** Rows in focus order: the fields (advanced ones once "more" is open), then the buttons. */
export function formRows(spec: FormSpec, more: boolean): FormRow[] {
  const advanced = spec.fields.filter((f) => f.advanced);

  return [
    ...spec.fields.filter((f) => more || !f.advanced).map((field) => ({ kind: "field" as const, field })),
    ...(advanced.length && !more ? [{ kind: "more" as const, fields: advanced }] : []),
    ...spec.buttons.map((_, index) => ({ kind: "button" as const, index })),
  ];
}

export interface FormProps {
  spec: FormSpec;
  values: Record<string, string>;
  more: boolean;

  /** Index into formRows(). */
  focus: number;

  /** Cursor in the focused text field. */
  cursor: number;
  error?: string;
  busy?: boolean;
  width: number;
  height: number;

  /** Click on a row: focus it. */
  onFocus: (row: number) => void;

  /** Click on a list, switch, "more" or button: the same as Enter on it. */
  onActivate: (row: number) => void;
  onCancel: () => void;
}

const LABEL_WIDTH = 14;

/** A form over the window: one row per question, buttons below. */
export function Form({
  spec,
  values,
  more,
  focus,
  cursor,
  error,
  busy,
  width,
  height,
  onFocus,
  onActivate,
  onCancel,
}: FormProps) {
  const rows    = formRows(spec, more);
  const buttons = rows.flatMap((r, i) => (r.kind === "button" ? [{ i, index: r.index }] : []));
  const at      = rows[focus];

  const enter =
    at?.kind === "field"
      ? at.field.kind === "choice"
        ? "pick from the list"
        : at.field.kind === "toggle"
          ? "switch"
          : spec.buttons[0]!.label.toLowerCase()
      : at?.kind === "more"
        ? "show more"
        : at?.kind === "button"
          ? spec.buttons[at.index]!.label.toLowerCase()
          : "";

  return (
    <Box flexDirection="column" height={height} width={width}>
      <Text bold color={theme.fox}>
        {spec.title}
      </Text>
      <Text> </Text>
      {rows.map((r, i) => {
        const on = i === focus;

        if (r.kind === "button") {
          return null;
        }

        if (r.kind === "more") {
          return (
            <Box key="more">
              <Text>{on ? "› " : "  "}</Text>
              <Clickable onClick={() => onActivate(i)}>
                <Text color={on ? theme.fox : theme.muted} inverse={on}>
                  ▸ more: {r.fields.map((f) => f.label.toLowerCase()).join(" · ")}
                </Text>
              </Clickable>
            </Box>
          );
        }

        const f     = r.field;
        const value = values[f.key] ?? "";

        return (
          <Box key={f.key}>
            <Text>{on ? "› " : "  "}</Text>
            <Clickable
              flexGrow={1}
              onClick={() => (f.kind === "text" ? onFocus(i) : onActivate(i))}

              // A double click on a text field only selects it, like a single one; elsewhere it activates.
              onDoubleClick={() => (f.kind === "text" ? onFocus(i) : onActivate(i))}
            >
              <Box width={LABEL_WIDTH} flexShrink={0}>
                <Text bold={on} color={on ? theme.fox : undefined}>
                  {f.label}
                </Text>
              </Box>
              {f.kind === "toggle" ? (
                <Text inverse={on}>{value ? "[x] yes" : "[ ] no"}</Text>
              ) : (
                <FieldValue value={value} placeholder={f.placeholder} cursor={on ? cursor : undefined} />
              )}
              {f.kind === "choice" ? <Text color={theme.muted}> ▾</Text> : null}
            </Clickable>
          </Box>
        );
      })}
      <Text> </Text>
      <Box>
        <Text>{"  "}</Text>
        {buttons.map((b) => {
          const on = b.i === focus;

          return (
            <Box key={b.index} marginRight={2}>
              <Clickable onClick={() => onActivate(b.i)}>
                <Text inverse={on} bold={b.index === 0} color={on ? theme.fox : theme.accent}>
                  [ {spec.buttons[b.index]!.label} ]
                </Text>
              </Clickable>
            </Box>
          );
        })}
        <Clickable onClick={onCancel}>
          <Text color={theme.muted}>[ Cancel ]</Text>
        </Clickable>
      </Box>
      {busy ? <Text color={theme.muted}> Working…</Text> : null}
      {error ? <Text color={theme.err}> {error}</Text> : null}
      <Box flexGrow={1} />
      <Hints
        items={[
          { keys: "↑↓", label: "move" },
          { keys: "Enter", label: enter },
          { keys: "Esc", label: "cancel", onPress: onCancel },
        ]}
      />
    </Box>
  );
}

/** A field's text, with a cursor block when it has the focus. */
function FieldValue({ value, placeholder, cursor }: { value: string; placeholder?: string; cursor?: number }) {
  if (cursor === undefined) {
    return value ? <Text wrap="truncate">{value}</Text> : <Text color={theme.muted}>{placeholder ?? ""}</Text>;
  }

  if (!value) {
    return (
      <Text>
        <Text inverse> </Text>
        <Text color={theme.muted}>{placeholder ?? ""}</Text>
      </Text>
    );
  }

  const c = Math.min(cursor, value.length);

  return (
    <Text wrap="truncate">
      {value.slice(0, c)}
      <Text inverse>{value[c] ?? " "}</Text>
      {value.slice(c + 1)}
    </Text>
  );
}
