# Getting started

## Install and start

You need Node.js 22 or newer and git. Then:

```bash
npm install -g github:DatBoiFox/MultiFox   # or: clone, then npm install && npm link
cd your-project
multifox init        # creates .multifox/ here and ~/.multifox/
multifox             # opens the TUI
```

`multifox trust` is only needed for repositories that already ship a `.multifox/` folder: review it first, then trust it. Until then project agents, skills and modes are loaded without their permission settings.

## Your first agents

In the prompt:

```
/new lead                 a lead agent that delegates to helpers
/new copilot              one agent per provider
/new ollama:qwen3-coder   any provider:model
/new mock                 offline demo agent, no key needed
```

Text without a leading `/` goes to the agent in the current window. Sign in with `/login` (Claude, Copilot) or add an OpenAI-compatible endpoint with `/den add`.

## Finding your way

- The first start shows a short welcome page; `/welcome` opens it again.
- `?` (with an empty prompt) shows the keys of the screen you are on.
- `/help` lists every command and key. `/help <command>`, `/help <guide>` or `/help <question>` explains one.
- `Tab` cycles windows, `Ctrl+B` focuses the agents rail, `Ctrl+K` finds an agent, `Ctrl+G` jumps to the one that needs you.
- Everything is also clickable. `--no-mouse` turns the mouse off.
- Agents can answer questions about MultiFox themselves: they have a `multifox_docs` tool and the `multifox-guide` skill.

## Next

- [Agents and skills](agents-and-skills.md): define your own agents and skills.
- [Modes](modes.md): plan, build, review and your own modes.
- [Recipes](recipes.md): common setups, such as a security review after coding.
- [Capabilities and the security scan](capabilities-and-security-scan.md): what your tools can do, what is always asked, and the security settings.
- Reference: [commands](../reference/commands.md), [config](../reference/config.md), [tools](../reference/tools.md).
