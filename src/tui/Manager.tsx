import { Box, Text } from "ink";
import type { MultiFoxPaths } from "../config/paths";
import type { ManageKind } from "../commands/types";
import { listAgents } from "../registry/agents";
import { listSkills } from "../registry/skills";
import { listMcp } from "../registry/mcp";
import { listProviders } from "../registry/providers";
import { mask } from "../config/secrets";
import { theme, shortPath } from "./theme";
import { agentIcon, type IconMode } from "./icons";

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

const HEADERS: Record<ManageKind, string[]> = {
  agents:    ["PROVIDER", "MODEL", "ROLE", "WORKSPACE", "DESCRIPTION"],
  skills:    ["DESCRIPTION", "LOCATION"],
  mcp:       ["STATUS", "SERVER"],
  providers: ["TYPE", "DEFAULT MODEL", "BASE URL", "KEY"],
};

const HINTS: Record<ManageKind, string> = {
  agents:    "Enter start agent · n new · v view · d delete · Esc back",
  skills:    "n new · v view · d delete · Esc back   (edit SKILL.md files directly for long instructions)",
  mcp:       "n add · v view · e enable/disable · d delete · Esc back",
  providers: "n add BYOM provider · t test · v view · d delete · Esc back",
};

const WIDTHS: Record<ManageKind, number[]> = {
  agents:    [14, 20, 7, 10, 40],
  skills:    [50, 40],
  mcp:       [9, 70],
  providers: [14, 20, 34, 18],
};

const fit = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s.padEnd(n));

export function ManagerView({
  what,
  rows,
  selected,
  paths,
}: {
  what: ManageKind;
  rows: ManagerRow[];
  selected: number;
  paths: MultiFoxPaths;
}) {
  const dir = { agents: "agents/", skills: "skills/<name>/SKILL.md", mcp: "mcp.json", providers: "providers.yaml" }[
    what
  ];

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
          <Text key={`${r.scope}-${r.name}`} inverse={i === selected} wrap="truncate">
            {"  "}
            <Text bold>{fit(`${r.icon ? r.icon + " " : ""}${r.name}`, 20)}</Text>{" "}
            <Text color={theme.muted}>{fit(r.scope, 8)}</Text>{" "}
            {r.cols.map((c, j) => fit(c, WIDTHS[what][j]!)).join(" ")}
          </Text>
        ))
      ) : (
        <Text color={theme.muted}> (none yet — press n to create one)</Text>
      )}
      <Text color={theme.muted}>
        {"\n"}↑/↓ select · {HINTS[what]}
      </Text>
    </Box>
  );
}
