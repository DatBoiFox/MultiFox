import { Box, Text } from "ink";
import type { AgentSnapshot } from "../core/types";
import { theme, stateColor } from "./theme";
import type { IconMode } from "./icons";
import { Clickable, Hints, type Press } from "./Clickable";
import { StateDot, archivedIds, attention, type Attention } from "./AgentRail";
import { orderAgents } from "./StatusBoard";
import type { Line } from "./SessionView";

const BUSY = new Set(["thinking", "tool", "starting"]);

/** Columns the list takes when there is room for a preview next to it. */
const listWidthFor = (width: number) => Math.min(44, Math.max(28, Math.floor(width * 0.45)));

/**
 * How well `term` matches `text`: a substring beats a scattered subsequence, and
 * matches at the start of a word score higher. Undefined when it doesn't match.
 */
export function fuzzyScore(term: string, text: string): number | undefined {
  const t = text.toLowerCase();
  const q = term.toLowerCase();

  if (!q) {
    return 0;
  }

  const wordStart = (i: number) => i === 0 || /[^a-z0-9]/.test(t[i - 1]!);
  const at        = t.indexOf(q);

  if (at >= 0) {
    return 100 + q.length * 10 - at + (wordStart(at) ? 50 : 0);
  }

  let score = 0;
  let from  = 0;
  let prev  = -2;

  for (const ch of q) {
    const i = t.indexOf(ch, from);

    if (i < 0) {
      return undefined;
    }

    score += (i === prev + 1 ? 5 : 1) + (wordStart(i) ? 3 : 0);
    prev = i;
    from = i + 1;
  }

  return score;
}

export interface SwitcherMatch {
  agent: AgentSnapshot;
  reason?: Attention;
  archived?: boolean;
}

/** Words an agent can be found by besides its name: provider:model, task, state, group and why it needs the user. */
function fields(a: AgentSnapshot, reason?: Attention, archived?: boolean): Array<[string, number]> {
  const state = [a.state, BUSY.has(a.state) ? "busy" : "", a.role, a.pinned ? "pinned" : "", archived ? "archived" : ""]
    .filter(Boolean)
    .join(" ");

  const why = reason === "approve" ? "approve approval pending" : reason === "new" ? "new unread" : (reason ?? "");

  return [
    [a.name, 3],
    [`${a.provider}:${a.model}`, 1],
    [a.task ?? "", 1],
    [state, 1],
    [why, 1],
    [[a.group, a.worktree].filter(Boolean).join(" "), 1],
  ];
}

/**
 * Agents matching every word of the query, best match first. Without a query the
 * agents that need the user come first, then pinned ones, the rest in tree order and archived ones last.
 */
export function switcherMatches(agents: AgentSnapshot[], query: string, activeId?: string): SwitcherMatch[] {
  const archived = archivedIds(agents);

  const base: SwitcherMatch[] = orderAgents(agents).map(({ depth: _depth, ...a }) => ({
    agent:    a as AgentSnapshot,
    reason:   attention(a, agents, activeId),
    archived: archived.has(a.id) || undefined,
  }));

  const rank    = (m: SwitcherMatch) => (m.reason ? 0 : m.archived ? 3 : m.agent.pinned ? 1 : 2);
  const ordered = [0, 1, 2, 3].flatMap((r) => base.filter((m) => rank(m) === r));
  const terms   = query.trim().split(/\s+/).filter(Boolean);

  if (!terms.length) {
    return ordered;
  }

  const scored: Array<SwitcherMatch & { score: number }> = [];

  for (const m of ordered) {
    let score = 0;

    for (const term of terms) {
      const best = Math.max(
        ...fields(m.agent, m.reason, m.archived).map(([text, weight]) => (fuzzyScore(term, text) ?? -1) * weight),
      );

      if (best < 0) {
        score = -1;
        break;
      }

      score += best;
    }

    if (score >= 0) {
      scored.push({ ...m, score });
    }
  }

  // Stable sort keeps the default order among equal scores.
  return scored.sort((a, b) => b.score - a.score).map(({ score: _score, ...m }) => m);
}

const REASON: Record<Attention, { label: string; color: string }> = {
  approve: { label: "approve", color: theme.warn },
  error:   { label: "error", color: theme.err },
  new:     { label: "new", color: theme.info },
};

export interface SwitcherProps {
  matches: SwitcherMatch[];
  selected: number;
  query: string;

