import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { AgentDefSchema, type AgentDef } from "../config/schema";
import type { MultiFoxPaths } from "../config/paths";
import { readYaml, writeYaml, existsSync } from "./fs-utils";
import { preservingTrust, projectTrusted } from "../config/trust";

export type Scope = "global" | "project";

export interface ScopedAgentDef extends AgentDef {
  scope: Scope | "builtin";
}

export const BUILTIN_AGENTS: AgentDef[] = [
  AgentDefSchema.parse({
    name:        "lead",
    description: "Orchestrator that plans work and delegates to helper agents",
    role:        "lead",
    icon:        "lead",
    systemPrompt:
      "You are the lead agent in a MultiFox team. Break work into tasks, delegate them with delegate_task, track the task board, and integrate results. Do small things yourself.",
  }),
  AgentDefSchema.parse({ name: "coder", description: "General coding agent", role: "helper", icon: "coder" }),
  AgentDefSchema.parse({
    name:         "reviewer",
    description:  "Reviews changes for bugs; read-only",
    role:         "helper",
    icon:         "reviewer",
    tools:        { deny: ["write", "edit", "bash"] },
    systemPrompt: "You review code changes for correctness bugs. Report concrete findings with file:line.",
  }),
  AgentDefSchema.parse({
    name:        "scout",
    description: "Explores a codebase and answers questions; read-only",
    role:        "helper",
    icon:        "scout",
    tools:       { deny: ["write", "edit"] },
  }),
];

function dirFor(paths: MultiFoxPaths, scope: Scope): string {
  return scope === "global" ? paths.global.agents : paths.project.agents;
}

function loadDir(dir: string, scope: Scope): ScopedAgentDef[] {
  if (!existsSync(dir)) {
    return [];
  }

  const out: ScopedAgentDef[] = [];

  for (const file of readdirSync(dir)) {
    if (!/\.ya?ml$/.test(file)) {
      continue;
    }

    const raw    = readYaml<Record<string, unknown>>(join(dir, file)) ?? {};
    const parsed = AgentDefSchema.safeParse({ name: file.replace(/\.ya?ml$/, ""), ...raw });

    if (parsed.success) {
      out.push({ ...parsed.data, scope });
    }
  }

  return out;
}

/** builtin <- global <- project (later wins by name). */
export function listAgents(paths: MultiFoxPaths): ScopedAgentDef[] {
  const byName = new Map<string, ScopedAgentDef>();

  for (const a of BUILTIN_AGENTS) {
    byName.set(a.name, { ...a, scope: "builtin" });
  }

  for (const a of loadDir(paths.global.agents, "global")) {
    byName.set(a.name, a);
  }

  const trusted = projectTrusted(paths);

  for (const a of loadDir(paths.project.agents, "project")) {
    // Untrusted project agents cannot widen what runs without approval.
    byName.set(a.name, trusted ? a : { ...a, permissions: undefined, tools: { deny: a.tools.deny } });
  }

  return [...byName.values()];
}

export function getAgent(paths: MultiFoxPaths, name: string): ScopedAgentDef | undefined {
  return listAgents(paths).find((a) => a.name === name);
}

export function saveAgent(paths: MultiFoxPaths, def: AgentDef, scope: Scope = "project"): string {
  const valid = AgentDefSchema.parse(def);
  const file  = join(dirFor(paths, scope), `${valid.name}.yaml`);

  // Store only meaningful fields to keep files readable.
  const { name, ...rest } = valid;

  const compact = Object.fromEntries(
    Object.entries(rest).filter(
      ([, v]) =>
        v !== undefined &&
        !(Array.isArray(v) && v.length === 0) &&
        !(typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v).length === 0),
    ),
  );

  const write = () => {
    writeYaml(file, { name, ...compact });

    return file;
  };

  return scope === "project" ? preservingTrust(paths, write) : write();
}

export function removeAgent(paths: MultiFoxPaths, name: string, scope: Scope = "project"): boolean {
  const write = () => {
    for (const ext of ["yaml", "yml"]) {
      const file = join(dirFor(paths, scope), `${name}.${ext}`);

      if (existsSync(file)) {
        rmSync(file);

        return true;
      }
    }

    return false;
  };

  return scope === "project" ? preservingTrust(paths, write) : write();
}
