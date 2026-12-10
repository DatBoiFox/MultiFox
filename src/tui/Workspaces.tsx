import { Box, Text } from "ink";
import type { Workspace } from "../config/workspaces";
import { theme, shortPath } from "./theme";
import { Clickable, Hints, type Press } from "./Clickable";

/**
 * The Workspaces panel (`/workspace`): every folder agents may use, its access level and the
 * primary mark. Keys and clicks: a add, e or Enter edit, d remove, space read-only/read-write,
 * p primary, m move config.yaml's additionalDirectories into workspaces.json.
 */

const SOURCE: Record<Workspace["source"], string> = {
  root:    "project",
  file:    "saved",
  config:  "config.yaml",
  session: "session",
};

const fit = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s.padEnd(n));

export interface WorkspacesViewProps {
  rows: Workspace[];
  selected: number;
  problems: string[];

  /** config.yaml still lists additionalDirectories: offer to move them. */
  canMigrate: boolean;
  file: string;
  onSelect?: (index: number) => void;
  press?: Press;
}

export function WorkspacesView({ rows, selected, problems, canMigrate, file, onSelect, press }: WorkspacesViewProps) {
  const key = (input: string, k = {}) => press && (() => press(input, k));

  return (
    <Box flexDirection="column">
      <Text wrap="truncate">
        <Text bold color={theme.fox}>
          Workspaces
        </Text>
        <Text color={theme.muted}>
          {"  "}file: {shortPath(file, 60)}
        </Text>
      </Text>
      <Text color={theme.muted} bold wrap="truncate">
        {"  "}
        {fit("NAME", 20)} {fit("ACCESS", 7)} {fit("FROM", 12)} FOLDER
      </Text>
      {rows.map((w, i) => (
        <Clickable key={w.dir} onClick={() => onSelect?.(i)} onDoubleClick={key("", { return: true })}>
          <Text inverse={i === selected} wrap="truncate">
            {w.primary ? <Text color={theme.fox}>{"* "}</Text> : "  "}
            <Text bold>{fit(w.name, 20)}</Text>{" "}
            <Text color={w.access === "read-only" ? theme.warn : theme.ok}>
              {fit(w.access === "read-only" ? "ro" : "rw", 7)}
            </Text>{" "}
            <Text color={theme.muted}>{fit(SOURCE[w.source], 12)}</Text> {shortPath(w.dir, 70)}
            {w.warning ? <Text color={theme.warn}>{`  ⚠ ${w.warning}`}</Text> : null}
          </Text>
        </Clickable>
      ))}
      {problems.map((p) => (
        <Text key={p} color={theme.warn} wrap="truncate">
          {"  ⚠ "}
          {p}
        </Text>
      ))}
      {canMigrate ? (
        <Clickable onClick={key("m")}>
          <Text color={theme.muted} wrap="truncate">
            {"  "}config.yaml lists additionalDirectories: press <Text color={theme.accent}>m</Text> to move them to
            workspaces.json
          </Text>
        </Clickable>
      ) : null}
      <Text> </Text>
      <Text color={theme.muted} wrap="truncate">
        {"  "}* primary: agents start there · ro: agents may read, writes are refused (shell commands naming it are
        asked)
      </Text>
      <Hints
        items={[
          { keys: "↑/↓", label: "select" },
          { keys: "a", label: "add", onPress: key("a") },
          { keys: "e", label: "edit", onPress: key("e") },
          { keys: "d", label: "remove", onPress: key("d") },
          { keys: "space", label: "rw/ro", onPress: key(" ") },
          { keys: "p", label: "primary", onPress: key("p") },
          ...(canMigrate ? [{ keys: "m", label: "move config", onPress: key("m") }] : []),
          { keys: "Esc", label: "back", onPress: key("", { escape: true }) },
        ]}
      />
    </Box>
  );
}
