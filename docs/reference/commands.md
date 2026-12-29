<!-- Generated from the code by `npm run docs`. -->
# Commands

Type these in the prompt. Anything without a leading `/` goes to the agent in the current window. `/help <command>` shows one of them in the TUI.

## Agents & windows

### /new

`/new [agent|provider[:model]] [--provider p] [--model m] [--name x] [--purpose text] [--group g] [--mode m] [--worktree] [prompt]`

Start an agent in a new window. /new or /new lead opens a form (name, provider, model, purpose; Save as agent keeps it); with a message or --flags it starts at once. Aliases: `/n`, `/spawn`.

### /clear

`/clear [agent]`

Start a fresh conversation with the same agent: empty window, no memory of before (/new starts another agent instead) Aliases: `/reset`.

### /context

`/context [agent] [all]`

What fills an agent's context window: system prompt, tools, messages, MCP servers and their state (all: every skill, memory file and server) Aliases: `/ctx`.

### /compact

`/compact [agent]`

Summarize the older part of the conversation to free context (the ctx chip in the footer shows how full it is)

### /handoff

`/handoff [agent]`

Summarize the conversation, start it fresh, and carry only the summary over into the new one.

### /open

`/open <agent>`

Open (or switch to) an agent's window. Aliases: `/o`, `/win`.

Run without an argument it opens a picker.

### /close

`/close [agent]`

Leave an agent's window. The agent keeps running (see the rail or /status); use /kill to stop it.

### /rename

`/rename [agent] <new-name>`

Rename an agent (the active one if none is given)

### /purpose

`/purpose [agent] <text> | /purpose [agent] --clear`

Say what an agent is for; shown in the rail and its window, and told to the agent.

### /group

`/group <name|none> [agent]`

Put an agent in a group for the rail (helpers it starts join it too); none removes it.

### /groupby

`/groupby <team|state|provider|group|worktree>`

Group the agents rail by team, state, provider, group or worktree (g in the rail cycles)

Run without an argument it opens a picker.

### /thinking

`/thinking [collapsed|expanded|hidden] | /thinking progress <on|off>`

Show model thinking and progress notes (retries, compaction, subagents) or hide them; saved globally.

Run without an argument it opens a picker.

### /pin

`/pin [agent]`

Keep an agent at the top of the rail.

### /unpin

`/unpin [agent]`

Remove an agent from the pinned section.

### /archive

`/archive [agent] [--idle]`

Move an agent (and its team) out of the way without stopping it; --idle archives every idle top-level agent.

### /unarchive

`/unarchive <agent|--all>`

Bring an archived agent back into the rail.

Run without an argument it opens a picker.

### /model

`/model [model|alias] [--default] | refresh | fav [model]`

Switch the active agent's model (no name: pick from a list). --default sets the model new agents start with. Aliases: `/m`.

Run without an argument it opens a picker.

### /mode

`/mode [name|off] | list | show <name> | new | rm <name> [--global]`

