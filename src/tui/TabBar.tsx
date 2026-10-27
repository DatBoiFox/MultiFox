import { Box, Text } from "ink";
import type { AgentSnapshot } from "../core/types";
import type { View } from "../commands/types";
import { theme, stateColor } from "./theme";
import { agentIcon, type IconMode } from "./icons";

export interface TabBarProps {
  windows: AgentSnapshot[];
  view: View;
  iconMode: IconMode;
  frame: number;
}

const BUSY = new Set(["thinking", "tool", "starting"]);

/** Window tabs: [0 home] [1 agent] … [S status]. Alt+<n> jumps, Tab cycles. */
export function TabBar({ windows, view, iconMode, frame }: TabBarProps) {
  const activeId = view.kind === "session" ? view.agentId : undefined;

  const dot = (s: AgentSnapshot) => {
    if (s.pendingPermission) {
      return <Text color={theme.warn}>!</Text>;
    }

    if (BUSY.has(s.state)) {
      return <Text color={stateColor[s.state]}>{iconMode === "emoji" ? "●◐◓◑"[frame % 4] : "*+"[frame % 2]}</Text>;
    }

    if (s.state === "error") {
      return <Text color={theme.err}>x</Text>;
    }

    return <Text color={theme.muted}>·</Text>;
  };

  return (
    <Box flexWrap="wrap">
      <Tab label="0 home" active={view.kind === "home"} />
      {windows.map((w, i) => (
        <Box key={w.id} marginRight={1}>
          <Text inverse={w.id === activeId} color={w.id === activeId ? theme.fox : undefined}>
            {" "}
            {i + 1} {agentIcon(w, iconMode)} {w.name}{" "}
          </Text>
          {dot(w)}
        </Box>
      ))}
      <Tab label="S status" active={view.kind === "status"} />
      <Tab label="T tasks" active={view.kind === "tasks"} />
    </Box>
  );
}

function Tab({ label, active }: { label: string; active: boolean }) {
  return (
    <Box marginRight={1}>
      <Text inverse={active} color={active ? theme.fox : theme.muted}>
        {" "}
        {label}{" "}
      </Text>
    </Box>
  );
}
