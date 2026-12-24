# FAQ

## How do I see what an agent costs or how much quota is left?

`/den` (or `Ctrl+D`) lists providers with plan, limits and what this session spent. Live quota probes are off until you turn them on per provider (`l` in the Den).

## Where are settings stored?

Global in `~/.multifox/` (or `MULTIFOX_HOME`), project in `.multifox/`. The project overrides the global one. Edits are picked up without a restart.

## Why were my project's modes or agents ignored?

Project config from a repository that ships its own `.multifox/` is untrusted until you review it and run `multifox trust` (`/trust` in the TUI). Until then, project agents lose their `permissions`, `tools.allow`, `mode`, `maxTurns` and `workspace: path:`. Project agents, skills or modes that would replace a built-in or global one are skipped (listed under the manager's problems), and script tools, workflows, MCP servers and providers do not load. If any of those files changes later (an edit, a `git pull`), trust the project again: MultiFox notices the change at once.

## Why can't an agent edit `.multifox/` or `.git/`?

Agents may not change MultiFox, Claude or Copilot configuration (`.multifox/`, `.claude/`, `~/.multifox/`, `~/.claude/`, `~/.config/github-copilot/`) or `.git/`, in any mode, because a planted tool, hook or setting would run code the next time it loads. Make those edits yourself. Agent state in `.multifox/state/` and `.multifox/worktrees/` is not affected.

## Why does `/new` keep `--something` in my message?

Flags count only before the message: `/new coder --worktree fix the tests` sets `--worktree`, while `/new coder add a --dry-run option` sends the whole sentence. A lone `--` ends the flags explicitly. `/delegate` works the same way.

## Can I commit `.multifox/`?

Yes, except `providers.yaml` (`multifox init` puts it in `.gitignore`). Keys and tokens you type into MultiFox go to the keychain and the files only hold references, so `mcp.json` and the rest are safe to share. `.multifox/state/` ignores itself in git.

## An agent says a file is locked.

Another agent holds an advisory lock. Check `/locks`, message that agent, or `/locks release <path>`.

## Can I run agents in separate branches?

Yes: `workspace: worktree` or `--worktree`. Review with `/diff <agent>`, merge with `/merge <agent>`.

## Does it work without a mouse?

Yes. Every action has a key. `--no-mouse` (or `mouse: false`) turns mouse reporting off.

## Are there workflows?

Yes. `/workflow new` designs one from a description; see [workflows](workflows.md). For a looser setup, a lead agent can delegate steps; see [recipes](recipes.md).
