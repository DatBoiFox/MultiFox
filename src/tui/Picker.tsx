import { Box, Text } from "ink";
import type { PickerAction, Suggestion } from "../commands/types";
import { theme } from "./theme";
import { Clickable, Hints, type Press } from "./Clickable";

export interface PickerProps {
  title: string;

  /** Entries that match the query, best first. */
  items: Suggestion[];
  selected: number;
  query: string;

  /** Value in use now; marked with a check. */
  current?: string;
  empty?: string;

  /** More entries are on their way. */
  loading?: boolean;

  /** Extra Ctrl+<letter> keys; shown as hints and clickable. */
  actions?: PickerAction[];
  width: number;
  height: number;

  /** Click on a row. */
  onSelect?: (index: number) => void;
  press?: Press;
}

type Entry = { kind: "group"; name: string } | { kind: "item"; index: number };

/** Group headers show while nothing is typed; a search result is one list ranked by match. */
function entriesOf(items: Suggestion[], grouped: boolean): Entry[] {
  const out: Entry[] = [];
  let group: string | undefined;

  items.forEach((it, index) => {
    if (grouped && it.group && it.group !== group) {
      out.push({ kind: "group", name: it.group });
    }

    group = it.group;
    out.push({ kind: "item", index });
  });

  return out;
}

/** A searchable list over the window: arrows and Enter, or a click and a double click. */
export function Picker({
  title,
  items,
  selected,
  query,
  current,
  empty,
  loading,
  actions = [],
  width,
  height,
  onSelect,
  press,
}: PickerProps) {
  const listRows = Math.max(1, height - 2);
  const entries  = entriesOf(items, !query.trim());

  const at = Math.max(
    0,
    entries.findIndex((e) => e.kind === "item" && e.index === selected),
  );

  // Scroll so the selection (and its group header) stays visible.
  const top = Math.max(0, Math.min(at - listRows + 1, entries.length - listRows));

  return (
    <Box flexDirection="column" height={height}>
      <Text>
        <Text bold color={theme.fox}>
          {title}
        </Text>
        <Text color={theme.muted}>
          {" "}
          · {items.length} {query ? "matching" : items.length === 1 ? "choice" : "choices"} · type to search
        </Text>
        {loading ? <Text color={theme.accent}> · loading more…</Text> : null}
      </Text>
      <Box height={listRows} flexDirection="column" overflow="hidden">
        {items.length ? null : (
          <Text color={theme.muted}>{query ? `Nothing matches "${query}"` : (empty ?? "Nothing to pick")}</Text>
        )}
        {entries.slice(top, top + listRows).map((e) => {
          if (e.kind === "group") {
            return (
              <Text key={`g:${e.name}`} color={theme.muted} bold wrap="truncate">
                {e.name}
              </Text>
            );
          }

          const it = items[e.index]!;
          const on = e.index === selected;

          return (
            <Clickable
              key={`i:${it.group ?? ""}:${it.value}`}
              width={width}
              onClick={() => onSelect?.(e.index)}
              onDoubleClick={press && (() => press("", { return: true }))}
            >
              <Text inverse={on} wrap="truncate">
                {on ? "›" : " "} <Text color={theme.ok}>{it.value === current ? "✓" : " "}</Text>{" "}
                <Text bold={on}>{it.label ?? it.value}</Text>
              </Text>
              <Box flexGrow={1} />
              <Box flexShrink={0}>
                <Text color={theme.muted}>
                  {[query.trim() ? it.group : undefined, it.detail].filter(Boolean).join(" · ")}{" "}
                </Text>
              </Box>
            </Clickable>
          );
        })}
      </Box>
      <Hints
        items={[
          { keys: "↑↓", label: "select" },
          { keys: "Enter", label: "choose", onPress: press && (() => press("", { return: true })) },
          ...actions.map((a) => ({
            keys:    `Ctrl+${a.ctrl.toUpperCase()}`,
            label:   a.label,
            onPress: press && (() => press(a.ctrl, { ctrl: true })),
          })),
          { keys: "Esc", label: "cancel", onPress: press && (() => press("", { escape: true })) },
        ]}
      />
    </Box>
  );
}
