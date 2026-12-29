# FAQ

## How do I see what an agent costs or how much quota is left?

`/den` (or `Ctrl+D`) lists providers with plan, limits and what this session spent. Live quota probes are off until you turn them on per provider (`l` in the Den).

## Where are settings stored?

Global in `~/.multifox/` (or `MULTIFOX_HOME`), project in `.multifox/`. The project overrides the global one. Edits are picked up without a restart.

## Why were my project's modes or agents ignored?

Project config from a repository that ships its own `.multifox/` is untrusted until you review it and run `multifox trust` (`/trust` in the TUI). Until then, project agents lose their `permissions`, `tools.allow`, `mode`, `maxTurns` and `workspace: path:`. Project agents, skills or modes that would replace a built-in or global one are skipped (listed under the manager's problems), and script tools, workflows, MCP servers and providers do not load. If any of those files changes later (an edit, a `git pull`), trust the project again: MultiFox notices the change at once.

## Why can't an agent edit `.multifox/` or `.git/`?

Agents may not change MultiFox, Claude or Copilot configuration (`.multifox/`, `.claude/`, `~/.multifox/`, `~/.claude/`, `~/.config/github-copilot/`) or `.git/`, in any mode, because a planted tool, hook or setting would run code the next time it loads. Make those edits yourself. Agent state in `.multifox/state/` and `.multifox/worktrees/` is not affected.

## Why was a skill, tool or MCP server blocked?

The security scan found something that looks malicious in it, such as a download that runs at once, reading keys and sending them out, or hidden instructions. Open `/capabilities` (the banner's Details does the same) and press `Enter` on the item to see each finding with its file and line. If you trust it, `s` marks that exact version safe and `w` lets it load with its warnings; `b` keeps it blocked and `d` deletes it. A Claude or Copilot agent doesn't start while one of its own items is flagged. An `npx` MCP server whose package couldn't be checked (offline, npm missing) stays blocked until a check works: press `r` to try again. See [capabilities and the security scan](capabilities-and-security-scan.md).

## How do I turn a skill, tool or MCP server off without deleting it?

In `/capabilities`, select it and press `Space` to turn it off in this project, or `x` to turn it off everywhere. On its details page, `t` and `x` do the same and `e` turns it on again. It works for MultiFox's items and for Claude Code's and Copilot's. Agents leave it out the next time they start, and an agent that is already running is refused calls to it at once. Hooks can't be turned off on their own: block or delete them instead. Only you can change a switch; agents can't. See [turning items off](capabilities-and-security-scan.md#turning-items-off).

## The scan warns about something I already checked. How do I clear the warning?

Open the item in `/capabilities` and press `s` (safe). It then shows as `reviewed` instead of the warning count, and the findings stay listed on its details page. The verdict holds for that exact version: if the item changes, it is scanned again. `c` goes back to the scan's verdict.

## Why does yolo still ask?

Some things are asked in every mode: anything outside the working folders (deletes list the files that would go), installs, downloads and clones, addresses that aren't https, and a shell command that runs `multifox config` or `multifox capabilities`. You can turn install approval and the https check off in your global config (`p` in `/capabilities`, or `--no-install-approval` for one run). Outside deletes are always asked.

## Can I turn the security scan off?

Yes, in your own global config only. Press `p` in `/capabilities`, or set `security.scan` in `~/.multifox/config.yaml`: `warn` loads flagged items with a warning, and `off` scans nothing. `--no-security-scan` does the same for one run. A project's config can't change it. While a protection is off, the footer shows `security: …`.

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
