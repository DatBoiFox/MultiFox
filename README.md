# 🦊 MultiFox

```
 /\     /\    MultiFox — an agent harness and orchestrator for the terminal
/  \___/  \
\  o   o  /   Run a pack of agents at once: its own agent loop for any
 \   v   /    OpenAI-compatible model, plus Claude Code and GitHub Copilot,
  \_____/     all under one set of permissions, sandbox and security checks.
```

## What it is

MultiFox does two jobs:

- **A harness for your own models.** For any OpenAI-compatible endpoint (a hosted API or a local server such as Ollama), MultiFox runs the agent loop itself: tools, context compaction, permissions and the sandbox.
- **An orchestrator for Claude Code and GitHub Copilot.** Their own harnesses run those agents. MultiFox drives them through their SDKs and adds its permission rules, sandbox, extra tools and security scan on top.

On top of both, agents can delegate to each other, hand work over to another provider, and run together as workflows. You watch and steer all of them from one TUI.

## Install

You need **Node.js 22 or newer** (with npm) and **git**. That is all: the Claude and Copilot SDKs ship their own binaries for Windows, macOS and Linux (x64 and arm64), so no other CLI has to be installed first.

```bash
node --version        # v22.x or newer
npm install -g github:DatBoiFox/MultiFox
multifox --version
```

npm clones the repository, builds it and puts `multifox` (and the short alias `mfox`) on your PATH. The same command updates to the latest version; `npm uninstall -g multifox` removes it.

<details>
<summary>Getting Node.js 22+</summary>

