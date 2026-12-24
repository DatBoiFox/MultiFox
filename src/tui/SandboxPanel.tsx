import { useEffect, useState } from "react";
import { Box, Text } from "ink";
import type { AgentManager } from "../core/agent-manager";
import { isolationLabel, type BackendKind, type SupportResult, type VmInfo } from "../sandbox/backend";
import type { SandboxState } from "../sandbox/manager";
import { PROTECTED_PARTS } from "../sandbox/manager";
import { theme, shortPath, formatDuration } from "./theme";
import { cleanLabel } from "../core/sanitize";
import { Clickable, Hints, type Press } from "./Clickable";

/**
 * The Sandbox panel (`/sandbox`, or a click on the status-bar badge): support status first, then
 * this project's sandbox (state, uptime, folders, network, agents) and its buttons. Keys and
 * clicks: s start, x stop, r restart, b rebuild, d remove, o shell, m sandbox mode on/off,
 * c check again. A setup command is copied when clicked.
 */

export const SANDBOX_COLOR: Record<SandboxState, string> = {
  off:         theme.muted,
  unavailable: theme.warn,
  starting:    theme.info,
  running:     theme.ok,
  stopped:     theme.muted,
  error:       theme.err,
};

/**
 * The status-bar badge: `sandbox: running` and so on, coloured by state. A Docker container (the
 * weaker isolation) says so: `sandbox (container): running`.
 */
export function SandboxBadge({
  state,
  kind,
  onPress,
}: {
  state: SandboxState;
  kind?: BackendKind;
  onPress?: () => void;
}) {
  return (
    <Clickable onClick={onPress}>
      <Text color={SANDBOX_COLOR[state]}>
        sandbox{kind === "docker" ? " (container)" : ""}: {state === "starting" ? "starting…" : state}
      </Text>
    </Clickable>
  );
}

export interface SandboxViewProps {
  manager: AgentManager;
  press?: Press;

  /** Copy a setup command (clicked). */
  onCopy?: (command: string) => void;

  /** Re-render tick from the App: the panel reloads what the backend reports on sandbox changes. */
  now?: number;
}

const label = (s: string) => <Text color={theme.muted}>{s.padEnd(10)}</Text>;

