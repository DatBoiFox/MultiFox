import { existsSync } from "node:fs";
import { Box, Text } from "ink";
import type { AgentManager } from "../core/agent-manager";
import { projectTrusted } from "../config/trust";
import { commands } from "../commands";
import { KEY_HELP } from "../commands/keys";
import { theme, formatDuration, progressBar, shortPath } from "./theme";
import { cleanLabel, sanitizeTerminal } from "../core/sanitize";
import { wrap } from "./SessionView";
import type { IconMode } from "./icons";
import { Clickable, Hints, type Press } from "./Clickable";

const EXAMPLES: Array<[string, string]> = [
  ["/new lead", "orchestrator that delegates to helpers"],
  ["/new claude", "one agent per provider (or /new copilot)"],
  ["/new ollama:qwen3-coder", "any BYOM provider:model"],
  ["/new coder --worktree", "helper in its own git worktree"],
  ["/new mock", "offline demo agent"],
];

export interface HomeViewProps {
  manager: AgentManager;
  iconMode: IconMode;

  /** Put a command in the prompt without running it. */
  fill?: (text: string) => void;
  press?: Press;
}

export function HomeView({ manager, iconMode, fill, press }: HomeViewProps) {
  const c         = manager.config;
  const noProject = !existsSync(manager.paths.project.root);
  const untrusted = !projectTrusted(manager.paths);

  return (
    <Box flexDirection="column" paddingY={1}>
      <Text bold color={theme.fox}>
        Welcome to the den {iconMode === "emoji" ? "🦊" : "(^.^)"}
      </Text>
      <Text> </Text>
      <Text>
        Type a message to talk to the default agent (
        <Text color={theme.accent}>{c.defaultAgent ?? c.defaultProvider}</Text>), or start specific ones:
      </Text>
      {EXAMPLES.map(([cmd, what]) => (
        <Clickable key={cmd} onClick={() => fill?.(cmd)}>
          <Text color={theme.muted}>
            {"  "}
            {cmd.padEnd(27)}
            {what}
          </Text>
        </Clickable>
      ))}
      <Text> </Text>
      <Hints
        items={[
          { keys: "Tab", label: "cycle agents", onPress: press && (() => press("", { tab: true })) },
          { keys: "Alt+1..9", label: "jump" },
          { keys: "Ctrl+S", label: "status", onPress: press && (() => press("s", { ctrl: true })) },
          { keys: "Ctrl+T", label: "tasks", onPress: press && (() => press("t", { ctrl: true })) },
          { keys: "Ctrl+D", label: "den", onPress: press && (() => press("d", { ctrl: true })) },
          { keys: "Ctrl+N", label: "new agent", onPress: press && (() => press("n", { ctrl: true })) },
          { keys: "Ctrl+B", label: "agents", onPress: press && (() => press("b", { ctrl: true })) },
          { keys: "Ctrl+K", label: "find agent", onPress: press && (() => press("k", { ctrl: true })) },
          { keys: "Ctrl+G", label: "next that needs you", onPress: press && (() => press("g", { ctrl: true })) },
          { keys: "Esc", label: "interrupt" },
          { keys: "/help", label: "all commands", onPress: fill && (() => fill("/help")) },
        ]}
      />
      {untrusted ? (
        <Clickable onClick={() => fill?.("/trust")}>
          <Text color={theme.warn}>
            {"\n"}⚠ This project's config is not trusted: its MCP servers, providers, permissions, shell and .claude/
            settings are ignored. Review {shortPath(manager.paths.project.root, 50)} and run /trust to enable them.
          </Text>
        </Clickable>
      ) : null}
      {noProject ? (
        <Clickable onClick={() => fill?.("/init")}>
          <Text color={theme.warn}>
            {"\n"}No .multifox/ in this project yet. Run /init to create config, agents, skills and mcp.json here.
          </Text>
        </Clickable>
      ) : null}
    </Box>
  );
}

