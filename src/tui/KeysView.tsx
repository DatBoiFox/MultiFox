import { Box, Text } from "ink";
import { keysFor, KEY_PLACES, type KeyPlace } from "../commands/keys";
import { theme } from "./theme";
import { wrap } from "./SessionView";
import { Hints, type Press } from "./Clickable";

const KEYS_WIDTH = 28;

interface KeyLine {
  head?: string;
  keys?: string;
  what?: string;
}

/** The rows of the page: the keys of the screen it was opened from, then those that work everywhere. */
export function keyLines(place: KeyPlace, width: number): KeyLine[] {
  const { here, everywhere } = keysFor(place);

  const section = (head: string, keys: typeof here): KeyLine[] => [
    { head },
    ...keys.flatMap((k) =>
      wrap(k.what, Math.max(20, width - KEYS_WIDTH - 2)).map((what, i) => ({ keys: i ? "" : k.keys, what })),
    ),
  ];

  return [
    ...(here.length ? [...section(`Keys on this screen: ${KEY_PLACES[place]}`, here), {}] : []),
    ...section("Everywhere", everywhere),
  ];
}

/** Rows left for the keys, above the footer hints. */
export const keyRows = (height: number): number => Math.max(3, height - 2);

export interface KeysViewProps {
  place: KeyPlace;
  width: number;
  height: number;
  scroll: number;
  press?: Press;
  onHelp?: () => void;
}

/** `?`: what the keys do on the screen it was opened from. */
export function KeysView({ place, width, height, scroll, press, onHelp }: KeysViewProps) {
  const lines = keyLines(place, width);
  const rows  = keyRows(height);
  const start = Math.min(scroll, Math.max(0, lines.length - rows));

  return (
    <Box flexDirection="column" height={height}>
      {lines.slice(start, start + rows).map((l, i) => (
        <Text key={i} wrap="truncate" bold={Boolean(l.head)} color={l.head ? theme.fox : undefined}>
          {l.head ?? (
            <>
              <Text color={theme.accent}>{(l.keys ?? "").padEnd(KEYS_WIDTH)}</Text>
              {l.what ? ` ${l.what}` : " "}
            </>
          )}
        </Text>
      ))}
      <Text> </Text>
      <Hints
        items={[
          ...(lines.length > rows ? [{ keys: "↑/↓", label: "scroll" }] : []),
          { keys: "/help", label: "all commands", onPress: onHelp },
          { keys: "Esc", label: "back", onPress: press && (() => press("", { escape: true })) },
        ]}
      />
    </Box>
  );
}
