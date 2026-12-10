import { Box, Text } from "ink";
import type { AgentSnapshot } from "../core/types";
import { theme, stateColor, formatDuration, formatTokens, progressBar, contextChip } from "./theme";
import { contextPercent } from "../core/tokens";
import { agentIcon, stateBadge, type IconMode } from "./icons";
import { Clickable, Hints, type Press } from "./Clickable";

export interface StatusBoardProps {
  agents: AgentSnapshot[];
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

/** The agents holding the most context right now, biggest first: "lead 38.0k (71%) · scout 9.1k (48%*)". */
export function contextBurners(agents: AgentSnapshot[], max = 3): string | undefined {
  const using = agents
    .filter((a) => (a.contextTokens ?? 0) > 0 && a.state !== "stopped")
    .sort((a, b) => (b.contextTokens ?? 0) - (a.contextTokens ?? 0));

  if (using.length < 2) {
    return undefined;
  }

  return using
    .slice(0, max)
    .map((a) => {
      const pct = contextPercent(a.contextTokens ?? 0, a.contextWindow);

      return `${a.name} ${formatTokens(a.contextTokens ?? 0)}${pct !== undefined ? ` (${pct}%${a.contextBudgeted ? "*" : ""})` : ""}`;
    })
    .join(" · ");
}

const pad = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s.padEnd(n));

/** Live table of every agent: icon, name, provider/model, state, task, progress, time, tokens. */
export function StatusBoard({ agents, selected, iconMode, frame, width, nameOf, onSelect, press }: StatusBoardProps) {
  const ascii     = iconMode === "ascii";
  const wide      = width >= 120;
  const provWidth = wide ? 26 : 18;

  // name, provider, state, progress, time (+ tokens when wide) and separators
  const taskWidth = Math.max(4, width - (3 + 22 + 1 + provWidth + 1 + 16 + 1 + 1 + 16 + 9 + 7 + (wide ? 8 : 0)));

  if (!agents.length) {
    return (
      <Box flexDirection="column" paddingY={1}>
        <Text color={theme.muted}>No agents yet. Start one with /new (e.g. /new lead, /new copilot, /new ollama).</Text>
      </Box>
    );
  }

  const ordered  = orderAgents(agents);
  const burners  = contextBurners(agents);
  const budgeted = agents.some((a) => a.contextBudgeted);

  return (
    <Box flexDirection="column">
      <Text color={theme.muted} bold wrap="truncate">
        {"   "}
        {pad("AGENT", 22)} {pad("PROVIDER:MODEL", provWidth)} {pad("STATE", 16)} {pad("CTX", 5)}{" "}
        {pad("TASK", taskWidth)} {pad("PROGRESS", 15)} {pad("TIME", 8)}
        {wide ? " TOKENS" : ""}
      </Text>
      {ordered.map((a, i) => {
        const busy = a.state === "thinking" || a.state === "tool";
        const spin = ascii ? "-\\|/"[frame % 4] : "◐◓◑◒"[frame % 4];
        const name = `${"  ".repeat(a.depth)}${a.depth ? "└ " : ""}${agentIcon(a, iconMode)} ${a.name}`;

        const state = a.pendingPermission
          ? `${ascii ? "!" : "✋"} approve?`
          : a.paused
            ? `${ascii ? "=" : "⏸"} paused`
            : `${busy ? spin : stateBadge(a.state, iconMode)} ${a.state}`;

        const task = a.paused
          ? `waits: ${a.paused}`
          : a.detail && busy
            ? a.detail
            : (a.task ?? (a.parentId ? `helper of ${nameOf(a.parentId)}` : ""));

        const ctx = contextChip(a.contextTokens, a.contextWindow);

        return (
          <Clickable key={a.id} onClick={() => onSelect?.(i)} onDoubleClick={() => press?.("", { return: true })}>
            <Text inverse={i === selected} wrap="truncate">
              {"   "}
              <Text bold>{pad(name, 22)}</Text>{" "}
              <Text color={theme.muted}>{pad(`${a.provider}:${a.model}`, provWidth)}</Text>{" "}
              <Text color={a.pendingPermission ? theme.warn : stateColor[a.state]}>{pad(state, 16)}</Text>{" "}
              <Text color={ctx?.color}>{pad(ctx ? `${ctx.text.slice(4)}${a.contextBudgeted ? "*" : ""}` : "", 5)}</Text>{" "}
              {pad(task, taskWidth)} <Text color={theme.fox}>{progressBar(a.progress, 10, ascii)}</Text>{" "}
              {pad(a.progress !== undefined ? `${a.progress}%` : "", 4)} {pad(formatDuration(a.activeMs), 8)}
              {wide ? <Text color={theme.muted}> {formatTokens(a.inputTokens + a.outputTokens)}</Text> : null}
            </Text>
          </Clickable>
        );
      })}
      <Text> </Text>
      {burners ? (
        <Text color={theme.muted} wrap="truncate">
          Most context in use: {burners}
        </Text>
      ) : null}
      {budgeted ? (
        <Text color={theme.muted} wrap="truncate">
          * a helper's context budget: a share of the model's window, so it is trimmed earlier
          (limits.helperContextShare)
        </Text>
      ) : null}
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
