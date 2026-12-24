import { Box, Text } from "ink";
import type { MultiFoxPaths } from "../config/paths";
import type { ManageKind } from "../commands/types";
import { agentProblems, listAgents } from "../registry/agents";
import { listSkills, skillProblems } from "../registry/skills";
import { listMcp, mcpProblems } from "../registry/mcp";
import { listTools, toolProblems } from "../registry/tools";
import { listProviders } from "../registry/providers";
import { mask } from "../config/secrets";
import { theme, shortPath } from "./theme";
import { cleanLabel } from "../core/sanitize";
import { agentIcon, type IconMode } from "./icons";
import { Clickable, Hints, type Press } from "./Clickable";
import { fit } from "./shared";

export interface ManagerRow {
  name: string;
  scope: string;
  cols: string[];
  icon?: string;
}

/** Rows for each registry, used by both the view and the App's key handling. */
export function managerRows(what: ManageKind, paths: MultiFoxPaths, iconMode: IconMode): ManagerRow[] {
  switch (what) {
    case "agents":
      return listAgents(paths).map((a) => ({
        name:  a.name,
        scope: a.scope,
        icon:  agentIcon({ icon: a.icon, role: a.role, provider: a.provider ?? "" }, iconMode),
        cols:  [a.provider ?? "(default)", a.model ?? "", a.role, a.workspace.mode, a.description ?? ""],
      }));
    case "skills":
      return listSkills(paths).map((s) => ({
        name:  s.name,
        scope: s.scope,
        cols:  [s.description, shortPath(s.dir, 40)],
      }));
    case "tools":
      return listTools(paths).map((t) => ({
        name:  t.name,
        scope: t.scope,
        cols:  [t.kind, t.description, shortPath(t.file, 40)],
      }));
    case "mcp":
      return listMcp(paths).map((m) => ({
        name:  m.name,
        scope: m.scope,
        cols: [
          m.def.disabled ? "disabled" : "enabled",
          "command" in m.def
            ? `stdio: ${m.def.command} ${(m.def.args ?? []).join(" ")}`
            : `${m.def.type}: ${m.def.url}`,
        ],
      }));
    case "providers":
      return listProviders(paths).map((p) => ({
        name:  p.name,
        scope: p.scope,
        cols: [
          p.def.type,
          p.def.defaultModel ?? "(default)",
          p.def.baseURL ?? "",
          p.def.type === "openai-compat" ? mask(p.def.apiKey) : "",
        ],
      }));
  }
}

/** Files that were skipped or have gaps, shown under the list. */
export function managerProblems(what: ManageKind, paths: MultiFoxPaths): string[] {
  if (what === "agents") {
    return agentProblems(
      paths,
      listSkills(paths).map((s) => s.name),
    );
  }

  if (what === "skills") {
    return skillProblems(paths);
  }

  if (what === "tools") {
    return toolProblems(paths);
  }

  if (what === "mcp") {
    return mcpProblems(paths);
  }

  return [];
}

const HEADERS: Record<ManageKind, string[]> = {
  agents:    ["PROVIDER", "MODEL", "ROLE", "WORKSPACE", "DESCRIPTION"],
  skills:    ["DESCRIPTION", "LOCATION"],
  tools:     ["KIND", "DESCRIPTION", "FILE"],
  mcp:       ["STATUS", "SERVER"],
  providers: ["TYPE", "DEFAULT MODEL", "BASE URL", "KEY"],
};

/** Footer actions per registry: [keys, label, key input (Enter when empty)]. */
const HINTS: Record<ManageKind, Array<[string, string, string]>> = {
  agents: [
    ["Enter", "start agent", ""],
    ["n", "new", "n"],
    ["i", "import .claude", "i"],
    ["v", "view", "v"],
    ["d", "delete", "d"],
  ],
  skills: [
    ["n", "new", "n"],
    ["i", "import .claude", "i"],
    ["v", "view", "v"],
    ["d", "delete", "d"],
  ],
  tools: [
    ["n", "new shell tool", "n"],
    ["v", "view", "v"],
    ["d", "delete", "d"],
  ],
  mcp: [
    ["n", "add", "n"],
    ["v", "view", "v"],
    ["e", "enable/disable", "e"],
    ["d", "delete", "d"],
  ],
  providers: [
    ["n", "add BYOM provider", "n"],
    ["t", "test", "t"],
    ["v", "view", "v"],
    ["d", "delete", "d"],
  ],
};

const WIDTHS: Record<ManageKind, number[]> = {
  agents:    [14, 20, 7, 10, 40],
  skills:    [50, 40],
  tools:     [7, 50, 36],
  mcp:       [9, 70],
  providers: [14, 20, 34, 18],
};

export interface ManagerViewProps {
  what: ManageKind;
  rows: ManagerRow[];
  selected: number;
  paths: MultiFoxPaths;

  /** Click selects a row, double click runs Enter. */
  onSelect?: (index: number) => void;
  press?: Press;
}

export function ManagerView({ what, rows, selected, paths, onSelect, press }: ManagerViewProps) {
  const dir = {
    agents:    "agents/<name>.md",
    skills:    "skills/<name>/SKILL.md",
    tools:     "tools/<name>.yaml|.mjs",
    mcp:       "mcp.json",
    providers: "providers.yaml",
  }[what];

  return (
    <Box flexDirection="column">
      <Text wrap="truncate">
        <Text bold color={theme.fox}>
          {what[0]!.toUpperCase() + what.slice(1)}
        </Text>
        <Text color={theme.muted}>
          {"  "}files: {shortPath(paths.project.root, 40)}/{dir} (project) · {shortPath(paths.global.root, 30)}/{dir}{" "}
          (global)
        </Text>
      </Text>
      <Text color={theme.muted} bold wrap="truncate">
        {"  "}
        {fit("NAME", 20)} {fit("SCOPE", 8)} {HEADERS[what].map((h, i) => fit(h, WIDTHS[what][i]!)).join(" ")}
      </Text>
      {rows.length ? (
        rows.map((r, i) => (
          <Clickable
            key={`${r.scope}-${r.name}`}
            onClick={() => onSelect?.(i)}
            onDoubleClick={() => press?.("", { return: true })}
          >
            <Text inverse={i === selected} wrap="truncate">
              {"  "}
              <Text bold>{fit(cleanLabel(`${r.icon ? r.icon + " " : ""}${r.name}`), 20)}</Text>{" "}
              <Text color={theme.muted}>{fit(r.scope, 8)}</Text>{" "}
              {r.cols.map((c, j) => fit(cleanLabel(c), WIDTHS[what][j]!)).join(" ")}
            </Text>
          </Clickable>
        ))
      ) : (
        <Text color={theme.muted}> (none yet — press n to create one)</Text>
      )}
      {managerProblems(what, paths).map((p) => (
        <Text key={p} color={theme.warn} wrap="truncate">
          {"  ⚠ "}
          {p}
        </Text>
      ))}
      <Text> </Text>
      <Hints
        items={[
          { keys: "↑/↓", label: "select" },
          ...HINTS[what].map(([keys, label, input]) => ({
            keys,
            label,
            onPress: press && (() => press(input, input ? {} : { return: true })),
          })),
          { keys: "Esc", label: "back", onPress: press && (() => press("", { escape: true })) },
        ]}
        suffix={what === "skills" ? "   (edit SKILL.md files directly for long instructions)" : undefined}
      />
    </Box>
  );
}
