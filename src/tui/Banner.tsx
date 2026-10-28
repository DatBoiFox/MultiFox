import { Box, Text } from "ink";
import { theme, shortPath } from "./theme";

/** Plain ASCII fox, for terminals without Unicode (iconMode "ascii"). */
export const FOX_ASCII = [" /\\     /\\ ", "/  \\___/  \\", "\\  o   o  /", " \\   v   / ", "  \\_____/  "];

/** Block fox, about the size of a small mascot. */
export const FOX_BLOCKS = ["█▄     ▄█", "███▄▄▄███", "██ ███ ██", "▝▜█████▛▘", "  ▝▜█▛▘  "];

/** Colour of each FOX_BLOCKS cell: d = dark ear tips, o = orange fur, c = cream cheeks and muzzle. */
const FOX_COLORS = ["do     od", "ooooooooo", "oo ooo oo", "ccooooocc", "  ccccc  "];
const FOX_PALETTE: Record<string, string> = { d: theme.foxDark, o: theme.fox, c: theme.foxCream };

/** One row of the block fox, split into runs of the same colour. */
function foxRow(row: number) {
  const chars = [...FOX_BLOCKS[row]!];
  const runs: { color: string | undefined; text: string }[] = [];

  chars.forEach((ch, i) => {
    const color = FOX_PALETTE[FOX_COLORS[row]![i]!];
    const last  = runs.at(-1);

    if (last && last.color === color) {
      last.text += ch;
    } else {
      runs.push({ color, text: ch });
    }
  });

  return runs.map((r, i) => (
    <Text key={i} color={r.color}>
      {r.text}
    </Text>
  ));
}

/** Rows the banner takes up, so the layout can size the body around it. */
export function bannerHeight(compact: boolean): number {
  return compact ? 1 : FOX_BLOCKS.length;
}

export interface BannerProps {
  version: string;
  cwd: string;
  model: string;
  agents: number;
  working: number;
  pendingApprovals: number;
  compact?: boolean;
  ascii?: boolean;

  /** Rows scrolled off the top, as the session transcript grows under it. */
  scrolled?: number;
}

/** Header: fox + version, working directory and the model in use. */
export function Banner({
  version,
  cwd,
  model,
  agents,
  working,
  pendingApprovals,
  compact = false,
  ascii = false,
  scrolled = 0,
}: BannerProps) {
  const info = (
    <Box flexDirection="column" marginLeft={2} justifyContent="center">
      <Text>
        <Text bold color={theme.fox}>
          MultiFox
        </Text>
        <Text color={theme.muted}> v{version}</Text>
        <Text color={theme.muted}> · multi-agent harness</Text>
      </Text>
      <Text>
        <Text color={theme.muted}>cwd </Text>
        {shortPath(cwd, 60)}
      </Text>
      <Text>
        <Text color={theme.muted}>model </Text>
        <Text color={theme.accent}>{model}</Text>
      </Text>
      <Text>
        <Text color={theme.muted}>pack </Text>
        {agents} agent{agents === 1 ? "" : "s"} · {working} working
        {pendingApprovals ? <Text color={theme.warn}> · {pendingApprovals} awaiting approval</Text> : null}
      </Text>
    </Box>
  );

  const height = bannerHeight(compact);
  const hidden = Math.min(Math.max(0, scrolled), height);

  if (hidden === height) {
    return null;
  }

  if (compact) {
    return (
      <Text wrap="truncate">
        <Text color={theme.fox}>(^.^) </Text>
        <Text bold color={theme.fox}>
          MultiFox
        </Text>
        <Text color={theme.muted}> v{version} · </Text>
        <Text color={theme.accent}>{model}</Text>
        <Text color={theme.muted}>
          {" "}
          · {agents} agents/{working} working ·{" "}
        </Text>
        {pendingApprovals ? <Text color={theme.warn}>{pendingApprovals} awaiting approval · </Text> : null}
        <Text>{shortPath(cwd, 40)}</Text>
      </Text>
    );
  }

  // Scrolling: clip to the rows still on screen and shift the content up by the rest.
  return (
    <Box height={height - hidden} overflow="hidden">
      <Box marginTop={-hidden} flexShrink={0}>
        <Box flexDirection="column">
          {ascii
            ? FOX_ASCII.map((line, i) => (
                <Text key={i} color={i < 2 ? theme.fox : theme.foxLight}>
                  {line}
                </Text>
              ))
            : FOX_BLOCKS.map((_, i) => <Text key={i}>{foxRow(i)}</Text>)}
        </Box>
        {info}
      </Box>
    </Box>
  );
}