  /** Transcript lines of the selected agent, already wrapped to `previewWidth(width)`. */
  preview: Line[];
  width: number;
  height: number;
  iconMode: IconMode;
  frame: number;

  /** Click on a row. */
  onSelect?: (index: number) => void;
  press?: Press;
}

/** Columns the preview gets at this width; 0 when it doesn't fit next to the list. */
export function previewWidth(width: number): number {
  const rest = width - listWidthFor(width) - 3;

  return rest >= 30 ? rest : 0;
}

/** Ctrl+K: fuzzy agent switcher with the selected agent's latest output on the right. */
export function Switcher({
  matches,
  selected,
  query,
  preview,
  width,
  height,
  iconMode,
  frame,
  onSelect,
  press,
}: SwitcherProps) {
  const pw        = previewWidth(width);
  const listWidth = pw ? listWidthFor(width) : width;
  const listRows  = Math.max(1, height - 3);

  // Scroll the list so the selection stays visible.
  const top = Math.max(0, Math.min(selected - listRows + 1, matches.length - listRows));
  const sel = matches[selected];

  return (
    <Box flexDirection="column" height={height}>
      <Text>
        <Text bold color={theme.fox}>
          Switch agent
        </Text>
        <Text color={theme.muted}>
          {" "}
          · {matches.length} {query ? "matching" : matches.length === 1 ? "agent" : "agents"} · search by name,
          provider, task or state
        </Text>
      </Text>
      <Box height={listRows + 1} overflow="hidden">
        <Box flexDirection="column" width={listWidth} flexShrink={0} paddingTop={1}>
          {matches.length ? null : (
            <Text color={theme.muted}>
              {query ? `No agent matches "${query}"` : "No agents yet. Ctrl+N starts one."}
            </Text>
          )}
          {matches.slice(top, top + listRows).map((m, i) => {
            const idx = top + i;
            const a   = m.agent;
            const on  = idx === selected;

            return (
              <Clickable
                key={a.id}
                width={listWidth}
                onClick={() => onSelect?.(idx)}
                onDoubleClick={press && (() => press("", { return: true }))}
              >
                <Text inverse={on} wrap="truncate">
                  {on ? "›" : " "} <StateDot agent={a} iconMode={iconMode} frame={frame} />{" "}
                  <Text bold={on}>{a.name}</Text>
                  <Text color={theme.muted}>
                    {" "}
                    {a.provider}:{a.model}
                  </Text>
                </Text>
                <Box flexGrow={1} />
                <Box flexShrink={0}>
                  {m.reason ? (
                    <Text color={REASON[m.reason].color}> {REASON[m.reason].label}</Text>
                  ) : m.archived ? (
                    <Text color={theme.muted}> archived</Text>
                  ) : (
                    <Text color={stateColor[a.state]}> {a.state}</Text>
                  )}
                </Box>
              </Clickable>
            );
          })}
        </Box>
        {pw ? (
          <Box
            flexDirection="column"
            width={pw + 2}
            marginLeft={1}
            borderStyle="single"
            borderTop={false}
            borderBottom={false}
            borderRight={false}
            borderColor={theme.muted}
            paddingLeft={1}
            overflow="hidden"
          >
            {sel ? (
              <>
                <Text wrap="truncate">
                  <Text bold color={theme.fox}>
                    {sel.agent.name}
                  </Text>
                  <Text color={theme.muted}>
                    {" "}
                    · {sel.agent.state}
                    {sel.agent.task ? ` · ${sel.agent.task}` : ""}
                  </Text>
                </Text>
                {preview.length ? (
                  preview.slice(-listRows).map((l, i) => (
                    <Text key={i} color={l.color} dimColor={l.dim} bold={l.bold} wrap="truncate">
                      {l.text || " "}
                    </Text>
                  ))
                ) : (
                  <Text color={theme.muted}>No output yet</Text>
                )}
              </>
            ) : null}
          </Box>
        ) : null}
      </Box>
      <Hints
        items={[
          { keys: "↑↓", label: "select" },
          { keys: "Enter", label: "open", onPress: press && (() => press("", { return: true })) },
          { keys: "Ctrl+G", label: "next that needs you", onPress: press && (() => press("g", { ctrl: true })) },
          { keys: "Esc", label: "close", onPress: press && (() => press("", { escape: true })) },
        ]}
      />
    </Box>
  );
}
