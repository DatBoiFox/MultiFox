import { useEffect, useState } from "react";
import { Box, Text } from "ink";
import type { AgentSnapshot } from "../core/types";
import { theme, stateColor } from "./theme";
import type { IconMode } from "./icons";
import { Clickable, Hints, useWheel, type Press } from "./Clickable";

/** Columns the rail takes, including its right border. */
export const RAIL_WIDTH = 26;

const BUSY = new Set(["thinking", "tool", "starting"]);

/** Busy spinner, `!` for a pending approval, `x` for an error, `·` otherwise. */
export function StateDot({ agent, iconMode, frame }: { agent: AgentSnapshot; iconMode: IconMode; frame: number }) {
  if (agent.pendingPermission) {
    return <Text color={theme.warn}>!</Text>;
  }

  if (BUSY.has(agent.state)) {
    return <Text color={stateColor[agent.state]}>{iconMode === "emoji" ? "●◐◓◑"[frame % 4] : "*+"[frame % 2]}</Text>;
  }

  if (agent.state === "error") {
    return <Text color={theme.err}>x</Text>;
  }

  return <Text color={theme.muted}>·</Text>;
}

/** Why an agent sits in the "needs you" section. */
export type Attention = "approve" | "error" | "new";

export type RailRow =
  | { kind: "header"; key: string; label: string; count: number; tone: "warn" | "muted" }
  | { kind: "gap"; key: string }
  | {
      kind: "agent";

      /** Unique per row: an agent can show up in "needs you" and in the tree. */
      key: string;
      agent: AgentSnapshot;
      depth: number;
      reason?: Attention;

      /** Set when the agent has helpers. */
      fold?: "open" | "closed";

      /** Helpers hidden under a closed fold. */
      hidden?: number;

      /** Alt+<n> shortcut, for the first nine agents in the tree. */
      n?: number;
    };

export type AgentRow = Extract<RailRow, { kind: "agent" }>;

export interface RailOptions {
  /** Agent shown in the current window; it never counts as having unread output. */
  activeId?: string;

  /** Folds the user opened (true) or closed (false). Others follow the team's activity. */
  folds?: Record<string, boolean>;
}

/**
 * Approvals and errors from any agent, plus new output from top-level agents
 * (helpers report to their lead, so their replies don't need the user).
 */
export function attention(a: AgentSnapshot, all: AgentSnapshot[], activeId?: string): Attention | undefined {
  if (a.pendingPermission) {
    return "approve";
  }

  if (a.state === "error") {
    return "error";
  }

  const root = !a.parentId || !all.some((p) => p.id === a.parentId);

  if (root && a.id !== activeId && a.unread > 0 && !BUSY.has(a.state)) {
    return "new";
  }

  return undefined;
}

/** "Needs you" section on top, then each team as a tree: lead first, its helpers indented below. */
export function railRows(agents: AgentSnapshot[], opts: RailOptions = {}): RailRow[] {
  const rows: RailRow[] = [];
  const children        = (id: string) => agents.filter((x) => x.parentId === id);
  const descendants     = (id: string): AgentSnapshot[] => children(id).flatMap((c) => [c, ...descendants(c.id)]);
  const needs           = agents.map((a) => ({ a, reason: attention(a, agents, opts.activeId) })).filter((x) => x.reason);

  if (needs.length) {
    rows.push({ kind: "header", key: "h:needs", label: "NEEDS YOU", count: needs.length, tone: "warn" });

    for (const { a, reason } of needs) {
      rows.push({ kind: "agent", key: `n:${a.id}`, agent: a, depth: 0, reason });
    }

    rows.push({ kind: "gap", key: "gap" });
  }

  rows.push({ kind: "header", key: "h:agents", label: "AGENTS", count: agents.length, tone: "muted" });

  let shortcut = 0;
  const n      = () => (shortcut < 9 ? ++shortcut : undefined);

  const add = (a: AgentSnapshot, depth: number) => {
    const sub = descendants(a.id);

    if (!sub.length) {
      return void rows.push({ kind: "agent", key: `t:${a.id}`, agent: a, depth, n: n() });
    }

    // Quiet teams fold up on their own and open again when a helper gets busy, needs approval or is being viewed.
    const lively = sub.some(
      (x) => BUSY.has(x.state) || x.pendingPermission || x.state === "error" || x.id === opts.activeId,
    );

    const open = opts.folds?.[a.id] ?? lively;

    rows.push({
      kind:  "agent",
      key:   `t:${a.id}`,
      agent: a,
      depth,
      fold:   open ? "open" : "closed",
      hidden: open ? undefined : sub.length,
      n:      n(),
    });

    if (open) {
      for (const c of children(a.id)) {
        add(c, depth + 1);
      }
    }
  };

  for (const a of agents.filter((x) => !x.parentId || !agents.some((p) => p.id === x.parentId))) {
    add(a, 0);
  }

  return rows;
}

/** Step the keyboard cursor to the previous/next agent row. */
export function moveRailCursor(rows: RailRow[], key: string | undefined, dir: 1 | -1): string | undefined {
  const agentRows = rows.filter((r) => r.kind === "agent");

  if (!agentRows.length) {
    return undefined;
  }

  const i = agentRows.findIndex((r) => r.key === key);

  if (i < 0) {
    return agentRows[0]!.key;
  }

  return agentRows[Math.max(0, Math.min(agentRows.length - 1, i + dir))]!.key;
}

