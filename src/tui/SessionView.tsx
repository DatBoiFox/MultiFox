import { Box, Text } from "ink";
import type { AgentRuntime } from "../core/agent-runtime";
import type { TranscriptEntry } from "../core/types";
import { theme, stateColor, formatDuration, formatTokens, shortPath, progressBar } from "./theme";
import { agentIcon, stateBadge, type IconMode } from "./icons";
import { Clickable } from "./Clickable";
import { cleanLabel, sanitizeTerminal } from "../core/sanitize";

export interface Line {
  text: string;
  color?: string;
  dim?: boolean;
  bold?: boolean;
}

/** Hard-wrap text to a width, preserving explicit newlines. */
export function wrap(text: string, width: number): string[] {
  const out: string[] = [];

  for (const raw of text.split(/\r?\n/)) {
    if (raw.length <= width) {
      out.push(raw);

      continue;
    }

    let rest = raw;

    while (rest.length > width) {
      let cut = rest.lastIndexOf(" ", width);

      if (cut < width * 0.5) {
        cut = width;
      }

      out.push(rest.slice(0, cut));
      rest = rest.slice(cut).replace(/^ /, "");
    }

    out.push(rest);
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

export type ThinkingDisplay = "collapsed" | "expanded" | "hidden";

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

/** Transcript rows a session view of this height has, below its two header lines. */
export function transcriptRows(height: number, pendingPermission: boolean): number {
  return Math.max(3, height - 2 - (pendingPermission ? 4 : 0));
}

export interface SessionViewProps {
  agent: AgentRuntime;
  width: number;
  height: number;
  scroll: number;
  thinking: ThinkingDisplay;
  progress: boolean;
  iconMode: IconMode;
  frame: number;
  nameOf: (id: string) => string;

  /** Precomputed toLines() output, when the caller already needed it. */
  lines?: Line[];
  onApprove?: (answer: "yes" | "no" | "always") => void;
}

export function SessionView({
  agent,
  width,
  height,
  scroll,
  thinking,
  progress,
  iconMode,
  frame,
  nameOf,
  lines: given,
  onApprove,
}: SessionViewProps) {
  const s          = agent.snapshot();
  const lines      = given ?? toLines(agent.transcript, width - 2, { thinking, progress, nameOf });
  const bodyHeight = transcriptRows(height, Boolean(s.pendingPermission));
  const maxScroll  = Math.max(0, lines.length - bodyHeight);
  const offset     = Math.min(scroll, maxScroll);
  const visible    = lines.slice(Math.max(0, lines.length - bodyHeight - offset), lines.length - offset);
  const busy       = s.state === "thinking" || s.state === "tool";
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
          <Text>
            <Text color={theme.warn} bold>
              Allow {cleanLabel(s.pendingPermission.toolName)}?{" "}
            </Text>
            <Text color={theme.muted}>{summarize(s.pendingPermission.input, width - 30)}</Text>
          </Text>
          {s.pendingPermission.outside !== undefined ? (
            <Text color={theme.warn} wrap="truncate">
              ⚠ outside the working folders ({cleanLabel(s.pendingPermission.outside)}): asked every time
            </Text>
          ) : null}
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
