import { useEffect, useState } from "react";
import { Box, Text } from "ink";
import type { AgentSnapshot } from "../core/types";
import type { GroupBy } from "../commands/types";
import { theme, stateColor } from "./theme";
import type { IconMode } from "./icons";
import { Clickable, Hints, useWheel, type Press } from "./Clickable";
import { BUSY_STATES } from "./shared";
import { orderAgents } from "./StatusBoard";

/** Columns the rail takes, including its right border. */
export const RAIL_WIDTH = 26;

/** Busy spinner, `!` for a pending approval, `x` for an error, `·` otherwise. */
export function StateDot({ agent, iconMode, frame }: { agent: AgentSnapshot; iconMode: IconMode; frame: number }) {
  if (agent.pendingPermission) {
    return <Text color={theme.warn}>!</Text>;
  }

  if (BUSY_STATES.has(agent.state)) {
    return <Text color={stateColor[agent.state]}>{iconMode === "emoji" ? "●◐◓◑"[frame % 4] : "*+"[frame % 2]}</Text>;
  }

  if (agent.state === "error") {
    return <Text color={theme.err}>x</Text>;
  }

  return <Text color={theme.muted}>·</Text>;
}

/** Why an agent sits in the "needs you" section. */
export type Attention = "approve" | "error" | "paused" | "new";

export type RailRow =
  | {
      kind: "header";
      key: string;
      label: string;
      count: number;
      tone: "warn" | "muted";

      /** A group inside the agents section (group-by modes other than team). */
      sub?: boolean;
    }
  | { kind: "gap"; key: string }
  | {
      kind: "agent";

      /** Unique per row: an agent can show up in "needs you", "pinned" and the tree. */
      key: string;
      agent: AgentSnapshot;
      depth: number;
      reason?: Attention;

      /** Set when the agent has helpers (team mode). */
      fold?: "open" | "closed";

      /** Helpers hidden under a closed fold. */
      hidden?: number;

      /** Alt+<n> shortcut, for the first nine agents. */
      n?: number;

      /** Row in the archived section. */
      archived?: boolean;
    };

export type AgentRow = Extract<RailRow, { kind: "agent" }>;

export interface RailOptions {
  /** Agent shown in the current window; it never counts as having unread output. */
  activeId?: string;

  /** Folds the user opened (true) or closed (false). Others follow the team's activity. */
  folds?: Record<string, boolean>;
  groupBy?: GroupBy;

  /** List the archived agents instead of just counting them. */
  showArchived?: boolean;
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

  // Waiting for a stopped sandbox: a message to it asks how to go on.
  if (a.paused) {
    return "paused";
  }

  const root = !a.parentId || !all.some((p) => p.id === a.parentId);

  if (root && a.id !== activeId && a.unread > 0 && !BUSY_STATES.has(a.state)) {
    return "new";
  }

  return undefined;
}

/** Agents that are archived themselves or sit in an archived team. */
export function archivedIds(agents: AgentSnapshot[]): Set<string> {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const out  = new Set<string>();

  for (const a of agents) {
    for (
      let x: AgentSnapshot | undefined = a, hops = 0;
      x && hops < 50;
      x = x.parentId ? byId.get(x.parentId) : undefined, hops++
    ) {
      if (x.archived) {
        out.add(a.id);
        break;
      }
    }
  }

  return out;
}

const STATE_GROUPS = ["waiting", "error", "working", "idle", "stopped"];

/** The group an agent falls in for a group-by mode other than team. */
function bucketOf(a: AgentSnapshot, by: Exclude<GroupBy, "team">): string {
  switch (by) {
    case "state":
      return a.pendingPermission
        ? "waiting"
        : a.state === "error"
          ? "error"
          : BUSY_STATES.has(a.state)
            ? "working"
            : a.state === "stopped"
              ? "stopped"
              : "idle";
    case "provider":
      return a.provider;
    case "group":
      return a.group ?? "";
    case "worktree":
      return a.worktree ?? "";
  }
}

const bucketLabel = (name: string, by: Exclude<GroupBy, "team">) =>
  name ? name : by === "group" ? "ungrouped" : "shared workspace";

/**
 * "Needs you" on top, then pinned agents, then every other agent as a team tree
 * (lead first, its helpers indented below) or in groups, and archived agents last.
 */
