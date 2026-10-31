# Modes

A mode changes how an agent behaves without changing the agent: it adds a prompt, restricts tools and can set the permission level, model and effort.

## Using modes

- `/mode` opens a picker; `/mode plan` switches; `/mode off` clears it; `/mode list` and `/mode show <name>` inspect.
- `Shift+Tab` in an agent window cycles through the modes. The footer chip shows the current one; click it for the picker.
- `/new --mode review` or `mode: review` in an agent definition starts an agent in a mode. `multifox run --mode plan` does it from the command line.

A switch applies mid-session: the tool policy is checked on every call, and the mode's prompt goes in front of the next message.

## Built in

| Mode | What it does |
|---|---|
| `plan` | Read-only. Produces a numbered plan. |
| `research` | Read and web only; cites sources. |
| `build` | File edits are approved automatically; commands still ask. |
| `guided` | Explains each step and waits for approval. |
| `review` | Reads code and diffs, can run commands, no edits. |

## Custom modes

`/mode new` runs a wizard. Or write `.multifox/modes/docs.md`:

```markdown
---
icon: 📝
description: Documentation only
tools: { allow: [read, edit], deny: [bash] }
editFiles: '\.mdx?$'
permissions: auto-edits
effort: low
exitTo: build
---
Write documentation. Do not touch source files.
```

- `tools.allow` limits the agent to those tools or categories (`read`, `edit`, `write`, `bash`, `web`) and still asks for approval; `deny` removes tools.
- `editFiles` is a regex: edits are only allowed on matching paths.
- `permissions` overrides what the agent started with, including `--yolo`.
- `effort` is applied through the Claude adapter only; other providers ignore it.
- A project mode from an untrusted repository loses its `permissions` until you run `multifox trust`.

All fields: [config reference](../reference/config.md).