const REASON: Record<Attention, { label: string; color: string }> = {
  approve: { label: "approve", color: theme.warn },
  error:   { label: "error", color: theme.err },
  new:     { label: "new", color: theme.info },
};

export interface AgentRailProps {
  rows: RailRow[];
  activeId?: string;

  /** Keyboard focus is on the rail (Ctrl+B); the cursor row is highlighted. */
  focused: boolean;
  cursor?: string;
  height: number;
  iconMode: IconMode;
  frame: number;

  /** Click on an agent row. */
  onOpen: (row: AgentRow) => void;

  /** Click on a ▾/▸ fold. */
  onFold: (row: AgentRow) => void;
  press?: Press;
}

/** Sidebar listing every agent grouped by team, with the agents that need the user on top. */
export function AgentRail({
  rows,
  activeId,
  focused,
  cursor,
  height,
  iconMode,
  frame,
  onOpen,
  onFold,
  press,
}: AgentRailProps) {
  const ascii         = iconMode === "ascii";
  const inner         = RAIL_WIDTH - 2; // border + right padding
  const hintRows      = focused ? 2 : 0;
  const visible       = Math.max(1, height - hintRows);
  const maxTop        = Math.max(0, rows.length - visible);
  const [top, setTop] = useState(0);
  const cursorIdx     = rows.findIndex((r) => r.key === cursor);

  // Scroll so the keyboard cursor stays visible.
  useEffect(() => {
    if (!focused || cursorIdx < 0) {
      return;
    }

    if (cursorIdx < top) {
      setTop(cursorIdx);
    } else if (cursorIdx >= top + visible) {
      setTop(cursorIdx - visible + 1);
    }
  }, [focused, cursorIdx, top, visible]);

  useWheel((dir, e) => {
    if (e.x >= RAIL_WIDTH) {
      return;
    }

    setTop((t) => Math.max(0, Math.min(maxTop, t + (dir === "up" ? -1 : 1))));
  });

  const start = Math.min(top, maxTop);

  return (
    <Box
      flexDirection="column"
      width={RAIL_WIDTH}
      height={height}
      flexShrink={0}
      overflow="hidden"
      borderStyle="single"
      borderTop={false}
      borderBottom={false}
      borderLeft={false}
      borderColor={focused ? theme.fox : theme.muted}
      paddingRight={1}
    >
      <Box flexDirection="column" height={visible} overflow="hidden">
        {rows.length <= 1 ? <Text color={theme.muted}>No agents yet</Text> : null}
        {rows.slice(start, start + visible).map((r) => {
          if (r.kind === "gap") {
            return <Text key={r.key}> </Text>;
          }

          if (r.kind === "header") {
            return (
              <Box key={r.key} width={inner}>
                <Text bold color={r.tone === "warn" ? theme.warn : theme.muted} wrap="truncate">
                  {r.tone === "warn" ? (ascii ? "! " : "⚑ ") : ""}
                  {r.label} {r.count}
                </Text>
                <Box flexGrow={1} />
                {r.key === "h:needs" ? (
                  <Clickable onClick={press && (() => press("g", { ctrl: true }))}>
                    <Text color={theme.accent}>^G</Text>
                  </Clickable>
                ) : (
                  <>
                    <Clickable onClick={press && (() => press("k", { ctrl: true }))}>
                      <Text color={theme.accent}>^K</Text>
                    </Clickable>
                    <Text> </Text>
                    <Clickable onClick={press && (() => press("b", { ctrl: true }))}>
                      <Text color={theme.accent}>^B</Text>
                    </Clickable>
                  </>
                )}
              </Box>
            );
          }

          const a         = r.agent;
          const active    = a.id === activeId && !r.reason;
          const selected  = focused && r.key === cursor;
          const foldGlyph = r.fold === "open" ? (ascii ? "v" : "▾") : r.fold === "closed" ? (ascii ? ">" : "▸") : " ";

          return (
            <Box key={r.key} width={inner}>
              <Text color={theme.muted}>{r.n ?? " "} </Text>
              <Text>{"  ".repeat(r.depth)}</Text>
              {r.fold ? (
                <Clickable flexShrink={0} onClick={() => onFold(r)}>
                  <Text color={theme.muted}>{foldGlyph}</Text>
                </Clickable>
              ) : (
                <Text> </Text>
              )}
              <Clickable flexGrow={1} onClick={() => onOpen(r)}>
                <Text inverse={selected} color={active ? theme.fox : undefined} bold={active} wrap="truncate">
                  {" "}
                  <StateDot agent={a} iconMode={iconMode} frame={frame} /> {a.name}
                </Text>
                <Box flexGrow={1} />
                <Box flexShrink={0}>
                  {r.reason ? (
                    <Text color={REASON[r.reason].color}> {REASON[r.reason].label}</Text>
                  ) : r.hidden ? (
                    <Text color={theme.muted}> +{r.hidden}</Text>
                  ) : null}
                </Box>
              </Clickable>
            </Box>
          );
        })}
      </Box>
      {focused ? (
        <Box flexDirection="column" height={hintRows}>
          <Hints
            items={[
              { keys: "Enter", label: "open", onPress: press && (() => press("", { return: true })) },
              { keys: "←→", label: "fold" },
              { keys: "Esc", label: "back", onPress: press && (() => press("", { escape: true })) },
            ]}
          />
        </Box>
      ) : null}
    </Box>
  );
}
