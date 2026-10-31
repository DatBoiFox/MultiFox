# FAQ

## How do I see what an agent costs or how much quota is left?

`/den` (or `Ctrl+D`) lists providers with plan, limits and what this session spent. Live quota probes are off until you turn them on per provider (`l` in the Den).

## Where are settings stored?

Global in `~/.multifox/` (or `MULTIFOX_HOME`), project in `.multifox/`. The project overrides the global one. Edits are picked up without a restart.

## Why were my project's modes or agents ignored?

Project config from a repository that ships its own `.multifox/` is untrusted until you review it and run `multifox trust` (`/trust` in the TUI). Untrusted definitions lose their `permissions`.

## An agent says a file is locked.

Another agent holds an advisory lock. Check `/locks`, message that agent, or `/locks release <path>`.

## Can I run agents in separate branches?

Yes: `workspace: worktree` or `--worktree`. Review with `/diff <agent>`, merge with `/merge <agent>`.

## Does it work without a mouse?

Yes. Every action has a key. `--no-mouse` (or `mouse: false`) turns mouse reporting off.

## Are there workflows?

Yes. `/workflow new` designs one from a description; see [workflows](workflows.md). For a looser setup, a lead agent can delegate steps; see [recipes](recipes.md).
