# Agents and skills

## Agents

An agent definition is a markdown file with frontmatter. The body is the system prompt.

```markdown
---
name: security-reviewer
description: Reviews diffs for security problems
provider: claude
role: helper
mode: review
tools: [read, grep]
skills: [code-review]
workspace: worktree
---
Review the changes for injection, auth and secret-handling bugs. Report file:line findings.
```

Put it in `.multifox/agents/` (project) or `~/.multifox/agents/` (global); the project copy wins. Old `.yaml` agents are still read.

Ways to create one:

- `/agents new` runs a wizard; `/agents` opens the manager (`n` new, `i` import, `Enter` shows).
- `/agents import` copies agents from `.claude/agents` into `.multifox/agents`. It never overwrites.
- `multifox agent add reviewer --provider copilot --role helper --deny edit,bash`.

Fields: see the [config reference](../reference/config.md). `role` is `lead` (plans and delegates), `helper` (does one task) or `solo` (works with you). `tools: [a, b]` is an allowlist; `tools: { deny: [...] }` removes tools. `workspace: worktree` gives the agent its own git branch.

Run one with `/new security-reviewer`. Problems in a definition (bad frontmatter, unknown skill) show under the manager list and when the file is reloaded.

## Skills

A skill is a folder `skills/<name>/SKILL.md` with `name` and `description` frontmatter and instructions in the body. Attach it to an agent with `skills: [name]` (or `"*"` for all). Its text is added to the agent's system prompt.

```bash
multifox skill add tdd -d "Use when writing new features" -b "Write a failing test first, then make it pass."
```

`/skills new`, `/skills import` (from `.claude/skills`), `/skills show <name>` and `/skills rm <name>` do the same from the TUI. `multifox-guide` is built in: it points agents at the bundled docs.

## MCP servers

`/mcp add`, or edit `mcp.json` (`{ "mcpServers": { ... } }`, same shape as Claude Code). Attach to an agent with `mcp: [name]`.

## Teams

A `lead` agent has `delegate_task` and `wait_for_agent`: it starts helpers (any provider, optionally in a worktree) and collects their answers. You can do the same by hand with `/delegate <agent|provider> <task>`. All agents share a task board and a message bus; see [tools](../reference/tools.md).
