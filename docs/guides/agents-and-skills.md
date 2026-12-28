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

- `/agents new` runs a wizard. After the name it asks you to describe the agent: answer, and your default model drafts the whole file (instructions, tool limits, skills); leave it blank to answer the questions yourself. A draft never sets permissions, provider or model, and it is saved as a normal file you can edit or `/agents rm`. `/skills new` and `/tools new` work the same way. `/agents` opens the manager (`n` new, `i` import, `Enter` shows).
- `/agents import` copies agents from `.claude/agents` into `.multifox/agents`. It never overwrites.
- `multifox agent add reviewer --provider copilot --role helper --deny edit,bash`.

Fields: see the [config reference](../reference/config.md). `role` is `lead` (plans and delegates), `helper` (does one task) or `solo` (works with you). `tools: [a, b]` is an allowlist (it limits the tools; listed ones still follow the agent's permission level); `tools: { deny: [...] }` removes tools. `workspace: worktree` gives the agent its own git branch.

Run one with `/new security-reviewer`. Problems in a definition (bad frontmatter, unknown skill) show under the manager list and when the file is reloaded.

## Skills

A skill is a folder `skills/<name>/SKILL.md` with `name` and `description` frontmatter and instructions in the body. Attach it to an agent with `skills: [name]` (or `"*"` for all). Its text is added to the agent's system prompt.

```bash
multifox skill add tdd -d "Use when writing new features" -b "Write a failing test first, then make it pass."
```

`/skills new`, `/skills import` (from `.claude/skills`), `/skills show <name>` and `/skills rm <name>` do the same from the TUI. `multifox-guide` is built in: it points agents at the bundled docs.

## Custom tools

Besides MCP servers, an agent can call tools you define in `.multifox/tools/` (project) or `~/.multifox/tools/` (global). Two kinds:

**Shell tools** are a YAML file. `{{name}}` in the command stands for the argument, which the shell gets as an environment variable (never as command text), so a value cannot add commands. On cmd.exe a value is quoted instead, and one it cannot quote is refused:

```yaml
# .multifox/tools/run_tests.yaml
description: Run the unit tests, optionally only those matching a name
command: npm test -- {{filter}}
args:
  filter:
    description: test name filter
    required: false
timeoutMs: 120000
```

Argument fields: `type` (string, number or boolean), `description`, `required` (default true) and `default`.

**Script tools** are a module (`.mjs`, `.js` or `.ts`) with a `description`, an `inputSchema` and `run`. The file name is the tool name. `inputSchema` is a zod object, or a plain map like `{ a: "number", b: "string?" }` (`?` = optional). `run(args, { cwd, agent, signal })` returns a string or JSON-able value:

```js
// .multifox/tools/add.mjs
export default {
  description: "Add two numbers",
  inputSchema: { a: "number", b: "number" },
  run: ({ a, b }) => String(a + b),
};
```

Tools load when an agent starts. Agents ask before running them unless permissions allow it; an agent with a `tools: [...]` allowlist must list them by name. MultiFox checks a custom tool's arguments as paths whatever the tool is called, so one that names a file outside the working folders asks every time. Project tools run code from the repository, so they load only after you run `multifox trust`, and editing one revokes trust.

A project script tool may import Node's built-in modules, files inside `.multifox/tools/` and packages installed there (`.multifox/tools/node_modules`, so trust covers them); the files it imports follow the same rule. A package from the repository's own `node_modules` is refused, because an agent could change it. A script tool call, like a shell command, ends after 10 minutes at most, or when you press `Esc`. A shell command is killed then; a script cannot be, so long-running scripts should obey `signal` (an `AbortSignal`): pass it to `fetch` or `child_process`, or check `signal.aborted` in loops. `/tools` lists them, `/tools new` creates a shell tool, `/tools show <name>` and `/tools rm <name>` inspect and remove. Files that fail to load show under the list.

## Subagents

Every agent has `spawn_agent(agent, task)`. It runs a defined agent on one task in its own context and returns only that agent's final summary (cut at 6000 characters, with the whole answer saved to a file), so side work does not fill the caller's context. The tool's description lists the agents available.

- `context: isolated` (default) starts the subagent clean, so the task must say everything it needs. `context: shared` carries the caller's conversation in.
- `maxTurns` in the agent file caps the subagent's turns.
- A subagent never gets more freedom than its caller: it starts in the caller's mode and at the caller's permission level unless its own definition is stricter.
- Depth is limited by `limits.maxDelegationDepth`.

## MCP servers

`/mcp add`, or edit `mcp.json` (`{ "mcpServers": { ... } }`, same shape as Claude Code; `{ "url": ... }` without a type is read as http).

- An agent with no `mcp` list (or `mcp: ["*"]`) gets every enabled server. `mcp: [a, b]` picks servers by name, `mcp: [none]` gives the agent no MCP. A server added with `/mcp add` reaches agents started afterwards.
- Servers in the project's `.multifox/mcp.json` only load once the project is trusted (`/trust`). Until then they are listed as hidden under `/mcp` and in `multifox mcp list`.
- An invalid entry is skipped and reported; the other servers still load. A server that cannot connect shows a warning in the agent's transcript (BYOM providers; Claude and Copilot report their own MCP errors).
- `/mcp disable <name>` keeps a server in the file but stops agents from getting it.
- Every server, its tools, and the package of a server started with `npx` are scanned for malicious code before the server first starts. A flagged server is not started until you review it in `/capabilities`. The same goes for skills, agents and custom tools. See [capabilities and the security scan](capabilities-and-security-scan.md).

## Teams

A `lead` agent has `delegate_task` and `wait_for_agent`: it starts helpers (any provider, optionally in a worktree) and collects their answers. You can do the same by hand with `/delegate <agent|provider> <task>`. All agents share a task board and a message bus; see [tools](../reference/tools.md).