export function railRows(agents: AgentSnapshot[], opts: RailOptions = {}): RailRow[] {
  const rows: RailRow[] = [];
  const by              = opts.groupBy ?? "team";
  const archived        = archivedIds(agents);
  const live            = agents.filter((a) => !archived.has(a.id));
  const children        = (id: string) => live.filter((x) => x.parentId === id);
  const descendants     = (id: string): AgentSnapshot[] => children(id).flatMap((c) => [c, ...descendants(c.id)]);

  // The first nine agents get Alt+<n>; an agent listed twice keeps one number.
  const numbers = new Map<string, number>();

  const n = (a: AgentSnapshot) => {
    if (!numbers.has(a.id) && numbers.size < 9) {
      numbers.set(a.id, numbers.size + 1);
    }

    return numbers.get(a.id);
  };

  const needs = agents.map((a) => ({ a, reason: attention(a, agents, opts.activeId) })).filter((x) => x.reason);

  if (needs.length) {
    rows.push({ kind: "header", key: "h:needs", label: "NEEDS YOU", count: needs.length, tone: "warn" });

    for (const { a, reason } of needs) {
      rows.push({ kind: "agent", key: `n:${a.id}`, agent: a, depth: 0, reason });
    }

    rows.push({ kind: "gap", key: "gap:needs" });
  }

  const pinned = live.filter((a) => a.pinned);

  if (pinned.length) {
    rows.push({ kind: "header", key: "h:pinned", label: "PINNED", count: pinned.length, tone: "muted" });

    for (const a of pinned) {
      rows.push({ kind: "agent", key: `p:${a.id}`, agent: a, depth: 0, n: n(a) });
    }

    rows.push({ kind: "gap", key: "gap:pinned" });
  }

  rows.push({ kind: "header", key: "h:agents", label: "AGENTS", count: live.length, tone: "muted" });

  if (by === "team") {
    const add = (a: AgentSnapshot, depth: number) => {
      const sub = descendants(a.id);

      if (!sub.length) {
        return void rows.push({ kind: "agent", key: `t:${a.id}`, agent: a, depth, n: n(a) });
      }

      // Quiet teams fold up on their own and open again when a helper gets busy, needs approval or is being viewed.
      const lively = sub.some(
        (x) => BUSY_STATES.has(x.state) || x.pendingPermission || x.state === "error" || x.id === opts.activeId,
      );

      const open = opts.folds?.[a.id] ?? lively;

      rows.push({
        kind:  "agent",
        key:   `t:${a.id}`,
        agent: a,
        depth,
        fold:   open ? "open" : "closed",
        hidden: open ? undefined : sub.length,
        n:      n(a),
      });

      if (open) {
        for (const c of children(a.id)) {
          add(c, depth + 1);
        }
      }
    };

    for (const a of live.filter((x) => !x.parentId || !live.some((p) => p.id === x.parentId))) {
      add(a, 0);
    }
  } else {
    const ordered = orderAgents(live);
    const names   = [...new Set(ordered.map((a) => bucketOf(a, by)))];

    // States in a fixed order, everything else alphabetically with the unnamed bucket last.
    if (by === "state") {
      names.sort((x, y) => STATE_GROUPS.indexOf(x) - STATE_GROUPS.indexOf(y));
    } else {
      names.sort((x, y) => (!x ? 1 : !y ? -1 : x.localeCompare(y)));
    }

    for (const name of names) {
      const members = ordered.filter((a) => bucketOf(a, by) === name);

      rows.push({
        kind:  "header",
        key:   `g:${name}`,
        label: bucketLabel(name, by),
        count: members.length,
        tone:  "muted",
        sub:   true,
      });

      for (const a of members) {
        rows.push({ kind: "agent", key: `t:${a.id}`, agent: a, depth: 0, n: n(a) });
      }
    }
  }

  const gone = agents.filter((a) => archived.has(a.id));

  if (gone.length) {
    rows.push({ kind: "gap", key: "gap:archived" });
    rows.push({ kind: "header", key: "h:archived", label: "ARCHIVED", count: gone.length, tone: "muted" });

    if (opts.showArchived) {
      for (const a of gone) {
        rows.push({ kind: "agent", key: `a:${a.id}`, agent: a, depth: 0, archived: true });
      }
    }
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

/** Label and colour for why an agent needs the user (rail and switcher). */
export const REASON: Record<Attention, { label: string; color: string }> = {
  approve: { label: "approve", color: theme.warn },
  error:   { label: "error", color: theme.err },
  paused:  { label: "paused", color: theme.warn },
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
  groupBy?: GroupBy;
  showArchived?: boolean;

  /** Click on an agent row (double click while the rail has focus). */
  onOpen: (row: AgentRow) => void;

  /** Click on an agent row while the rail has focus: move the cursor there. */
  onSelect?: (row: AgentRow) => void;

  /** Click on a ▾/▸ fold. */
  onFold: (row: AgentRow) => void;

  /** Click on the group-by mode (same as `g`). */
  onCycleGroup?: () => void;

  /** Click on the archived header. */
  onToggleArchived?: () => void;
  press?: Press;
}

/** Sidebar listing every agent grouped by team (or state, provider, group, worktree), with the agents that need the user on top. */
export function AgentRail({
  rows,
  activeId,
  focused,
  cursor,
  height,
  iconMode,
  frame,
  groupBy = "team",
  showArchived,
  onOpen,
  onSelect,
  onFold,
  onCycleGroup,
  onToggleArchived,
  press,
}: AgentRailProps) {
  const ascii         = iconMode === "ascii";
  const inner         = RAIL_WIDTH - 2; // border + right padding
  const hintRows      = focused ? 4 : 0;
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

  const header = (r: Extract<RailRow, { kind: "header" }>) => {
    if (r.sub) {
      return (
        <Text color={theme.accent} wrap="truncate">
          {ascii ? "- " : "─ "}
          {r.label} <Text color={theme.muted}>{r.count}</Text>
        </Text>
      );
    }

    const title = (
      <Text bold color={r.tone === "warn" ? theme.warn : theme.muted} wrap="truncate">
        {r.tone === "warn" ? (ascii ? "! " : "⚑ ") : ""}
        {r.label} {r.count}
      </Text>
    );

    if (r.key === "h:archived") {
      return (
        <Clickable flexGrow={1} onClick={onToggleArchived}>
          {title}
          <Text color={theme.muted}> {showArchived ? (ascii ? "v" : "▾") : ascii ? ">" : "▸"}</Text>
        </Clickable>
      );
    }

    return (
      <>
        {title}
        <Box flexGrow={1} />
        {r.key === "h:needs" ? (
          <Clickable onClick={press && (() => press("g", { ctrl: true }))}>
            <Text color={theme.accent}>^G</Text>
          </Clickable>
        ) : r.key === "h:agents" ? (
          <>
            <Clickable onClick={onCycleGroup}>
              <Text color={theme.info}>{groupBy}</Text>
            </Clickable>
            <Text> </Text>
            <Clickable onClick={press && (() => press("k", { ctrl: true }))}>
              <Text color={theme.accent}>^K</Text>
            </Clickable>
            <Text> </Text>
            <Clickable onClick={press && (() => press("b", { ctrl: true }))}>
              <Text color={theme.accent}>^B</Text>
            </Clickable>
          </>
        ) : null}
      </>
    );
  };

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
        {rows.every((r) => r.kind !== "agent") && !rows.some((r) => r.key === "h:archived") ? (
          <Text color={theme.muted}>No agents yet</Text>
        ) : null}
        {rows.slice(start, start + visible).map((r) => {
          if (r.kind === "gap") {
            return <Text key={r.key}> </Text>;
          }

          if (r.kind === "header") {
            return (
              <Box key={r.key} width={inner}>
                {header(r)}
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
              <Clickable
                flexGrow={1}
                onClick={() => (focused && onSelect ? onSelect(r) : onOpen(r))}
                onDoubleClick={() => onOpen(r)}
              >
                <Text
                  inverse={selected}
                  color={active ? theme.fox : r.archived ? theme.muted : undefined}
                  bold={active}
                  wrap="truncate"
                >
                  {" "}
                  <StateDot agent={a} iconMode={iconMode} frame={frame} /> {a.name}
                  {a.sandboxed ? <Text color={theme.muted}>{ascii ? " #" : " 🔒"}</Text> : null}
                  {a.purpose ? <Text color={theme.muted}> · {a.purpose}</Text> : null}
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
              { keys: "p", label: "pin", onPress: press && (() => press("p")) },
              { keys: "r", label: "rename", onPress: press && (() => press("r")) },
              { keys: "z", label: "archive", onPress: press && (() => press("z")) },
              { keys: "g", label: "group", onPress: press && (() => press("g")) },
              { keys: "Esc", label: "back", onPress: press && (() => press("", { escape: true })) },
            ]}
          />
        </Box>
      ) : null}
    </Box>
  );
}