- **Windows:** `winget install OpenJS.NodeJS.LTS`, or the installer from [nodejs.org](https://nodejs.org).
- **macOS:** `brew install node`, or the installer from [nodejs.org](https://nodejs.org).
- **Linux / WSL:** use a version manager such as [nvm](https://github.com/nvm-sh/nvm) (`nvm install --lts`) or [fnm](https://github.com/Schniz/fnm). Distribution packages are often older than 22.

</details>

<details>
<summary>Troubleshooting</summary>

- **`EACCES` / permission denied on `npm install -g` (macOS, Linux):** your Node is installed system-wide. Use nvm or fnm (recommended) or point npm at a folder you own: `npm config set prefix ~/.npm-global` and add `~/.npm-global/bin` to your PATH. Don't use `sudo`.
- **`running scripts is disabled on this system` (Windows PowerShell):** run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` once, or call `multifox.cmd`.
- **`multifox: command not found`:** the npm global folder is not on your PATH. `npm prefix -g` shows it (the binaries are in its `bin` folder on macOS/Linux, in the folder itself on Windows).
- **Linux without a desktop keyring:** secrets fall back to an encrypted file in `~/.multifox/` (see [Security model](#security-model)). Install and unlock `gnome-keyring` or another Secret Service provider to use the OS keychain.

</details>

### From source

```bash
git clone https://github.com/DatBoiFox/MultiFox.git
cd MultiFox
npm install           # also builds dist/
npm link              # puts `multifox` (and `mfox`) on your PATH
```

Run `git pull && npm install` to update. See [Development](#development) for running from source without building.

### Sign in to a provider

Pick at least one, or start with the offline `mock` provider:

- **Claude:** `/login claude` in the TUI (or `c` on Claude in the Den). It offers Claude Code's own browser login (`claude auth login`), a long-lived token from `claude setup-token`, or an Anthropic API key. An existing Claude Code login or `ANTHROPIC_API_KEY` also works.
- **GitHub Copilot:** `/login copilot` in the TUI (or `c` on Copilot in the Den). It offers GitHub's official sign-ins: `copilot login` (MultiFox can install the Copilot CLI with npm first), `gh auth login`, or a fine-grained token with the *Copilot Requests* permission (classic `ghp_` tokens do not work with Copilot). `COPILOT_GITHUB_TOKEN` / `GH_TOKEN` also work: they win over a CLI login, while a token saved with `/login` wins over them.
- Pasted tokens and keys are kept in the OS keychain (or an encrypted file), never in a config file.
- **OpenAI, Ollama, LM Studio, OpenRouter, …:** `/den add` in the TUI or `multifox provider add` (see [Providers](#providers)).

## Quick start

```bash
cd your-project
multifox init         # creates .multifox/ here and ~/.multifox/
multifox trust        # only for repos that already ship a .multifox/ (review it first)
multifox              # opens the interactive TUI
```

Inside the TUI:

```
/new                           a form: start from, name, provider, model, purpose (Save as agent keeps it)
/new lead                      the form filled in for a lead agent (Enter starts it)
/new lead fix the tests        starts at once with a first message (flags go before it)
/new copilot                   one agent per provider
/new ollama:qwen3-coder        any BYOM provider:model
/new coder --worktree          a helper in its own git worktree
/new mock                      offline demo agent (no API key)
/new reviewer --name auth-review --provider copilot --purpose "checks the login changes"
```

Anything you type without a leading `/` goes to the agent in the current window.

## Documentation

Guides are in `docs/guides/`. The reference in `docs/reference/` (commands, config, tools, keybindings, providers) is generated from the code: run `npm run docs` after changing a command, a schema or a tool (a test fails when it is stale). In the TUI, `/help <command|guide|question>` shows the same pages, and agents search them with the `multifox_docs` tool.

## Providers

| Provider | Adapter | Auth |
|---|---|---|
| `claude` | Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`) | Claude Code login or `ANTHROPIC_API_KEY` |
| `copilot` | GitHub Copilot SDK (`@github/copilot-sdk`) | Copilot CLI login, `COPILOT_GITHUB_TOKEN` / `GH_TOKEN`, or `apiKey` |
| `openai`, `ollama`, … | BYOM: any OpenAI-compatible Chat Completions API | `apiKey: ${env:VAR}` |
| `mock` | Offline demo provider | none |

Add your own model (BYOM). This works for LM Studio, vLLM, OpenRouter, Azure OpenAI, Groq and others:

```bash
multifox provider add lmstudio --base-url http://localhost:1234/v1 --model qwen3-coder
multifox provider add openrouter --base-url https://openrouter.ai/api/v1 --api-key '${env:OPENROUTER_API_KEY}' --model anthropic/claude-sonnet-5-5
multifox provider test lmstudio
```

### The Den: providers dashboard

`/den` (or `/providers`, `Ctrl+D`, or the `D den` tab) opens the Den. It lists every provider with its health, plan, usage limits and reset times, models and what this session spent on it. From there you can connect new providers (`n`, or `/den add [claude|copilot|openai|openrouter|ollama|lmstudio|azure|custom]`), test (`t`), refresh (`r`) and remove (`d`) them. The wizard masks typed keys, but `${env:VAR}` references are still the recommended way to store them.

Claude and Copilot show a **Sign-in** line: green when you are signed in, with how (Claude Code login, a saved token, `gh`, the Copilot CLI or an env token). `c` signs in, or changes the sign-in, and `o` logs out. `u` starts an agent on the selected provider and `s` makes it the default for new agents (marked ★).

**Choosing a provider and model:** `/new copilot` or `/new ollama:qwen3-coder` starts an agent on a provider. `/model` (or a click on the model chip under the prompt) switches the open agent to any model of any provider; switching provider carries the conversation over. `/model <provider/model> --default` sets what new agents start with, and an agent file can pin its own `provider:` and `model:`. Each agent can also carry a name and a purpose (`--name`, `--purpose`, or `/rename` and `/purpose` later): the purpose shows next to the name in the rail and in the window header, and the agent is told it.

What each card shows:

| Provider | Shown by default | With live quota (`l`, opt-in) |
|---|---|---|
| `claude` | Auth mode and plan from the Claude Code login | 5-hour session and weekly limits and extra-usage credits |
| `copilot` | Whether you are signed in, and with which login | Plan and premium-request quota with reset date (GitHub may not report it for fine-grained tokens) |
| OpenAI and other BYOM endpoints | Reachability, latency, models, plus per-minute rate limits taken from the headers of real requests | — |
| OpenRouter | Credit limit, remaining balance and spend (official `/api/v1/key`) | — |
| Ollama | Installed models, and loaded models with VRAM use and unload time | — |

The live quota probes use undocumented endpoints (`api.anthropic.com/api/oauth/usage`, `api.github.com/copilot_internal/user`), so they are off until you turn them on per provider. They read the existing CLI login read-only and never refresh or store tokens. Turning one on writes the provider name to `den.liveQuota` in the global `config.yaml`. GitHub may not report Copilot quota to MultiFox, because it identifies itself as MultiFox and not as an editor plugin; agents work either way. Anthropic and OpenAI have no API for credit balances, so the Den points you to their consoles instead.

For BYOM agents, MultiFox runs the agent loop itself. It provides built-in tools (`read_file`, `write_file`, `edit_file`, `list_dir`, `glob`, `grep`, `bash`), the collaboration tools and any MCP servers you attach. Claude and Copilot bring their own tools; MultiFox adds the collaboration tools to them.

New adapters (Codex, OpenAI Agents SDK, Microsoft Foundry, …) implement `ProviderAdapter` in `src/providers/` and register with `registerAdapter()` in `src/providers/provider.ts`.

## Windows, status and approvals

| Key | Action |
|---|---|
| `?` | show the keys of the screen you are on (with an empty prompt; a message cannot start by typing `?`) |
| `Tab` / `Shift+Tab` | cycle home → each agent → status → tasks → den (in an agent's window `Shift+Tab` cycles its mode instead) |
| `Alt+1..9`, `Alt+0` | jump to agent *n* (the number next to it in the rail) / home |
| `Ctrl+N` / `Ctrl+W` | new agent / leave its window (the agent keeps running) |
| `Ctrl+B` | focus the agents rail (`↑/↓` select, `Enter` open, `←/→` fold a team, `p` pin, `r` rename, `z` archive, `g` change grouping, `Esc` back); press again to hide it |
| `Ctrl+K` | find an agent: type to filter by name, provider, model, task or state, with a preview of its latest output |
| `Ctrl+G` | jump to the next agent that needs you (approval, error or unread reply) |
| `Ctrl+P` | switch the agent in the window to the next model of your recent and starred ones |
| `Ctrl+S` / `Ctrl+T` / `Ctrl+D` | status board / task board + locks + message bus / Den (providers) |
| `Esc` | interrupt the agent in the window and the tools it runs, or go back |
| `PgUp` / `PgDn` | scroll the transcript |
| `Home` / `End` | jump to the top / bottom of the transcript (with an empty prompt) |
| `Ctrl+O` | thinking: collapsed → expanded → hidden (saved; `/thinking` also turns progress notes on or off) |
| `y` / `n` / `a` | approve / deny / always-allow a pending tool call |
| `Ctrl+C` | interrupt the agent in the window; when it is idle, clear the input |
| `Ctrl+C` ×2 | quit and stop all agents |

**Thinking and progress.** Agents show the model's thinking (`∴`), the tools they run, and progress notes from the provider: API retries, context compaction, subagents starting and finishing. What the agent is doing right now (for example "Finding files" or "Bash · 12s") is shown in the status line. `/thinking` (or its picker) chooses whether thinking is `collapsed` to one line (the default), `expanded` or `hidden`, and `/thinking progress off` hides the progress notes. Warnings, such as Copilot using a different model than the one you picked, always show. Settings are saved in `display` in the global config, and hiding only affects what is shown: turn a setting back on and earlier lines come back too.

**Agents rail.** Agents are not tabs: a sidebar lists every agent grouped by team (each lead followed by its helpers), and that is where you switch between them. Agents that wait for an approval, hit an error or have replies you haven't read are pinned under *Needs you*. A team whose helpers are all quiet folds itself up and opens again when one of them gets busy. It opens once there are agents and the terminal has room for it (86+ columns); `Ctrl+B` hides it again. `Ctrl+G` walks through the *Needs you* agents one by one, and `Ctrl+K` finds any agent by typing part of its name, provider, task, group or state (`err`, `busy`, `approve`, `pinned`, `archived` work too).

The rail can also be organized:
- **Group by** team (default), state, provider, group or worktree: press `g` in the rail, click the mode next to *Agents*, or use `/groupby <mode>`.
- **Groups**: `/new mock --group web` or `/group web [agent]` (`/group none` clears it). Helpers join their lead's group.
- **Pin** agents to a *Pinned* section on top with `p` or `/pin [agent]` (`/unpin` to undo).
- **Archive** agents you are done with but want to keep around with `z` or `/archive [agent]`; `/archive --idle` archives every idle top-level agent. Archiving a lead archives its team. Archived agents are collapsed under *Archived*, skipped by `Tab`, and come back when you open them or run `/unarchive <agent|--all>`.
- **Rename** with `r` or `/rename [agent] <new-name>`.

**Models.** `/model` opens a searchable list of every provider's models (favorites and recents first); `Enter` switches the agent in the window and `Ctrl+F` stars the highlighted model. `/model <name>` takes a model of the agent's provider, `provider/model` or an alias, `/model <name> --default` sets what new agents start with, and `/model refresh` reloads model lists and fetches context windows and prices from models.dev. Switching inside a provider keeps the session's history; moving to another provider carries the conversation over as text, with a warning when it is too long for the new model. Aliases live in the config (`aliases: { fast: claude/claude-haiku-5-5 }`), and `--model` accepts the same names on the command line and in `/new`.

**Completion.** Typing a command shows its arguments below the prompt (agents, providers, `provider:model`, subcommands, ...): `Up`/`Down` highlight one, `Tab` accepts it, and a click fills it in. Commands that take one argument (`/open`, `/model`, `/groupby`, `/unarchive`) open a picker when run without it. `@` in a message completes file paths from the working directory.

**Mouse.** Everything above can also be done with the mouse, and whatever is clickable lights up under the pointer:
- Click a tab to switch view.
- Click an agent in the rail to open it, and click `▾`/`▸` to fold or unfold a team. `^K`, `^B` and `^G` in the rail headers are buttons too, the grouping mode next to *Agents* cycles on click, and *Archived* expands on click.
- While the rail has focus (`Ctrl+B`), a click selects an agent, a double-click opens it, and the `p pin`, `r rename`, `z archive` and `g group` hints act on the selected agent.
- In the `Ctrl+K` switcher, click a row to preview it and double-click it to open it.
- Click a row to select it, and double-click it to open (same as `Enter`).
- Footer key hints are buttons, and so are the `[y] [a] [n]` approval choices, wizard options and command suggestions.
- In a picker, click a row to select it and double-click to choose; `Ctrl+F favorite` and the other footer hints are buttons. The model chip under the prompt opens the model picker.
- Clicking the input box places the cursor.
- The wheel scrolls transcripts and moves the selection in lists.

Use `Shift+drag` to select text while mouse mode is on. To turn mouse mode off, start with `--no-mouse` or set `mouse: false` in the config. It needs a terminal with SGR mouse reporting: Windows Terminal, iTerm2, kitty, WezTerm, GNOME Terminal and most others.

The **status board** shows one row per agent:
- fox icon
- name
- provider:model
- live state
- current task
- progress bar
- active time
- tokens

Helpers are nested under the lead that spawned them. To see the same information from another terminal, run `multifox status` (or `--json`).

The fox icons are `lead (^.^)>`, `helper (o.o)`, `coder (=^.^=)`, `reviewer (-.-)o`, `scout (•.•)?`, `tester (o.O)!` and more. Emoji versions are used in terminals that support them. You can override icons in `.multifox/icons/icons.json`:

```json
{ "lead": { "emoji": "🦊👑", "ascii": "(^o^)>" }, "myrole": { "ascii": "(9.9)" } }
```

## Collaboration

Every agent gets these tools, whatever its provider:

| Tool | Purpose |
|---|---|
| `list_agents`, `send_message`, `read_inbox` | Message bus. Messages wake idle agents (with a limit) and are added to the start of the agent's next turn. |
| `list_tasks`, `create_task`, `claim_task`, `complete_task`, `report_progress` | Shared task board. Progress feeds the status board. |
| `memory_read`, `memory_write` | Short notes shared by all agents of the project (`state/memory.md`). They are handed back after a context reset or handoff. |
| `lock_file`, `unlock_file` | Advisory file locks. Write and edit tools refuse to change files another agent has locked. |
| `delegate_task`, `wait_for_agent` | Leads only. Start a helper on any provider, optionally in its own git worktree, and collect its result. The helper gets only the brief you write (plus the optional `files` to start with and the shared notes), not your conversation, and answers in under 300 words; an answer over 6000 characters is cut for you and saved in full under `.multifox/state/results/`. |

To use worktrees, set `workspace: worktree` on an agent (or pass `--worktree`). The agent then works on branch `mfox/<agent>-<id>` under `.multifox/worktrees/`. Use `/diff <agent>` to review its changes and `/merge <agent> [--cleanup]` to merge them back.

From the TUI you can also run `/send <agent> <msg>`, `/broadcast <msg>`, `/delegate <agent|provider> <task>`, `/tasks` and `/locks`.

## Where everything lives

```
~/.multifox/                    global (override location with MULTIFOX_HOME)
  config.yaml                   defaults: provider, model, permissions, icons, limits
  providers.yaml                providers, including BYOM endpoints (keys as ${env:VAR} or ${secret:…})
  agents/<name>.md              agent definitions (frontmatter + instructions; .yaml is read too)
  skills/<name>/SKILL.md        skills: frontmatter + instructions (+ any files)
  modes/<name>.md               modes (plan, review, … and your own)
  tools/                        custom tools: <name>.yaml shell tools and <name>.mjs/.ts scripts
  workflows/<name>.yaml         workflows
  mcp.json                      MCP servers ({ "mcpServers": … }, same shape as Claude Code / VS Code)
  icons/icons.json              icon overrides
  trusted.json                  trusted projects and the hash of what you trusted
<project>/.multifox/            project scope: overrides global, safe to commit (tokens go to the keychain)
  config.yaml  agents/  skills/  modes/  tools/  workflows/  mcp.json  workspaces.json  icons/
  providers.yaml                project providers (gitignored by `multifox init`)
  state/                        runtime state; ignores itself in git (a .gitignore inside it)
    sessions/<date>-<agent>-<id>/transcript.jsonl, meta.json
    tasks.json  locks.json  bus.jsonl  agents.json  memory.md  runs/  results/  rail.json
  worktrees/                    agent worktrees (gitignored by `multifox init`)
```

Settings merge in this order, with later ones winning: built-in defaults ← global ← project ← CLI flags. Config files are watched, so edits take effect without a restart.

### Agent definition

```markdown
---
# .multifox/agents/reviewer.md
name: reviewer
description: Reviews diffs for bugs
provider: copilot              # claude | copilot | openai | ollama | <your BYOM provider>
model: gpt-5                   # optional; defaults to the provider's default
role: helper                   # lead | helper | solo
icon: reviewer
skills: [code-review]          # names from skills/, or "*"
mcp: [github]                  # names from mcp.json, or "*"
tools:
  deny: [edit, bash]           # tool names or categories: read | edit | bash | web
workspace: worktree            # shared | worktree | path:<dir>
permissions: ask               # ask | auto-edits | yolo
---

Review the changes for correctness bugs. Report file:line findings.
```

The text after the frontmatter is the agent's instructions (its system prompt).

You can also create agents with `/agents` then `n` (a wizard), or with `multifox agent add reviewer --provider copilot --role helper --deny edit,bash`.

### Skills and MCP

```bash
multifox skill add tdd -d "Use when writing new features" -b "Write a failing test first, then make it pass."
multifox mcp add github -e 'GITHUB_TOKEN=${env:GITHUB_TOKEN}' -- npx -y @modelcontextprotocol/server-github
multifox mcp add docs https://example.com/mcp
```

Skills are added to the agent's system prompt. MCP servers are passed straight to Claude and Copilot; MultiFox connects to them itself for BYOM agents. A token you give an MCP server with `-e` (or in `/mcp add`) is saved in the keychain and the file gets a `${secret:mcp:…}` reference, so `.multifox/mcp.json` stays safe to commit. Skills, tools and MCP servers, MultiFox's and those Claude Code and Copilot load, are scanned for malicious code before they are used. `/capabilities` shows what each one can do and what the scan found.

### Working folders (workspaces)

Each agent works in its own directory (the project, or its worktree). Add more folders when one product spans several repos, such as a backend, a frontend and a few services. Each one is **read-write** or **read-only**. They are kept in `.multifox/workspaces.json`:

```json
{
  "workspaces": [
    { "name": "harness", "path": ".",                    "primary": true, "access": "read-write" },
    { "name": "tasks",   "path": "../TaskService",                         "access": "read-write" },
    {                    "path": "~/Projects/SharedLibraries",              "access": "read-only"  }
  ]
}
```

- `path`: absolute, `~/…` or relative to the project. `name` is optional and defaults to the folder name. Names are unique and use letters, digits, `-`, `_` and `.`.
- `access`: `read-write` (default) or `read-only`. Agents can read a read-only folder, but writes there are refused, even in yolo. That covers the built-in tools, Claude `Edit`/`Write` and Copilot write requests. A shell command that names a read-only folder is asked every time. That check reads the command text, so it is best effort, and only a sandbox enforces read-only for shell commands fully.
- `primary`: agents in the shared workspace start there. With no primary, they start where MultiFox was started.
- The project root is always a working folder. Folders that hold MultiFox, Claude, Copilot or git configuration are refused, and so are folders that contain `~/.multifox`, `~/.claude` or `~/.copilot`.
- The file is project config, so it applies only once the project is trusted. A cloned repo can't grant itself `~/.ssh`. Changes you make through MultiFox keep the project trusted. Hand edits need `/trust` again.

```text
/workspace                                    # the Workspaces panel: a add, e edit, d remove, space rw/ro, p primary
/workspace add ../api                         # opens the editor (folder, name, access, primary)
/workspace add ../libs --ro --name libs       # adds it straight away (--primary, --session for this session only)
/workspace edit libs --access read-write      # quick edit: --path, --name, --access, --primary / --no-primary
/workspace remove libs                        # asks first; the folder itself is kept
/workspace migrate                            # move config.yaml's additionalDirectories into workspaces.json
/add-dir ../payments-service                  # this session only (--save: workspaces.json, --ro: read-only)
```

```bash
multifox --add-dir ../api --add-dir ../web    # this run only
multifox workspace ls | add <path> [--name N] [--ro] [--primary] | rm <ws> | edit <ws> [...] | migrate
```

`/dirs` and `/remove-dir` still work and are the same as `/workspace` and `/workspace remove`. The older `additionalDirectories` key in config.yaml still works. Its folders are read-write, and the panel offers to move them into workspaces.json. Agents treat working folders like their own: reads, edits and commands there follow the permission mode. Their `.git`, `.claude`, `.multifox` and `.mcp.json` stay protected. Claude and Copilot agents are given every folder. Running agents pick up a change at their next tool call and are told in their next prompt.

### Sandbox

Sandbox mode runs what your agents execute inside a microVM, one per project, using Docker Sandboxes (`sbx`): BYOM tools, custom tools, workflow `run:` steps and stdio MCP servers, Claude Code and the Copilot runtime. The VM sees only your workspaces, with read-only ones mounted read-only. Approvals and MultiFox's own checks keep running on your machine. sbx needs Windows 11 (x64), macOS 14+ on Apple silicon, or Linux with KVM (Ubuntu 24.04+ is what it is tested on; older systems get a warning). Where sbx cannot run, you can choose a hardened Docker container with an allowlist proxy for the network instead (weaker isolation; `sandbox.backend: docker`). MultiFox never falls back by itself: when the sandbox is not available or fails to start, it shows the error and asks whether to continue without it.

```text
/sandbox                  # the Sandbox panel: s start, x stop, r restart, b rebuild, d remove, o shell, m mode on/off, c check
/sandbox on | off         # sandbox mode for this session; running agents restart in the new place (history kept)
```

```bash
multifox --sandbox                                   # this run (config: sandbox.enabled: true)
multifox sandbox status | doctor | ls | start | stop | rebuild | rm | shell
```

The `sandbox: running` badge in the status line opens the panel, and agents in the sandbox carry a 🔒 in the rail. When the sandbox stops, its agents pause with their history kept until you start it again or continue without it. See [docs/guides/sandbox.md](docs/guides/sandbox.md) for setup, config and limits.

### Permissions

The permission mode decides which tool calls run without asking:
- `ask`: reads inside the working folders run automatically; edits, shell commands and web access ask first.
- `auto-edits`: edits inside the working folders also run automatically.
- `yolo`: everything runs, except anything outside the working folders, the protected paths described under [Security model](#security-model), and the installs, downloads and insecure addresses listed below.

Whatever the mode, anything that reaches outside the working folders asks every time and is only done if you allow it: reading, writing, deleting, listing or searching files there, a shell command that names such a path (`/tmp/x`, `C:\x`, `C:Users\x`, `../other`, `~/x`, `$HOME`, `%APPDATA%`, `@/etc/x`, `-T/etc/x`, a bare `cd`), and path arguments of MCP or custom tools. Shell commands are read as text, so this is best effort: a path a command builds at run time is not seen. "Always" is not offered for these calls.

These are asked in every mode too, with no "always":
- **A delete outside the working folders.** The approval box lists the files and folders that would go (`rm`, `Remove-Item`, `git clean`, `find -delete`, inline Python or Node, and the like). A delete whose path is only known at run time counts as outside.
- **An install, download or clone** (`npm install`, `pip install`, `npx` of a package that isn't installed, `curl -o`, `git clone`, adding a plugin or MCP server). What it added is scanned right after.
- **An address that isn't https** (`http://`, `ftp://`, `git://`), or an option that turns certificate checks off. `localhost` and other local addresses don't count.
- **A shell command that runs `multifox config`.**

The approval box also warns when a tool can delete files. See [docs/guides/capabilities-and-security-scan.md](docs/guides/capabilities-and-security-scan.md).

`tools.allow` and `tools.deny` on an agent take precedence over the mode. `tools.allow` only limits which tools the agent has: the ones it lists still ask (or not) according to the permission level. The categories `read`, `edit`, `bash` and `web` work there too. Web tools can reach the hosts in `web.allowDomains` (and their subdomains) without asking. In headless `multifox run`, anything that would ask is denied unless you pass `--auto-edits` or `--yolo`.

Answering an approval with "always" covers only that kind of call: a shell command by its leading word (two words for `git`, `npm` and similar), an edit by its folder, and a web call by its host. It never carries over to other agents. Chained commands, protected paths and anything outside the working folders always ask again.

## Security model

- **Project trust.** A repository's `.multifox/` can declare MCP server commands, provider endpoints, permission modes, script tools, workflows and a custom shell. Until you trust the project, MultiFox ignores all of these:
  - project `mcp.json`, `providers.yaml`, script tools and workflows (saved workflow runs do not resume either)
  - every project `config.yaml` key except display and housekeeping ones (`icons`, `theme`, `mouse`, `modelInfo`, `nudges`, `limits`, `rail`); the default provider, model and aliases wait for trust too, so a repository cannot choose where your prompts go
  - `permissions`, `tools.allow`, `mode`, `maxTurns` and `workspace: path:` on project agents, and project agents, skills or modes that would replace a built-in or global one
  - the project's `icons.json`
  - a `memory.md` that MultiFox did not write itself

  Claude agents also skip the project's `.claude/` settings and its project instructions. Copilot agents skip repo instructions (`AGENTS.md`, `.github/copilot-instructions.md`). Copilot's repo hooks (`.github/hooks/`) and config discovery are always off.

  `multifox trust` (or `/trust` in the TUI) lists every file it covers (agents, modes, workflows, tools, skills, `.claude/settings*.json`, `.claude/hooks/`, `.mcp.json`, `workspaces.json`), marks new and changed ones, lists the secret references, hosts and risky settings they use (`permissions: yolo`, `bash.passSecrets`, `web.allowDomains`, extra environment variables), and asks before trusting. Symlinked folders are followed, so linked content counts too. `/agents import` and `/skills import` from `.claude/` leave the project untrusted until you review the result, and never replace an agent you already have. Use `--yes` in scripts. Trust is pinned to a hash of those files and checked again whenever one of them changes (a `git pull` that adds an agent, say), so any edit requires trusting again. A repository with `.claude/settings*.json` but no `.multifox/` needs trust too, since those settings can define hooks. `multifox init` trusts the config it creates, but nothing that was already in the repository (`.claude/` settings, `.mcp.json`, a cloned `.multifox/`).
- **Protected paths.** No agent can edit `.multifox/` (except `state/` and files in `worktrees/`), `.git`, `.claude/` or `.mcp.json` at any depth of the project (so not inside another agent's worktree either), `~/.multifox/`, `~/.claude/` or `~/.config/github-copilot/` (and where `CLAUDE_CONFIG_DIR`, `COPILOT_HOME` or `XDG_CONFIG_HOME` move them), in any mode, including `yolo`. On Windows the Git Bash spelling (`/c/Users/…`) is read the same way. Shell commands that mention those paths, or build a path at run time, ask first, even in `yolo` (a text check: see [SECURITY.md](SECURITY.md)). MultiFox's own git (worktree commits and merges) runs with hooks and fsmonitor off, and with every program the repository's own git config names turned off (filter, diff and merge drivers, editors, credential and signing helpers). Claude agents always read project settings and `.mcp.json` from the project root, and ignore `.mcp.json` until the project is trusted. An untrusted project cannot replace a builtin mode, and may lower but not raise `limits`.
- **Workspace scope.** Every provider gets the same checks. Anything outside the working folders (the agent's directory plus [added folders](#working-folders-workspaces)) asks every time, in every mode including `yolo`: reads, searches, listings, edits, deletes, shell commands that name such a path, and path arguments of MCP and custom tools. MultiFox's own file tools refuse to write there unless you approved that call. Shell commands are checked as text (see [SECURITY.md](SECURITY.md)). Symlinks are resolved first, `~` paths count as the home folder (as Claude Code reads them), and a dangling symlink counts as outside. Windows UNC and device paths are refused. Claude Code's own `permissions.allow` rules cannot skip these checks: MultiFox sends every Claude tool call through its own policy.
- **Delegation.** A helper, subagent or workflow step never gets more permissions than the agent that started it, whatever its own `mode` says, and inherits its tool limits: a read-only agent's helpers are read-only too. A turn that carries a message from a less trusted agent runs at that agent's level, even a turn you started or messages read mid-turn.
- **Secrets.**
  - Keep keys in environment variables and reference them as `${env:NAME}`. A key you type into `/den add` or `provider add -k` goes to the keychain, and `providers.yaml` stores only a reference (`${secret:provider:<name>}`). A key saved at project scope is stored for that project only (`${secret:provider:<name>@<project id>}`), so it never replaces the global key or another project's. A project provider can only use its own stored key, and a project MCP server only the tokens saved for it: any other `${secret:…}` reads as empty.
  - A plain `http://` provider on another machine is refused unless you accepted it (`--allow-http`, or yes in `/den add`), which saves `allowHttp: true`. Model lists, `/den test` and the Den's quota checks follow the same rule, and MCP servers never get their headers over plain http to another machine.
  - Agent shells, custom tools, workflow steps and stdio MCP servers get an allowlisted environment (PATH, HOME, TEMP, locale, proxies without passwords and the like) with no API keys or tokens. The Claude and Copilot runtimes get the same, plus their own sign-in. Add names with `bash.env.allow` (e.g. `SSH_AUTH_SOCK`), or set `bash.passSecrets: true` to opt out.
  - Transcripts, the message bus, task state and workflow runs stay in `.multifox/state/`, which ignores itself in git. A saved workflow run resumes only if its file is still the one MultiFox wrote.
  - Secrets never go on a command line (where other processes could read them): the sandbox gets them by name, and Claude Code reads its MCP servers from an owner-only file.
  - Login tokens (`/login`) go to the OS keychain, or to an encrypted file with a random owner-only key if the keychain is unavailable. See [SECURITY.md](SECURITY.md) for limits.
- **Terminal output.** Agent and tool output is stripped of escape sequences (except foreground colours: never backgrounds or the "concealed" style) before display, so a model cannot set your clipboard, plant links or move the cursor, and hiding text is much harder (a foreground colour that happens to match your terminal's background cannot be detected). The same goes for messages, task titles and progress notes agents write, approval prompts, diffs and drafts, `multifox status`, and names and errors from provider endpoints. This also applies in headless runs.
- **Approval prompts.** The approval box shows the whole command (up to four lines, then how many characters are left), and a key typed or a click made in the moment a request appears does not answer it.
- **Approvals.** See [Permissions](#permissions). Headless runs deny anything that would ask. Deletes outside the working folders, installs, downloads, clones and addresses that aren't https are asked in every mode, `yolo` included.
- **Security scan.** MultiFox lists every tool, MCP server, skill, agent, hook and plugin that MultiFox, Claude Code or Copilot can use, with what each can do (read, write, delete, run programs, use the network). It scans each one for malicious code (download and run, reading secrets and sending them out, persistence, hidden code, prompt injection) when it appears and whenever it changes. The package of an `npx` MCP server is downloaded and scanned before its first start, without running anything. A flagged item is blocked until you review it in `/capabilities`: it isn't loaded, its MCP server isn't started, and a Claude or Copilot agent won't start while one of its own items is flagged. A model may give a second opinion, but only you can clear a flag. There you can also turn any item off, everywhere or in one project, and give your own verdict on a version (safe, warning only, block); agents can't change either. The scan reads text, so a clean result is no proof (see [SECURITY.md](SECURITY.md)).
- **Security settings.** All of the above is on by default. `p` in `/capabilities` (or `security:` in `~/.multifox/config.yaml`) can turn parts of it down: `scan: warn` loads flagged items with a warning, and `askInstalls: false` stops asking before installs. Turning a protection down asks first. These settings are read from the global config only: a project or agent can't change them, and `--yolo` leaves them as they are. The one-run flags are `--no-security-scan` and `--no-install-approval`. When something is off, the footer shows `security: …`.
- **Sandbox (optional).** With [sandbox mode](#sandbox) on, agent tools and the Claude/Copilot runtimes run in a microVM that mounts only the workspaces: read-only folders are enforced by the VM, also for shell commands, and `.git/hooks`, `.git/config`, the `core.hooksPath` folder, `.claude`, `.multifox` and `.github/workflows` stay read-only inside it. The rest of `.git` must stay writable for git to work, so this part is best effort: while the sandbox runs, MultiFox removes a planted `.git/commondir` and warns about a repository created inside the sandbox. A failed start never falls back to the host silently, and `sandbox.required` (global config only) refuses to run agents without it. See [SECURITY.md](SECURITY.md) for what it does and does not protect.

## Headless / scripting

```bash
multifox run lead "add input validation to the signup form and get it reviewed" --auto-edits
multifox run ollama:qwen3-coder "explain src/core" --json     # JSON lines
multifox status --json
multifox config set defaultProvider copilot
```

## Third-party SDKs

MultiFox is MIT licensed. It depends on these SDKs through npm and does not redistribute them:

| SDK | License |
|---|---|
| `@anthropic-ai/claude-agent-sdk` | Anthropic's [legal terms](https://code.claude.com/docs/en/legal-and-compliance) |
| `@github/copilot-sdk` | MIT, plus GitHub Copilot's terms of service |
| `openai` | Apache-2.0 |
| `@modelcontextprotocol/sdk` | MIT |

Using a provider requires your own account and acceptance of that provider's terms.

## Development

```bash
npm run dev          # run from source (tsx)
npm test             # vitest: config, registries, bus, tasks, locks, worktrees, BYOM loop, delegation, TUI
npm run typecheck
npm run lint         # eslint
npm run format       # eslint --fix, prettier, eslint --fix (the code style is enforced by lint)
npm run build        # dist/ with tsup
npm run docs         # regenerate docs/reference/ from the code (a test fails when it is stale)
```

Source layout:

| Path | Contents |
|---|---|
| `src/core` | runtime, manager, bus, tasks, locks, worktrees, orchestrator, collaboration tools, path and shell checks, workflows |
| `src/providers` | adapters (Claude, Copilot, OpenAI-compatible) + tool policy and access checks |
| `src/registry` | agents, skills, modes, tools, workflows, MCP and provider files |
| `src/config` | paths, schema, loader, trust, secrets, workspaces |
| `src/auth` | sign-in for Claude and Copilot, the secret store |
| `src/sandbox` | sandbox backends (sbx, Docker), the tool runner, the git guard |
| `src/mcp` | MCP client for BYOM agents |
| `src/usage` | the Den: usage and quota probes |
| `src/docs` | built-in docs search and the generated reference |
| `src/tui` | Ink UI (`mouse.ts` input parsing, `Clickable.tsx` click/wheel routing) |
| `src/commands` | slash commands + wizards |