Set the mode of the active agent: plan, research, build, guided, review or your own (.multifox/modes/*.md). Shift+Tab cycles.

Run without an argument it opens a picker.

### /rewind

`/rewind [turn] [agent]`

Go back in the conversation: drop a turn and everything after it and carry on from what came before (no number = pick from a list). Files the agent changed are not reverted. Aliases: `/undo`.

Run without an argument it opens a picker.

### /branch

`/branch [turn] [agent] [--name x]`

Start a second agent from this conversation (up to before a turn, or all of it) to try another approach. The original is untouched. Aliases: `/fork`.

### /stop

`/stop [agent]`

Interrupt what an agent is doing (Esc does this for the active window) Aliases: `/interrupt`.

### /kill

`/kill [agent]`

Stop an agent and close its window (releases its locks and tasks)

### /status

`/status`

Status board: every agent, what it is doing, progress and time. Aliases: `/s`, `/ps`.

### /home

`/home`

Go to the home screen.

### /allow

`/allow [always]`

Approve the active agent's pending tool request (or press y / a) Aliases: `/y`.

### /deny

`/deny`

Deny the active agent's pending tool request (or press n)

## Collaboration

### /workflow

`/workflow [run <name> [input] | new | edit <name> | show <name> | runs | status <run> | approve|reject|cancel|resume <run> | rm <name>]`

Multi-step workflows: design one in chat, run it, approve its gates (.multifox/workflows/*.yaml) Aliases: `/workflows`, `/wf`.

Run without an argument it opens a picker.

### /send

`/send <agent> <message>`

Message an agent through the bus (wakes it if idle) Aliases: `/msg`.

### /broadcast

`/broadcast <message>`

Message every agent. Aliases: `/all`.

### /delegate

`/delegate <agent|provider[:model]> [--worktree] <task>`

Hand a task to a new helper agent (child of the active window's agent) and track it on the task board.

### /tasks

`/tasks [add <title> | done <id> | rm <id>]`

Shared task board. Aliases: `/t`.

### /locks

`/locks [release <path>]`

Show file locks held by agents (or force-release one)

### /diff

`/diff <agent>`

Show the changes in an agent's git worktree.

### /merge

`/merge <agent> [--cleanup]`

Commit and merge an agent's worktree branch into the main branch.

## Manage

### /den

`/den [add | test <name> | refresh [name] | live <name> on|off | show <name> | default <name> | logout <name> | rm <name>]`

Providers dashboard: connected models, usage limits and resets; connect Claude, Copilot, OpenAI, OpenRouter, Ollama or any BYOM. Aliases: `/providers`, `/provider`.

### /agents

`/agents [new | import | show <name> | rm <name> [--global]]`

Agent definitions (templates): list, create, import from .claude/agents, inspect, remove.

### /skills

`/skills [new | import | show <name> | rm <name> [--global]]`

Skills (SKILL.md instructions attached to agents); import copies .claude/skills.

### /tools

`/tools [new | show <name> | rm <name> [--global]]`

Custom tools agents can call: YAML shell commands and script modules in .multifox/tools/.

### /mcp

`/mcp [add | rm <name> | enable <name> | disable <name> [--global]]`

MCP servers available to agents.

### /login

`/login [claude|copilot]`

Sign in to a provider: official CLI login (claude, copilot, gh) or a pasted token.

Run without an argument it opens a picker.

### /logout

`/logout [claude|copilot]`

Sign out of a provider.

Run without an argument it opens a picker.

### /accounts

`/accounts`

Logins per provider: status, expiry, re-login and logout.

Run without an argument it opens a picker.

### /config

`/config [key value] [--global]`

Show merged config, or set a value (e.g. /config defaultProvider copilot)

### /capabilities

`/capabilities [flagged|delete|write|shell|off|scan|security]`

What every tool, MCP server, skill, agent, hook and plugin can do, and what the security scan found; turn items on or off, give your verdict on a version (safe, warning only, block), delete; `security` opens the security settings. Aliases: `/caps`.

### /trust

`/trust [revoke]`

Trust this project's .multifox config (MCP servers, providers, agent permissions). Re-needed after outside edits.

### /workspace

`/workspace [list | add <path> | remove <ws> | edit <ws> | migrate]`

The folders agents may use (.multifox/workspaces.json): add, remove, edit, read-only or read-write. Aliases: `/workspaces`, `/ws`.

### /sandbox

`/sandbox [status | on | off | start | stop | restart | rebuild | rm | shell | check] [--yes]`

The project's sandbox (sbx microVM or Docker container): state, folders, start/stop/rebuild, shell, sandbox mode on/off. Aliases: `/sbx`.

### /add-dir

`/add-dir <folder> [--ro] [--save | --save-global]`

Add a working folder for all agents for this session (--save: keep it in workspaces.json) Aliases: `/adddir`.

### /remove-dir

`/remove-dir <folder>`

Stop using a working folder (same as /workspace remove) Aliases: `/rmdir`.

### /dirs

`/dirs`

Show the working folders (same as /workspace)

### /init

`/init`

Create .multifox/ in this directory (config, agents, skills, mcp.json)

## General

### /help

`/help [topic]`

Commands and keyboard shortcuts; /help <command|guide|question> explains one. Aliases: `/h`, `/?`.

### /welcome

`/welcome`

Show the welcome page from the first start again.

### /quit

`/quit`

Stop all agents and exit. Aliases: `/exit`, `/q`.
