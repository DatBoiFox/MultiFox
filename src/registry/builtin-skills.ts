import type { SkillDef } from "../config/schema";

/** Skills that ship with MultiFox. A user skill with the same name replaces them. */
export const BUILTIN_SKILLS: SkillDef[] = [
  {
    name: "multifox-guide",
    description:
      "How MultiFox works: commands, modes, agents, skills, MCP, providers, config. Use when the user asks how to do something in MultiFox.",
    body: [
      "Do not answer questions about MultiFox from memory. Call the `multifox_docs` tool with the user's question and answer from what it returns, naming the doc file you used.",
      "Where things live: agents in `.multifox/agents/*.md`, skills in `.multifox/skills/<name>/SKILL.md`, modes in `.multifox/modes/*.md`, MCP servers in `.multifox/mcp.json`, settings in `.multifox/config.yaml` (project) and `~/.multifox/` (global).",
      "Modes (`/mode`, Shift+Tab) change an agent's prompt and tool policy: plan, research, build, guided and review are built in. Several agents work together through a lead agent that uses `delegate_task`.",
      "Workflows (`.multifox/workflows/*.yaml`, `/workflow`) are saved multi-step runs with parallel steps, conditions, loops and human gates; `/workflow new` designs one from a description. Use the docs (workflows guide) for the format.",
    ].join("\n\n"),
    dir:   "(built in)",
    scope: "builtin",
  },
];
