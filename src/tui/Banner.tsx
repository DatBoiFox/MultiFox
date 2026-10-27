import { Box, Text } from "ink";
import { theme, shortPath } from "./theme";

export const FOX_ART = [" /\\     /\\ ", "/  \\___/  \\", "\\  o   o  /", " \\   v   / ", "  \\_____/  "];

export interface BannerProps {
  version: string;
  cwd: string;
  model: string;
  agents: number;
  working: number;
  pendingApprovals: number;
  compact?: boolean;
}

/** Header: ASCII fox + version, working directory and the model in use. */
export function Banner({ version, cwd, model, agents, working, pendingApprovals, compact }: BannerProps) {
  const info = (
    <Box flexDirection="column" marginLeft={2}>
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

  return (
    <Box>
      <Box flexDirection="column">
        {FOX_ART.map((line, i) => (
          <Text key={i} color={i < 2 ? theme.fox : theme.foxLight}>
            {line}
          </Text>
        ))}
      </Box>
      {info}
    </Box>
  );
}
