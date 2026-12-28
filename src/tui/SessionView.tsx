import { Box, Text } from "ink";
import type { AgentRuntime } from "../core/agent-runtime";
import type { TranscriptEntry } from "../core/types";
import { theme, stateColor, formatDuration, formatTokens, shortPath, progressBar } from "./theme";
import { agentIcon, stateBadge, type IconMode } from "./icons";
import { Clickable } from "./Clickable";
import { BUSY_STATES, cellWidth } from "./shared";
import { cleanLabel, sanitizeTerminal } from "../core/sanitize";
import { deleteSummary, displayPath } from "../core/delete-list";

export interface Line {
  text: string;
  color?: string;
  dim?: boolean;
  bold?: boolean;
}

/**
 * Hard-wrap text to a width in terminal cells (a CJK character or an emoji takes two), preserving
 * explicit newlines; breaks at a space when there is one in the second half of the line.
 */
export function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  const w             = Math.max(1, width);

  for (const raw of text.split(/\r?\n/)) {
    let line       = "";
    let cells      = 0;
    let space      = -1; // index in `line` of the last space, and the cells before it
    let spaceCells = 0;

    for (const ch of raw) {
      const cw = cellWidth(ch);

      // A space that would overflow ends the line right here.
      if (ch === " " && cells + cw > w && line) {
        out.push(line);
        line  = "";
        cells = 0;
        space = -1;

        continue;
      }

      if (cells + cw > w && line) {
        if (space >= 0 && spaceCells >= w * 0.5) {
          out.push(line.slice(0, space));
          line = line.slice(space + 1);
          cells -= spaceCells + 1;
        } else {
          out.push(line);
          line  = "";
          cells = 0;
        }

        space = -1;
      }

      if (ch === " ") {
        space      = line.length;
        spaceCells = cells;
      }

      line += ch;
      cells += cw;
    }

    out.push(line);
  }

  return out;
}

/** One line about a tool call's input. Shown for approval too, so it is cleaned of every escape (no colours either). */
function summarize(input: unknown, max: number): string {
  if (input === undefined || input === null) {
    return "";
  }

  if (typeof input !== "object") {
    return sanitizeTerminal(String(input), { keepSgr: false }).slice(0, max);
  }

  const o = input as Record<string, unknown>;

  const key = ["command", "file_path", "path", "pattern", "url", "query", "prompt", "title", "text", "to"].find(
    (k) => typeof o[k] === "string",
  );

  const s = key ? String(o[key]) : JSON.stringify(input);

  return sanitizeTerminal(s, { keepSgr: false }).replace(/\s+/g, " ").slice(0, max);
}

type ThinkingDisplay = "collapsed" | "expanded" | "hidden";

export interface TranscriptOptions {
  /** Model thinking: one line, the full text, or nothing. */
  thinking: ThinkingDisplay;

  /** Provider progress notes (retries, compaction, subagents). */
  progress: boolean;
  nameOf: (id: string) => string;
}

/** Turn transcript entries into display lines. */
export function toLines(entries: TranscriptEntry[], width: number, opts: TranscriptOptions): Line[] {
  const lines: Line[] = [];

  const push = (text: string, style: Omit<Line, "text"> = {}, prefix = "", indent = "") => {
    wrap(text, Math.max(10, width - prefix.length)).forEach((l, i) =>
      lines.push({ text: (i === 0 ? prefix : indent) + l, ...style }),
    );
  };

  for (const e of entries) {
    switch (e.kind) {
      case "user":
        lines.push({ text: "" });
        push(e.text, { color: theme.user, bold: true }, "› ", "  ");
        break;
      case "message":
        push(e.text, { color: theme.info }, `✉ ${opts.nameOf(String(e.meta?.from ?? "?"))}: `, "  ");
        break;
      case "assistant":
        push(e.text, {}, "", "");
        break;
      case "thinking":
        if (opts.thinking === "expanded") {
          push(e.text, { dim: true }, "∴ ", "  ");
        } else if (opts.thinking === "collapsed") {
          push(`thinking… (${e.text.length} chars, Ctrl+O to show)`, { dim: true }, "∴ ");
        }

        break;
      case "tool_call":
        push(`${e.text}(${summarize(e.meta?.input, width - e.text.length - 6)})`, { color: theme.tool }, "⚙ ");
        break;
      case "tool_result": {
        const isErr = Boolean(e.meta?.isError);
        const all   = e.text.split(/\r?\n/);
        const shown = all.slice(0, 4).join("\n");

        push(
          shown + (all.length > 4 ? `\n… +${all.length - 4} lines` : ""),
          { dim: !isErr, color: isErr ? theme.err : undefined },
          "  ⎿ ",
          "    ",
        );

        break;
      }
      case "system":
        if (opts.progress || !e.meta?.progress) {
          push(e.text, { color: theme.muted }, "", "");
        }

        break;
      case "error":
        push(e.text, { color: theme.err }, "✖ ", "  ");
        break;
    }
  }

  return lines;
}

