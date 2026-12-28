import { Box, Text } from "ink";
import type { ContextReport, McpContext } from "../core/context-report";
import { contextPercent } from "../core/tokens";
import { cleanLabel } from "../core/sanitize";
import { Clickable, Hints, type Press } from "./Clickable";
import { fit } from "./shared";
import { contextChip, formatTokens, theme } from "./theme";

/** One row on screen, as coloured pieces. */
export type ContextLine = Array<{ text: string; color?: string; bold?: boolean }>;

const heading = (text: string): ContextLine => [{ text, color: theme.fox, bold: true }];

/** One colour per category, in the order they come; red is left for problems. */
const PART_COLORS = [
  theme.info,
  theme.tool,
  theme.user,
  theme.ok,
  theme.accent,
  theme.fox,
  theme.foxCream,
  theme.foxDark,
];

const CELLS   = 100;
const PER_ROW = 10;

const percent = (tokens: number, window: number): string => {
  const pct = (tokens / window) * 100;

  return `${pct > 0 && pct < 0.1 ? "<0.1" : pct.toFixed(1).replace(/\.0$/, "")}%`;
};

/**
 * The window as 100 squares: the parts in order, then free space, then the part compaction keeps
 * free. Every part gets at least one square, so small ones stay visible.
 */
export function contextCells(r: ContextReport): Array<number | "free" | "buffer"> {
  const window = r.window ?? 0;
  const count  = (tokens: number) => (tokens > 0 ? Math.max(1, Math.round((tokens / window) * CELLS)) : 0);
  const used   = r.parts.flatMap((p, i) => Array<number>(Math.min(CELLS, count(p.tokens))).fill(i)).slice(0, CELLS);
  const buffer = Math.min(CELLS - used.length, count(r.buffer ?? 0));

  return [
    ...used,
    ...Array<"free">(CELLS - used.length - buffer).fill("free"),
    ...Array<"buffer">(buffer).fill("buffer"),
  ];
}

/** The grid with the totals and the legend beside it. */
function overview(r: ContextReport, width: number, ascii: boolean): ContextLine[] {
  const mark   = ascii ? { used: "#", free: ".", buffer: "x" } : { used: "■", free: "□", buffer: "▒" };
  const color  = (i: number) => PART_COLORS[i % PART_COLORS.length]!;
  const window = r.window;
  const size   = (tokens: number) => `${formatTokens(tokens)}${window ? ` (${percent(tokens, window)})` : ""}`;

  const entry = (sign: string, c: string, label: string, tokens: number): ContextLine => [
    { text: `${sign} `, color: c },
    { text: `${cleanLabel(label)}: ` },
    { text: size(tokens), color: theme.muted },
  ];

  const legend: ContextLine[] = [
    window
      ? [
          {
            text:  `${formatTokens(r.total)} / ${formatTokens(window)} tokens (${contextPercent(r.total, window)}%)`,
            color: contextChip(r.total, window)?.color,
            bold:  true,
          },
        ]
      : [
          { text: r.total ? `${formatTokens(r.total)} tokens in use` : "No context size reported yet" },
          { text: " · window size unknown (try /model refresh)", color: theme.muted },
        ],
    [],
  ];

  if (r.parts.length) {
    legend.push([{ text: `${r.estimated ? "Estimated tokens" : "Tokens"} by category`, color: theme.muted }]);
    legend.push(...r.parts.map((p, i) => entry(mark.used, color(i), p.label, p.tokens)));
  }

  if (window) {
    const buffer = r.buffer ?? 0;

    legend.push(entry(mark.free, theme.muted, "Free space", Math.max(0, window - r.total - buffer)));

    if (buffer) {
      legend.push(entry(mark.buffer, theme.muted, "Auto-compact buffer", buffer));
    }
  }

  // Without a window there is nothing to draw to scale, and a narrow screen has no room for it.
  if (!window || !r.parts.length || width < 56) {
    return legend;
  }

  const cells = contextCells(r);

  return Array.from({ length: Math.max(CELLS / PER_ROW, legend.length) }, (_, row): ContextLine => {
    const line = cells.slice(row * PER_ROW, (row + 1) * PER_ROW);

    const grid = line.map((c) =>
      typeof c === "number" ? { text: `${mark.used} `, color: color(c) } : { text: `${mark[c]} `, color: theme.muted },
    );

    return [...(grid.length ? grid : [{ text: " ".repeat(PER_ROW * 2) }]), { text: "  " }, ...(legend[row] ?? [])];
  });
}

function mcpRow(m: McpContext, nameWidth: number, ascii: boolean): ContextLine {
  const ok   = m.status === "connected";
  const bad  = m.status === "failed" || m.status === "needs-auth";
  const mark = ok ? (ascii ? "+" : "●") : bad ? (ascii ? "x" : "✖") : ascii ? "-" : "○";

  const facts = [
    m.tools === undefined ? "" : `${m.tools} tool${m.tools === 1 ? "" : "s"}`,
    m.tools && m.loaded !== undefined && m.loaded < m.tools ? `${m.loaded} loaded` : "",
    m.tokens === undefined ? "" : `${formatTokens(m.tokens)} tokens`,
    m.error ? cleanLabel(m.error) : "",
  ].filter(Boolean);

  return [
    { text: `  ${mark} `, color: ok ? theme.ok : bad ? theme.err : theme.muted },
    { text: `${fit(cleanLabel(m.name), nameWidth - 2)} ` },
    { text: cleanLabel(m.status).padEnd(12), color: ok ? theme.ok : bad ? theme.err : theme.muted },
    { text: facts.join(" · "), color: theme.muted },
  ];
}

