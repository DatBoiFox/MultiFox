import { existsSync } from "node:fs";
import { Box, Text } from "ink";
import type { AgentManager } from "../core/agent-manager";
import { projectTrusted } from "../config/trust";
import { commands } from "../commands";
import { theme, formatDuration, progressBar, shortPath } from "./theme";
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
            {"\n"}⚠ This project's .multifox config is not trusted: its MCP servers, providers, permissions and shell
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

export function HelpView({ fill }: { fill?: (text: string) => void }) {
  const groups = [...new Set(commands.map((c) => c.group))];

  return (
    <Box flexDirection="column">
      {groups.map((g) => (
        <Box key={g} flexDirection="column" marginBottom={1}>
          <Text bold color={theme.fox}>
            {g}
          </Text>
          {commands
            .filter((c) => c.group === g)
            .map((c) => (
              <Clickable key={c.name} onClick={() => fill?.(`/${c.name} `)}>
                <Text>
                  <Text color={theme.accent}>{c.usage.padEnd(58)}</Text>
                  <Text color={theme.muted}>{c.description}</Text>
                </Text>
              </Clickable>
            ))}
        </Box>
      ))}
      <Text bold color={theme.fox}>
        Keys
      </Text>
      <Text color={theme.muted}>
        Tab cycles agents and views (Shift+Tab goes back; in an agent window it cycles the mode: /mode) · Alt+0..9 jump
        to an agent by its rail number (0 = home) · Ctrl+N new agent · Ctrl+W leave window · Ctrl+B agents rail (p pin ·
        r rename · z archive · g group by) · Ctrl+K find an agent · Ctrl+G next agent that needs you · Ctrl+P next model
        (recent and starred; /model picks, Ctrl+F stars in the picker) · Ctrl+S status · Ctrl+T tasks · Ctrl+D den
        (providers)
      </Text>
      <Text color={theme.muted}>
        Esc interrupt agent / back · PgUp/PgDn scroll · Ctrl+O toggle thinking · y/n/a answer approvals (empty input) ·
        Ctrl+C twice to quit
      </Text>
      <Text color={theme.muted}>
        Mouse: click tabs, rows, buttons and key hints · double click opens a row · wheel scrolls · Shift+drag selects
        text · --no-mouse turns it off
      </Text>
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
  const lines = wrap(text, width - 2);
  const body  = Math.max(3, height - 2);
  const start = Math.min(scroll, Math.max(0, lines.length - body));

  return (
    <Box flexDirection="column" height={height}>
      <Box>
        <Text bold color={theme.fox}>
          {title}{" "}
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
