import { Box, Text } from "ink";
import type { View } from "../commands/types";
import { theme } from "./theme";
import { Clickable } from "./Clickable";

export interface TabBarProps {
  view: View;

  /** Click on a tab: "home", "status", "tasks" or "den". */
  onSelect?: (tab: "home" | "status" | "tasks" | "den") => void;
}

/** View tabs: [0 home] [S status] [T tasks] [D den]. Agents live in the rail (Ctrl+B). */
export function TabBar({ view, onSelect }: TabBarProps) {
  return (
    <Box>
      <Tab label="0 home" active={view.kind === "home"} onClick={() => onSelect?.("home")} />
      <Tab label="S status" active={view.kind === "status"} onClick={() => onSelect?.("status")} />
      <Tab label="T tasks" active={view.kind === "tasks"} onClick={() => onSelect?.("tasks")} />
      <Tab label="D den" active={view.kind === "den"} onClick={() => onSelect?.("den")} />
    </Box>
  );
}

function Tab({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <Clickable marginRight={1} flexShrink={0} onClick={onClick}>
      <Text inverse={active} color={active ? theme.fox : theme.muted}>
        {" "}
        {label}{" "}
      </Text>
    </Clickable>
  );
}
