import { Box, Text } from "ink";
import { theme } from "./theme";
import type { IconMode } from "./icons";
import { Clickable, Hints, type Press } from "./Clickable";

const STEPS: Array<[string, string, string]> = [
  ["1", "Connect a provider", "sign in to Claude or Copilot, or add another endpoint or a local model"],
  ["2", "Start an agent", "pick a provider and model; several agents can work side by side"],
  ["3", "Modes and approvals", "what agents may do on their own, and when they ask you first"],
  ["4", "Keys", "press ? on any screen to see what you can do there"],
];

/** Shown on the first start; `/welcome` opens it again. */
export function WelcomeView({ iconMode, press }: { iconMode: IconMode; press?: Press }) {
  return (
    <Box flexDirection="column" paddingY={1}>
      <Text bold color={theme.fox}>
        Welcome to MultiFox {iconMode === "emoji" ? "🦊" : "(^.^)"}
      </Text>
      <Text>Run AI agents from different providers side by side. A few things to get going:</Text>
      <Text> </Text>
      {STEPS.map(([key, title, what]) => (
        <Clickable key={key} onClick={press && (() => press(key))}>
          <Text wrap="truncate">
            {"  "}
            <Text color={theme.accent}>{key}</Text> <Text bold>{title.padEnd(21)}</Text>
            <Text color={theme.muted}>{what}</Text>
          </Text>
        </Clickable>
      ))}
      <Text> </Text>
      <Hints
        items={[
          { keys: "1-4", label: "choose" },
          { keys: "Enter", label: "start using MultiFox", onPress: press && (() => press("", { return: true })) },
          { keys: "/welcome", label: "shows this page again" },
        ]}
      />
    </Box>
  );
}
