# Recipes

## Run a security review after coding

Best as a saved workflow: `/workflow new`, then describe it (see [workflows](workflows.md)). Without one you can use a reviewer agent and a lead, or do it by hand.

**With a lead (automatic).** Define the reviewer once, in `.multifox/agents/security-reviewer.md`:

```markdown
---
name: security-reviewer
description: Reviews diffs for security problems
role: helper
mode: review
---
Review the changes for injection, auth and secret-handling bugs. Report file:line findings.
```

Then start a lead and tell it the order:

```
/new lead
Implement X with the coder agent in a worktree. When it is done, delegate a security review to security-reviewer and give me both results.
```

The lead uses `delegate_task` for each step and `wait_for_agent` to hold the second until the first finishes.

**By hand.** Run `/delegate coder --worktree <task>`, look at the result with `/diff <agent>`, then `/delegate security-reviewer review the diff of <agent>`. Merge with `/merge <agent> --cleanup`.

**One agent, two modes.** `/mode build`, let it work, then `/mode review` and ask for a review of its own change.

See [agents and skills](agents-and-skills.md) and [modes](modes.md).

## Keep an agent read-only

`/mode plan`, or `tools: { deny: [edit, bash] }` in its definition.

## Use a local model

```bash
multifox provider add lmstudio --base-url http://localhost:1234/v1 --model qwen3-coder
```

Then `/new lmstudio` in the TUI.

## Switch model mid-session

`/model` opens a picker. `Ctrl+P` cycles recent and starred models. See [providers](../reference/providers.md).
