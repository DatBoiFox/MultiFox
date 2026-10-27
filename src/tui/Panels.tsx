import { existsSync } from "node:fs";
import { Box, Text } from "ink";
import type { AgentManager } from "../core/agent-manager";
import { projectTrusted } from "../config/trust";
import { commands } from "../commands";
import { theme, formatDuration, progressBar, shortPath } from "./theme";
import { wrap } from "./SessionView";
import type { IconMode } from "./icons";

export function HomeView({ manager, iconMode }: { manager: AgentManager; iconMode: IconMode }) {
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
      <Text color={theme.muted}> /new lead orchestrator that delegates to helpers</Text>
      <Text color={theme.muted}> /new claude | /new copilot one agent per provider</Text>
      <Text color={theme.muted}> /new ollama:qwen3-coder any BYOM provider:model</Text>
      <Text color={theme.muted}> /new coder --worktree helper in its own git worktree</Text>
      <Text color={theme.muted}> /new mock offline demo agent</Text>
      <Text> </Text>
      <Text>
        <Text color={theme.accent}>Tab</Text> cycle windows · <Text color={theme.accent}>Alt+1..9</Text> jump ·{" "}
        <Text color={theme.accent}>Ctrl+S</Text> status · <Text color={theme.accent}>Ctrl+T</Text> tasks ·{" "}
        <Text color={theme.accent}>Esc</Text> interrupt · <Text color={theme.accent}>/help</Text> all commands
      </Text>
      {untrusted ? (
        <Text color={theme.warn}>
          {"\n"}⚠ This project's .multifox config is not trusted: its MCP servers, providers, permissions and shell
          settings are ignored. Review {shortPath(manager.paths.project.root, 50)} and run /trust to enable them.
        </Text>
      ) : null}
      {noProject ? (
        <Text color={theme.warn}>
          {"\n"}No .multifox/ in this project yet. Run /init to create config, agents, skills and mcp.json here.
        </Text>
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

export function HelpView() {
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
              <Text key={c.name}>
                <Text color={theme.accent}>{c.usage.padEnd(58)}</Text>
                <Text color={theme.muted}>{c.description}</Text>
              </Text>
            ))}
        </Box>
      ))}
      <Text bold color={theme.fox}>
        Keys
      </Text>
      <Text color={theme.muted}>
        Tab/Shift+Tab cycle windows · Alt+0..9 jump (0 = home) · Ctrl+N new agent window · Ctrl+W close window · Ctrl+S
        status · Ctrl+T tasks
      </Text>
      <Text color={theme.muted}>
        Esc interrupt agent / back · PgUp/PgDn scroll · Ctrl+O toggle thinking · y/n/a answer approvals (empty input) ·
        Ctrl+C twice to quit
      </Text>
    </Box>
  );
}

export function TextView({
  title,
  text,
  width,
  height,
  scroll,
}: {
  title: string;
  text: string;
  width: number;
  height: number;
  scroll: number;
}) {
  const lines = wrap(text, width - 2);
  const body  = Math.max(3, height - 2);
  const start = Math.min(scroll, Math.max(0, lines.length - body));

  return (
    <Box flexDirection="column" height={height}>
      <Text bold color={theme.fox}>
        {title} <Text color={theme.muted}>(Esc to close{lines.length > body ? ", PgUp/PgDn to scroll" : ""})</Text>
      </Text>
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