export function TasksView({ manager, width }: { manager: AgentManager; width: number }) {
  const nameOf = (id?: string) => (id ? (manager.get(id)?.name ?? id) : "-");
  const tasks  = manager.board.list();
  const locks  = manager.locks.list();
  const msgs   = manager.bus.history.slice(-8);

  return (
    <Box flexDirection="column">
      <Text bold color={theme.fox}>
        Task board
      </Text>
      {tasks.length ? (
        tasks.map((t) => (
          <Text key={t.id}>
            <Text color={theme.accent}>{t.id.padEnd(5)}</Text>
            <Text
              color={
                t.status === "done"
                  ? theme.ok
                  : t.status === "failed"
                    ? theme.err
                    : t.status === "open"
                      ? theme.muted
                      : theme.fox
              }
            >
              {t.status.padEnd(12)}
            </Text>
            {progressBar(t.progress, 10)} {String(t.progress).padStart(3)}% {t.title.slice(0, Math.max(10, width - 60))}
            <Text color={theme.muted}> · {nameOf(t.owner)}</Text>
          </Text>
        ))
      ) : (
        <Text color={theme.muted}>
          No tasks. Agents create them with create_task / delegate_task, or use /tasks add &lt;title&gt;.
        </Text>
      )}
      <Text> </Text>
      <Text bold color={theme.fox}>
        File locks
      </Text>
      {locks.length ? (
        locks.map((l) => (
          <Text key={l.path}>
            🔒 {shortPath(l.path, width - 40)}{" "}
            <Text color={theme.muted}>
              · {nameOf(l.owner)} · expires in {formatDuration(l.expiresAt - Date.now())}
            </Text>
          </Text>
        ))
      ) : (
        <Text color={theme.muted}>No locks held.</Text>
      )}
      <Text> </Text>
      <Text bold color={theme.fox}>
        Message bus (latest)
      </Text>
      {msgs.length ? (
        msgs.map((m) => (
          <Text key={m.id} wrap="truncate">
            <Text color={theme.info}>
              {m.from === "user" ? "user" : nameOf(m.from)} → {m.to === "*" ? "all" : nameOf(m.to)}:
            </Text>{" "}
            {m.text.replace(/\s+/g, " ")}
          </Text>
        ))
      ) : (
        <Text color={theme.muted}>No messages yet. Agents use send_message; you can use /send or /broadcast.</Text>
      )}
    </Box>
  );
}

interface HelpLine {
  head?: string;
  command?: { name: string; usage: string; description: string };
  text?: string;
}

/** The rows of the /help page: every command by group, then the keys. */
export function helpLines(width: number): HelpLine[] {
  const groups = [...new Set(commands.map((c) => c.group))];
  const keys   = KEY_HELP.filter((k) => !k.on || k.on.includes("agent"));

  const text = [
    keys.map((k) => `${k.keys}: ${k.what}`).join(" · "),
    "? on any screen (with an empty prompt) shows the keys of that screen.",
    "/help <topic> explains a command, guide or setting (Tab completes the topic)",
  ];

  return [
    ...groups.flatMap((g): HelpLine[] => [
      { head: g },
      ...commands.filter((c) => c.group === g).map((command) => ({ command })),
      {},
    ]),
    { head: "Keys" },
    ...text.flatMap((t) => wrap(t, Math.max(20, width))).map((t) => ({ text: t })),
  ];
}

/** Rows of help on screen, above the footer hints. */
export const helpRows = (height: number): number => Math.max(3, height - 1);

export interface HelpViewProps {
  width: number;
  height: number;
  scroll: number;
  fill?: (text: string) => void;
  press?: Press;
}

export function HelpView({ width, height, scroll, fill, press }: HelpViewProps) {
  const lines = helpLines(width);
  const rows  = helpRows(height);
  const start = Math.min(scroll, Math.max(0, lines.length - rows));

  // Long usages take the room they need, so a description is cut rather than drawn over.
  const usage = Math.min(58, Math.floor(width / 2));

  return (
    <Box flexDirection="column" height={height}>
      {lines.slice(start, start + rows).map(({ head, command, text }, i) =>
        command ? (
          <Clickable key={command.name} onClick={() => fill?.(`/${command.name} `)}>
            <Text wrap="truncate">
              <Text color={theme.accent}>{command.usage.padEnd(usage)}</Text>
              <Text color={theme.muted}> {command.description}</Text>
            </Text>
          </Clickable>
        ) : (
          <Text key={`line-${i}`} wrap="truncate" bold={Boolean(head)} color={head ? theme.fox : theme.muted}>
            {head ?? (text || " ")}
          </Text>
        ),
      )}
      <Hints
        items={[
          ...(lines.length > rows ? [{ keys: "↑/↓ PgUp/PgDn", label: "scroll" }] : []),
          { keys: "Esc", label: "back", onPress: press && (() => press("", { escape: true })) },
        ]}
      />
    </Box>
  );
}

export interface TextViewProps {
  title: string;
  text: string;
  width: number;
  height: number;
  scroll: number;
  onClose?: () => void;
}

export function TextView({ title, text, width, height, scroll, onClose }: TextViewProps) {
  // Diffs, replies and drafts come from files and models: no escape sequence reaches the terminal.
  const lines = wrap(sanitizeTerminal(text, { keepSgr: false }), width - 2);
  const body  = Math.max(3, height - 2);
  const start = Math.min(scroll, Math.max(0, lines.length - body));

  return (
    <Box flexDirection="column" height={height}>
      <Box>
        <Text bold color={theme.fox}>
          {cleanLabel(title)}{" "}
        </Text>
        <Clickable onClick={onClose}>
          <Text color={theme.muted}>
            (<Text color={onClose ? theme.accent : theme.muted}>Esc</Text> to close
            {lines.length > body ? ", PgUp/PgDn or wheel to scroll" : ""})
          </Text>
        </Clickable>
      </Box>
      {lines.slice(start, start + body).map((l, i) => (
        <Text
          key={i}
          color={
            l.startsWith("+") ? theme.ok : l.startsWith("-") ? theme.err : l.startsWith("@@") ? theme.info : undefined
          }
          wrap="truncate"
        >
          {l || " "}
        </Text>
      ))}
    </Box>
  );
}