/** At most this many lines of a tool call's input in the approval box. */
const APPROVAL_LINES = 4;

type Pending = NonNullable<ReturnType<AgentRuntime["snapshot"]>["pendingPermission"]>;

/**
 * The tool call's input as the approval box shows it: every character, wrapped, at most
 * APPROVAL_LINES lines; what does not fit is counted on the last line, so nothing is cut silently.
 */
export function approvalDetail(input: unknown, width: number): string[] {
  const full            = summarize(input, 1_000_000);
  const w               = Math.max(20, width - 6);
  const lines: string[] = [];

  for (let i = 0; i < full.length && lines.length < APPROVAL_LINES; i += w) {
    lines.push(full.slice(i, i + w));
  }

  const shown = lines.reduce((n, l) => n + l.length, 0);

  if (shown < full.length) {
    const last = lines.pop() ?? "";
    const keep = last.slice(0, Math.max(0, w - 24));

    lines.push(`${keep} … +${full.length - shown + last.length - keep.length} more characters`);
  }

  return lines;
}

/** At most this many paths of a delete in the approval box; the transcript has the whole list. */
const DELETE_LINES = 8;

/** Rows the transcript keeps above the approval box, however tall the box would be. */
const MIN_TRANSCRIPT = 3;

/**
 * What a delete outside the working folders would remove, as the approval box shows it: a summary,
 * the first `room` paths, how many more there are, and what could not be listed.
 */
export function deleteLines(pending: Pending, cwd: string, room = DELETE_LINES): Line[] {
  const list = pending.deletes;

  if (!list) {
    return [];
  }

  const lines: Line[] = [];

  if (list.total) {
    lines.push({ text: `Would delete ${deleteSummary(list)}:`, color: theme.err });
  }

  for (const f of list.files.slice(0, room)) {
    lines.push({ text: `  ${cleanLabel(displayPath(f, cwd))}`, color: theme.muted });
  }

  const more = list.total - Math.min(list.files.length, room);

  if (more > 0) {
    lines.push({
      text:  `  … and ${list.atLeast ? "at least " : ""}${more} more (full list in the transcript above)`,
      color: theme.muted,
    });
  }

  if (!list.total && list.missing.length && !list.unknown.length) {
    lines.push({
      text:  `Nothing to delete: ${cleanLabel(list.missing.join(", "))} does not exist`,
      color: theme.muted,
    });
  }

  for (const u of list.unknown.slice(0, 2)) {
    lines.push({ text: `⚠ could not list the files: ${cleanLabel(u)}`, color: theme.warn });
  }

  for (const n of list.notes) {
    lines.push({ text: `  note: ${n}`, color: theme.muted });
  }

  return lines;
}

/**
 * Why the call is asked every time, above the buttons: it reaches outside the working folders, it
 * installs or downloads something, it reaches an address without https, what the security scan
 * found in the command, and that the tool itself can delete files.
 */
export function warningLines(pending: Pending): Line[] {
  const lines: Line[] = [];

  if (pending.outside !== undefined) {
    lines.push({
      text:  `⚠ outside the working folders (${cleanLabel(pending.outside)}): asked every time`,
      color: theme.warn,
    });
  }

  if (pending.install !== undefined) {
    lines.push({
      text:  `⚠ installs or downloads: ${cleanLabel(pending.install)}: asked every time`,
      color: theme.warn,
    });
  }

  if (pending.insecure !== undefined) {
    lines.push({
      text:  `⚠ not a secure site: ${cleanLabel(pending.insecure)}. The agent is trying to visit or download from it`,
      color: theme.warn,
    });
  }

  for (const w of pending.warnings ?? []) {
    lines.push({ text: `✖ security scan: this command ${cleanLabel(w)}`, color: theme.err });
  }

  if (pending.canDelete !== undefined) {
    lines.push({ text: `⚠ this tool can delete files (${cleanLabel(pending.canDelete)})`, color: theme.warn });
  }

  return lines;
}

/** Rows of the approval box around a delete's list of paths: border, title, input, warnings, buttons. */
function frameRows(pending: Pending, width: number): number {
  return 4 + approvalDetail(pending.input, width).length + warningLines(pending).length;
}

/**
 * Paths of a delete the approval box has room for in a view this tall: the buttons and a few
 * transcript rows always stay on screen, so the box can be answered on a short terminal too.
 */
export function deleteRoom(pending: Pending, width: number, height: number, cwd: string): number {
  const around = frameRows(pending, width) + deleteLines(pending, cwd, 0).length;

  return Math.max(1, Math.min(DELETE_LINES, height - 2 - MIN_TRANSCRIPT - around));
}

/** Rows of the approval box: border, title, the input, the warnings, the delete list, the buttons. */
function approvalRows(pending: Pending | undefined, width: number, height: number, cwd: string): number {
  return pending
    ? frameRows(pending, width) + deleteLines(pending, cwd, deleteRoom(pending, width, height, cwd)).length
    : 0;
}