/** Everything under the title, one entry per row (the view shows the part that fits). `all` lists every entry. */
export function contextLines(
  r: ContextReport,
  width: number,
  { ascii = false, all = false }: { ascii?: boolean; all?: boolean } = {},
): ContextLine[] {
  const nameWidth = Math.max(16, Math.min(44, width - 42));
  const biggest   = (a: { tokens?: number }, b: { tokens?: number }) => (b.tokens ?? 0) - (a.tokens ?? 0);
  const plain     = (text: string): ContextLine => [{ text, color: theme.muted }];

  const row = (name: string, tokens?: number): ContextLine => [
    { text: `  ${fit(cleanLabel(name), nameWidth)} ` },
    { text: tokens === undefined ? "" : formatTokens(tokens).padStart(7), color: theme.accent },
  ];

  const lines = [...overview(r, width, ascii), []];

  if (r.note) {
    lines.push([{ text: cleanLabel(r.note), color: theme.warn }]);
  }

  if (r.budgeted) {
    lines.push(plain("This helper has a smaller budget than its model's window (limits.helperContextShare)"));
  }

  if (r.security) {
    lines.push([{ text: `⚠ ${r.security} (/capabilities, p: security settings)`, color: theme.warn }]);
  }

  if (r.compactsAt !== undefined) {
    lines.push(
      plain(
        r.compactsAt
          ? `Compacts by itself at ${formatTokens(r.compactsAt)}${r.window ? ` (${contextPercent(r.compactsAt, r.window)}%)` : ""}`
          : "Does not compact by itself; use /compact",
      ),
    );
  }

  if (r.sent || r.received) {
    lines.push(
      plain(
        `Whole session: ${formatTokens(r.sent)} sent · ${formatTokens(r.received)} received${r.cacheHitPct === undefined ? "" : ` · ${r.cacheHitPct}% of input from cache`}`,
      ),
    );
  }

  if (lines.at(-1)!.length) {
    lines.push([]);
  }

  lines.push(heading("MCP servers"));

  // Connected ones first; those that only wait for a sign-in are counted, not listed, on the short page.
  const up     = (m: McpContext) => Number(m.status === "connected");
  const shown  = [...r.mcp].sort((a, b) => up(b) - up(a)).filter((m) => all || m.status !== "needs-auth");
  const hidden = r.mcp.length - shown.length;

  lines.push(...shown.map((m) => mcpRow(m, nameWidth, ascii)));

  if (hidden) {
    lines.push(plain(`  ${hidden} more waiting for a sign-in`));
  } else if (!shown.length) {
    lines.push(plain("  None for this agent. /mcp lists and adds servers."));
  }

  const lists = (r.lists ?? []).filter((l) => l.items.length);

  if (!all) {
    const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
    const later = r.mcp.reduce((n, m) => n + (m.tools && m.loaded !== undefined ? m.tools - m.loaded : 0), 0);

    const facts = [
      later ? `${count(later, "MCP tool")} loaded on demand` : "",
      ...lists.map((l) => `${cleanLabel(l.title)}: ${l.items.length}`),
    ].filter(Boolean);

    if (facts.length) {
      lines.push([], plain(facts.join(" · ")));
    }

    return lines;
  }

  if (r.deferred?.length) {
    lines.push([], heading("Loaded only when needed (not counted)"), ...r.deferred.map((p) => row(p.label, p.tokens)));
  }

  for (const list of lists) {
    lines.push([], heading(list.title), ...[...list.items].sort(biggest).map((i) => row(i.name, i.tokens)));
  }

  return lines;
}

/** Rows left for the lines: the title takes one, the key hints one, or two where they wrap. */
export const contextRows = (height: number, width: number): number => Math.max(3, height - (width < 68 ? 3 : 2));

export interface ContextViewProps {
  report: ContextReport;

  /** List every server, skill and memory file instead of the short page. */
  all?: boolean;
  width: number;
  height: number;
  scroll: number;
  ascii?: boolean;
  press?: Press;
}

export function ContextView({ report, all, width, height, scroll, ascii, press }: ContextViewProps) {
  const lines = contextLines(report, width, { ascii, all });
  const rows  = contextRows(height, width);
  const start = Math.min(scroll, Math.max(0, lines.length - rows));
  const key   = (input: string) => press && (() => press(input));

  return (
    <Box flexDirection="column" height={height}>
      <Box>
        <Text bold color={theme.fox}>
          Context · {report.agent}{" "}
        </Text>
        <Clickable onClick={press && (() => press("m"))}>
          <Text color={theme.accent}>{cleanLabel(report.model)}</Text>
        </Clickable>
        {lines.length > rows ? <Text color={theme.muted}> · ↑/↓ or wheel scrolls</Text> : null}
      </Box>
      {lines.slice(start, start + rows).map((line, i) => (
        <Text key={i} wrap="truncate">
          {line.length
            ? line.map((s, j) => (
                <Text key={j} color={s.color} bold={s.bold}>
                  {s.text}
                </Text>
              ))
            : " "}
        </Text>
      ))}
      <Hints
        items={[
          { keys: "a", label: all ? "show less" : "show all", onPress: key("a") },
          { keys: "r", label: "refresh", onPress: key("r") },
          { keys: "c", label: "compact", onPress: key("c") },
          { keys: "h", label: "handoff", onPress: key("h") },
          { keys: "s", label: "MCP", onPress: key("s") },
          { keys: "Esc", label: "back", onPress: press && (() => press("", { escape: true })) },
        ]}
      />
    </Box>
  );
}
