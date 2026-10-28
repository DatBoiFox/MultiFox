import { Box, Text } from "ink";
import type { AgentSnapshot } from "../core/types";
import { theme, stateColor, formatDuration, formatTokens, progressBar } from "./theme";
import { agentIcon, stateBadge, type IconMode } from "./icons";
import { Clickable, Hints, type Press } from "./Clickable";

export interface StatusBoardProps {
  agents: AgentSnapshot[];
  openIds: string[];
  selected: number;
  iconMode: IconMode;
  frame: number;
  width: number;
  nameOf: (id: string) => string;

  /** Click selects a row, double click opens it. */
  onSelect?: (index: number) => void;
  press?: Press;
}

/** Tree order: each agent followed by the helpers it spawned. */
export function orderAgents(agents: AgentSnapshot[]): Array<AgentSnapshot & { depth: number }> {
  const ordered: Array<AgentSnapshot & { depth: number }> = [];

  const add = (a: AgentSnapshot, depth: number) => {
    ordered.push({ ...a, depth });

    for (const c of agents.filter((x) => x.parentId === a.id)) {
      add(c, depth + 1);
    }
  };

  for (const a of agents.filter((x) => !x.parentId || !agents.some((p) => p.id === x.parentId))) {
    add(a, 0);
  }

  return ordered;
}

const pad = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s.padEnd(n));

/** Live table of every agent: icon, name, provider/model, state, task, progress, time, tokens. */
export function StatusBoard({
  agents,
  openIds,
  selected,
  iconMode,
  frame,
  width,
  nameOf,
  onSelect,
  press,
}: StatusBoardProps) {
  const ascii     = iconMode === "ascii";
  const wide      = width >= 120;
  const provWidth = wide ? 26 : 18;

  // name, provider, state, progress, time (+ tokens when wide) and separators
  const taskWidth = Math.max(10, width - (3 + 22 + 1 + provWidth + 1 + 16 + 1 + 1 + 16 + 9 + (wide ? 8 : 0)));

  if (!agents.length) {
    return (
      <Box flexDirection="column" paddingY={1}>
        <Text color={theme.muted}>No agents yet. Start one with /new (e.g. /new lead, /new copilot, /new ollama).</Text>
      </Box>
    );
  }

  const ordered = orderAgents(agents);

  return (
    <Box flexDirection="column">
      <Text color={theme.muted} bold wrap="truncate">
        {"   "}
        {pad("AGENT", 22)} {pad("PROVIDER:MODEL", provWidth)} {pad("STATE", 16)} {pad("TASK", taskWidth)}{" "}
        {pad("PROGRESS", 15)} {pad("TIME", 8)}
        {wide ? " TOKENS" : ""}
      </Text>
      {ordered.map((a, i) => {
        const busy = a.state === "thinking" || a.state === "tool";
        const spin = ascii ? "-\\|/"[frame % 4] : "◐◓◑◒"[frame % 4];
        const name = `${"  ".repeat(a.depth)}${a.depth ? "└ " : ""}${agentIcon(a, iconMode)} ${a.name}`;

        const state = a.pendingPermission
          ? `${ascii ? "!" : "✋"} approve?`
          : `${busy ? spin : stateBadge(a.state, iconMode)} ${a.state}`;

        const task = a.detail && busy ? a.detail : (a.task ?? (a.parentId ? `helper of ${nameOf(a.parentId)}` : ""));

        return (
          <Clickable key={a.id} onClick={() => onSelect?.(i)} onDoubleClick={() => press?.("", { return: true })}>
            <Text inverse={i === selected} wrap="truncate">
              <Text color={openIds.includes(a.id) ? theme.fox : theme.muted}>
                {openIds.includes(a.id) ? " ▸ " : "   "}
              </Text>
              <Text bold>{pad(name, 22)}</Text>{" "}
              <Text color={theme.muted}>{pad(`${a.provider}:${a.model}`, provWidth)}</Text>{" "}
              <Text color={a.pendingPermission ? theme.warn : stateColor[a.state]}>{pad(state, 16)}</Text>{" "}
              {pad(task, taskWidth)} <Text color={theme.fox}>{progressBar(a.progress, 10, ascii)}</Text>{" "}
              {pad(a.progress !== undefined ? `${a.progress}%` : "", 4)} {pad(formatDuration(a.activeMs), 8)}
              {wide ? <Text color={theme.muted}> {formatTokens(a.inputTokens + a.outputTokens)}</Text> : null}
            </Text>
          </Clickable>
        );
      })}
      <Text> </Text>
      <Hints
        items={[
          { keys: "↑/↓", label: "select" },
          { keys: "Enter", label: "open window", onPress: press && (() => press("", { return: true })) },
          { keys: "x", label: "stop", onPress: press && (() => press("x")) },
          { keys: "K", label: "kill", onPress: press && (() => press("K")) },
          { keys: "y", label: "approve", onPress: press && (() => press("y")) },
          { keys: "n", label: "deny", onPress: press && (() => press("n")) },
          { keys: "Esc", label: "back", onPress: press && (() => press("", { escape: true })) },
        ]}
      />
    </Box>
  );
}