/** Transcript rows a session view of this height has, below its two header lines. */
export function transcriptRows(height: number, pending: Pending | undefined, width: number, cwd = ""): number {
  return Math.max(MIN_TRANSCRIPT, height - 2 - approvalRows(pending, width, height, cwd));
}

export interface SessionViewProps {
  agent: AgentRuntime;
  width: number;
  height: number;
  scroll: number;
  iconMode: IconMode;
  frame: number;

  /** The transcript as toLines() renders it (the caller needs it too, for scrolling). */
  lines: Line[];
  onApprove?: (answer: "yes" | "no" | "always") => void;
}

export function SessionView({ agent, width, height, scroll, iconMode, frame, lines, onApprove }: SessionViewProps) {
  const s          = agent.snapshot();
  const bodyHeight = transcriptRows(height, s.pendingPermission, width, s.cwd);
  const maxScroll  = Math.max(0, lines.length - bodyHeight);
  const offset     = Math.min(scroll, maxScroll);
  const visible    = lines.slice(Math.max(0, lines.length - bodyHeight - offset), lines.length - offset);
  const busy       = BUSY_STATES.has(s.state);
  const spinner    = iconMode === "emoji" ? ["🐾", "  ", "🐾", "  "][frame % 4] : "-\\|/"[frame % 4];

  return (
    <Box flexDirection="column" height={height}>
      <Box>
        <Text color={theme.fox}>{agentIcon(s, iconMode)} </Text>
        <Text bold>{s.name}</Text>
        <Text color={theme.muted}>
          {" "}
          · {s.provider}:{s.model} ·{" "}
        </Text>
        <Text color={stateColor[s.state]}>
          {busy ? spinner + " " : stateBadge(s.state, iconMode) + " "}
          {s.state}
          {s.detail ? ` (${s.detail.slice(0, 40)})` : ""}
        </Text>
        <Text color={theme.muted}>
          {" "}
          · {formatDuration(s.activeMs)} · {formatTokens(s.inputTokens)}↑ {formatTokens(s.outputTokens)}↓
          {s.costUsd ? ` · $${s.costUsd.toFixed(3)}` : ""}
          {s.cacheHitPct !== undefined ? ` · cache ${s.cacheHitPct}%` : ""}
          {s.progress !== undefined ? ` · ${progressBar(s.progress, 8, iconMode === "ascii")} ${s.progress}%` : ""}
        </Text>
      </Box>
      <Text color={theme.muted} wrap="truncate">
        {s.purpose ? <Text italic>{s.purpose} · </Text> : null}
        {agent.worktree ? `⎇ ${agent.worktree.branch} · ` : ""}
        {shortPath(s.cwd, width - 30)}
        {s.task ? ` · task: ${s.task.slice(0, 40)}` : ""}
        {offset ? ` · ↑ scrolled ${offset} lines (PgDn/End)` : ""}
      </Text>
      <Box flexDirection="column" height={bodyHeight} overflow="hidden">
        {visible.map((l, i) => (
          <Text key={i} color={l.color} dimColor={l.dim} bold={l.bold} wrap="truncate">
            {l.text || " "}
          </Text>
        ))}
      </Box>
      {s.pendingPermission ? (
        <Box borderStyle="round" borderColor={theme.warn} flexDirection="column" paddingX={1}>
          <Text color={theme.warn} bold wrap="truncate">
            Allow {cleanLabel(s.pendingPermission.toolName)}?
          </Text>
          {approvalDetail(s.pendingPermission.input, width).map((l, i) => (
            <Text key={i} color={theme.muted} wrap="truncate">
              {l || " "}
            </Text>
          ))}
          {warningLines(s.pendingPermission).map((l, i) => (
            <Text key={`w${i}`} color={l.color} wrap="truncate">
              {l.text}
            </Text>
          ))}
          {deleteLines(s.pendingPermission, s.cwd, deleteRoom(s.pendingPermission, width, height, s.cwd)).map(
            (l, i) => (
              <Text key={`d${i}`} color={l.color} wrap="truncate">
                {l.text}
              </Text>
            ),
          )}
          <Box>
            <Clickable marginRight={1} onClick={() => onApprove?.("yes")}>
              <Text>
                <Text color={theme.ok}>[y]</Text> yes
              </Text>
            </Clickable>
            {s.pendingPermission.always ? (
              <Clickable marginRight={1} onClick={() => onApprove?.("always")}>
                <Text>
                  <Text color={theme.info}>[a]</Text> always for {cleanLabel(s.pendingPermission.always)} this session
                </Text>
              </Clickable>
            ) : null}
            <Clickable onClick={() => onApprove?.("no")}>
              <Text>
                <Text color={theme.err}>[n]</Text> no
              </Text>
            </Clickable>
          </Box>
        </Box>
      ) : null}
    </Box>
  );
}