export function SandboxView({ manager, press, onCopy, now = Date.now() }: SandboxViewProps) {
  const sb                    = manager.sandbox;
  const [support, setSupport] = useState<SupportResult>();

  // null while loading; undefined when the sandbox does not exist.
  const [info, setInfo] = useState<VmInfo | undefined | null>(null);

  useEffect(() => {
    let alive = true;

    const load = () =>
      void sb.support().then((s) => {
        if (!alive) {
          return;
        }

        setSupport(s);

        if (s.state === "ready") {
          sb.status().then(
            (i) => alive && setInfo(i),
            () => alive && setInfo(undefined),
          );
        }
      });

    load();
    sb.on("change", load);

    // Notice a sandbox started, stopped or removed from outside while the panel is open.
    const t = setInterval(load, 10_000);

    return () => {
      alive = false;
      sb.off("change", load);
      clearInterval(t);
    };
  }, [sb]);

  const key   = (input: string, k = {}) => press && (() => press(input, k));
  const cfg   = manager.config.sandbox;
  const state = sb.displayState;
  const ready = support?.state === "ready";
  const dirs  = manager.workspaces;
  const users = manager.sandboxAgents();
  const kind  = support?.backend ?? sb.backend.kind;

  const net =
    kind === "docker"
      ? cfg.docker.network === "open"
        ? "open: any host (sandbox.docker.network)"
        : "allowlist proxy: model APIs, GitHub, package registries"
      : "sbx global policy";

  const mode =
    (sb.enabled ? "on" : "off") +
    (cfg.required ? " (required by your global config)" : sb.sessionOverride !== undefined ? " (this session)" : "");

  return (
    <Box flexDirection="column">
      <Text wrap="truncate">
        <Text bold color={theme.fox}>
          Sandbox
        </Text>
        <Text color={theme.muted}>
          {"  "}
          {sb.name} · one {isolationLabel(kind)} per project; agents' tools (and Claude Code / Copilot) run inside it
        </Text>
      </Text>

      {!support ? (
        <Text color={theme.muted}>{"  "}Checking whether the sandbox can run here…</Text>
      ) : support.state === "ready" ? (
        <Text color={theme.ok} wrap="truncate">
          {"  "}✔ Sandbox available ({support.summary ?? "sbx"})
        </Text>
      ) : support.state === "unsupported" ? (
        <Text color={theme.warn} wrap="wrap">
          {"  "}Sandbox is not supported on this system ({support.reason}). MultiFox runs normally, without a sandbox.
        </Text>
      ) : (
        <Box flexDirection="column">
          <Text color={theme.warn}>{"  "}Sandbox can run here, but needs setup (click a command to copy it):</Text>
          {support.steps.map((st, i) => (
            <Box key={st.label} flexDirection="column">
              <Text wrap="truncate">
                {"    "}
                {i + 1}. {st.label}
                {st.admin ? <Text color={theme.warn}> [admin]</Text> : null}
              </Text>
              {st.command ? (
                <Clickable onClick={onCopy && (() => onCopy(st.command!))}>
                  <Text color={theme.accent} wrap="truncate">
                    {"       "}
                    {st.command}
                  </Text>
                </Clickable>
              ) : null}
            </Box>
          ))}
        </Box>
      )}
      {support?.warnings.map((w) => (
        <Text key={w} color={theme.warn} wrap="truncate">
          {"  "}⚠ {w}
        </Text>
      ))}

      <Text> </Text>
      <Text wrap="truncate">
        {label("Mode")}
        <Text color={sb.enabled ? theme.ok : theme.muted}>{mode}</Text>
        <Text color={theme.muted}> · on exit: {cfg.onExit}</Text>
      </Text>
      <Text wrap="truncate">
        {label("State")}
        <Text color={SANDBOX_COLOR[state]}>{state}</Text>
        {state === "running" && sb.startedAt ? (
          <Text color={theme.muted}> · up {formatDuration(now - sb.startedAt)}</Text>
        ) : null}
        {ready ? (
          <Text color={theme.muted}>
            {" "}
            · {kind}: {info === null ? "…" : info ? info.rawState : "not created (created on first use)"}
          </Text>
        ) : null}
        {sb.error && (state === "error" || state === "stopped" || state === "unavailable") ? (
          <Text color={state === "error" ? theme.err : theme.muted}> · {cleanLabel(sb.error ?? "")}</Text>
        ) : null}
      </Text>
      {dirs.map((w, i) => (
        <Text key={w.dir} wrap="truncate">
          {label(i === 0 ? "Folders" : "")}
          <Text color={w.access === "read-only" ? theme.warn : theme.ok}>
            {w.access === "read-only" ? "ro" : "rw"}
          </Text>{" "}
          {shortPath(w.dir, 50)}
          <Text color={theme.muted}> → {sb.guestDir(w.dir) ?? "(not reachable in the sandbox)"}</Text>
        </Text>
      ))}
      <Text color={theme.muted} wrap="truncate">
        {label("")}read-only inside rw folders: {PROTECTED_PARTS.join(", ")}, the core.hooksPath folder
      </Text>
      <Text wrap="truncate">
        {label("Network")}
        <Text color={theme.muted}>
          {net}
          {cfg.network.allow.length ? ` · allow: ${cfg.network.allow.join(", ")}` : ""}
          {cfg.network.deny.length ? ` · deny: ${cfg.network.deny.join(", ")}` : ""}
        </Text>
      </Text>
      <Text wrap="truncate">
        {label("Agents")}
        {users.length ? (
          users.map((a, i) => (
            <Text key={a.id}>
              {i ? ", " : ""}
              {a.name}
              {a.paused ? <Text color={theme.warn}> (paused)</Text> : null}
            </Text>
          ))
        ) : (
          <Text color={theme.muted}>none</Text>
        )}
      </Text>
      {sb.isStale ? (
        <Clickable onClick={key("b")}>
          <Text color={theme.warn} wrap="truncate">
            {"  "}⚠ The workspaces changed since the sandbox was created: press <Text color={theme.accent}>b</Text> to
            rebuild it
          </Text>
        </Clickable>
      ) : null}

      <Text> </Text>
      <Hints
        items={[
          ...(ready && sb.enabled
            ? [
                { keys: "s", label: "start", onPress: key("s") },
                { keys: "x", label: "stop", onPress: key("x") },
                { keys: "r", label: "restart", onPress: key("r") },
                { keys: "b", label: "rebuild", onPress: key("b") },
              ]
            : []),
          ...(ready ? [{ keys: "d", label: "remove", onPress: key("d") }] : []),
          ...(ready ? [{ keys: "o", label: "open shell", onPress: key("o") }] : []),
          ...((ready || sb.enabled) && !cfg.required
            ? [{ keys: "m", label: sb.enabled ? "turn sandbox mode off" : "turn sandbox mode on", onPress: key("m") }]
            : []),
          { keys: "c", label: "check again", onPress: key("c") },
          { keys: "Esc", label: "back", onPress: key("", { escape: true }) },
        ]}
      />
    </Box>
  );
}
