import { Box, Text } from "ink";
import type { AgentSnapshot } from "../core/types";
import type { View } from "../commands/types";
import { theme, stateColor } from "./theme";
import { agentIcon, type IconMode } from "./icons";
import { Clickable } from "./Clickable";

export interface TabBarProps {
  windows: AgentSnapshot[];
  view: View;
  iconMode: IconMode;
  frame: number;

  /** Click on a tab: "home", "status", "tasks", "den" or an agent id. */
  onSelect?: (tab: string) => void;

  /** Middle click on an agent tab. */
  onClose?: (agentId: string) => void;
}

const BUSY = new Set(["thinking", "tool", "starting"]);

/** Window tabs: [0 home] [1 agent] … [S status] [T tasks] [D den]. Alt+<n> jumps, Tab cycles, click switches. */
export function TabBar({ windows, view, iconMode, frame, onSelect, onClose }: TabBarProps) {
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
      <Tab label="0 home" active={view.kind === "home"} onClick={() => onSelect?.("home")} />
      {windows.map((w, i) => (
        <Clickable key={w.id} marginRight={1} onClick={() => onSelect?.(w.id)} onMiddleClick={() => onClose?.(w.id)}>
          <Text inverse={w.id === activeId} color={w.id === activeId ? theme.fox : undefined}>
            {" "}
            {i + 1} {agentIcon(w, iconMode)} {w.name}{" "}
          </Text>
          {dot(w)}
        </Clickable>
      ))}
      <Tab label="S status" active={view.kind === "status"} onClick={() => onSelect?.("status")} />
      <Tab label="T tasks" active={view.kind === "tasks"} onClick={() => onSelect?.("tasks")} />
      <Tab label="D den" active={view.kind === "den"} onClick={() => onSelect?.("den")} />
    </Box>
  );
}

function Tab({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <Clickable marginRight={1} onClick={onClick}>
      <Text inverse={active} color={active ? theme.fox : theme.muted}>
        {" "}
        {label}{" "}
      </Text>
    </Clickable>
  );
}
