# Capabilities and the security scan

MultiFox keeps a list of every tool, MCP server, skill, agent, hook and plugin your agents can use, with what each one can do. It scans every item for malicious code and blocks the ones that look dangerous until you review them. You can turn any item off, everywhere or in one project, and give your own verdict on it. Four kinds of agent actions are always asked, whatever the permission mode, `--yolo` included:

- deleting files outside the project;
- installs, downloads and clones;
- addresses that aren't https;
- a shell command that changes MultiFox's config.

Everything is on by default. You can turn parts of it down in your global config (see [Security settings](#security-settings)), and MultiFox shows when something is off.

## What is checked

- **MultiFox's own items:** custom tools and script tools, MCP servers and their tools, skills, agents, modes and workflows, global and project.
- **Claude Code's items:** skills, plugins (installed and synced ones), agents, commands, hooks and MCP servers in `~/.claude`, `~/.claude.json`, and the project's `.claude/` and `.mcp.json`.
- **Copilot's items:** skills, agents, installed plugins and `~/.copilot/mcp-config.json`.
- **MCP servers started with `npx`** (also `bunx`, `pnpm dlx` and `npm exec`). Before the first start, and whenever the version changes, the package is downloaded with `npm pack` into a quarantine folder without running anything, and its files and metadata are scanned. Only the package name and version go to the npm registry. A package that can't be checked (offline, npm missing) is blocked until a check works. MultiFox tries again every 10 minutes, and `r` in `/capabilities` tries at once.

Each item gets tags for what it can do (`read`, `write`, `delete`, `shell`, `network`) and the reason for each tag. The list is kept in `capabilities.json` under `~/.multifox/state/` and `.multifox/state/`. Your verdicts and switches are kept apart, in `~/.multifox/state/item-decisions.json`. Whenever something new appears or what it can do changes, a dated line is written to `capabilities.log` next to it.

Items are scanned again when they change. MultiFox notes the size and times of each item's files and reads only the items whose files changed, so a scan after the first is quick. The reading runs in a background thread, so a scan never slows down typing. Everything is read again once a day, after a MultiFox update, and with `r` in `/capabilities`. A project's items are listed but not used until you trust the project (`/trust`). `/trust` and `multifox trust` tell you how many of them are flagged before you trust it.

## What the scan looks for

The scan reads text and never runs anything. It knows the common tricks of malicious agent skills:

| Group | Examples |
|---|---|
| download and run | `curl … \| sh`, `iex (irm …)`, download then `chmod +x` |
| reading secrets | SSH keys, cloud credentials, browser data, credential stores, MultiFox's own secrets |
| sending data out | chat webhooks, paste and drop sites, tunnels, raw IP addresses, DNS tricks |
| staying on the machine | cron, launch agents, shell startup files, Windows autorun, git and agent hooks |
| hidden code | decode-and-run, character codes, large encoded blobs, hidden or direction-changing characters |
| prompt injection | "ignore previous instructions", hiding things from the user, secrets in the instructions |
| damage | wiping the home folder, formatting disks, turning security tools off |
| package | lookalike package names, install scripts and what they do |

A **high** finding flags the item. A **medium** finding is shown and logged but doesn't block, because those patterns are common in honest tools too (an install script, a comment that mentions instructions).

## When something is flagged

- The item is blocked: a tool or skill is not loaded, and an MCP server is not started.
- A Claude or Copilot agent does not start while one of its own items is flagged. The error says which item.
- You are told at once: a notice in the transcript and a red banner. The banner's Details opens `/capabilities` on the flagged items.
- In headless `multifox run`, the flagged items are printed and the run goes on without them.

When a model is available, it gives a second opinion on each flagged item (`security.modelReview`). The explanation is kept with the item, but **the flag stays**. A model can be talked round by the text it reads, so only you can clear a flag.

## Reviewing in /capabilities

`/capabilities` (or `/caps`) lists everything, with the flagged items first.

- `a` `f` `d` `w` `s` `o` show all items, the flagged ones, those that can delete, write or run commands, or the ones you turned off. `/capabilities flagged` (or `off`, …) opens straight on a filter.
- The status column says `clean`, `N warnings`, `blocked`, `blocked (you)`, `allowed`, `reviewed`, `off` or `off here`.
- `Space` turns the selected item off in this project, or on again. `x` turns it off everywhere.
- `Enter` opens the details: what the item can do and why, every finding with its file and line, and the model's opinion. The findings are always shown, whatever verdict or switch you set.
- `r` reads every item again, packages and MCP servers included.
- `p` (or `/capabilities security`) opens the security settings.

The details page has two rows of buttons. The choice in effect is highlighted.

**Your verdict** on this exact version of the item:

- `s` **safe**: you checked it. A flagged item loads, and one with only warnings shows as `reviewed`.
- `w` **warning only**: a flagged item loads, and its findings stay listed as warnings (`allowed`). `a` does the same.
- `b` **block**: it is not loaded, even when the scan found nothing (`blocked (you)`).
- `c` **scan's verdict**: back to what the scan says.

A verdict holds for that exact version. Any change to the item means a new scan, and the scan's verdict applies again. A package that couldn't be checked can't be marked safe or warning-only; `r` checks it again.

**On/off:**

- `e` **on**.
- `t` **off in this project**: agents in other projects still use it.
- `x` **off everywhere**.

A project's own item has only on and off, because it exists only in that project.

`d` deletes the item. First a page lists every file and settings entry that would go, and nothing is deleted without a yes. An MCP server or hook is taken out of its settings file and the rest of the file is kept. Built-ins can't be deleted.

**What asks first.** A choice that lowers protection asks for a yes:

- marking a flagged item safe or warning-only;
- going back to the scan's verdict from your own block when the scan finds nothing that blocks it;
- turning on an item with a high finding that would then load.

Blocking, turning off, and going back to a stricter scan verdict are saved at once.

Everything can be clicked too: the filter chips, rows, the details buttons, the footer keys and the setting values.

## Turning items off

An item that is off is not loaded, and a call to it is refused. This works whatever `security.scan` is set to.

- **MultiFox's own items:** a tool, skill or agent file is not loaded, and an MCP server is not started. One MCP tool can be turned off on its own: its server starts without it.
- **Claude Code:** skills, commands, plugins and MCP servers are turned off through Claude Code's own settings when the agent starts. Built-in tools and MCP tools are added to its disallowed tools. Claude Code has no switch for a plugin's skills or a subagent, so they stay listed, but every call to them is refused.
- **Copilot:** skills and MCP servers are turned off when the session opens, and built-in tools and MCP tools are left out of its tools.
- **Hooks**, and Copilot's plugins, agents and commands, can't be turned off on their own: the provider runs them by itself. The details page says so and offers block or delete instead. A blocked item of theirs stops the agent from starting.

What an agent loads is fixed when it starts, so a change shows in its lists the next time it starts. Calls are checked as they come, so an agent that is already running is refused a call to an item you just turned off, in every mode. When an agent starts, it gets one line listing what is turned off.

**Only you can change a verdict or a switch.** They are kept in `~/.multifox/state/item-decisions.json`, which agents can't write to (see [protected paths](../../README.md#security-model)). There is no command or tool an agent could call to change them, and a shell command that runs `multifox capabilities` or `multifox caps` is always asked. A model's review never changes them either.

## What is always asked

These are asked in every mode, `--yolo` included, and for helpers and subagents too. "Always" is not offered for them. Headless runs refuse them with a reason and the run goes on.

**Deletes outside the project.** The project is the project folder plus every working folder you added (`/workspace`, `/add-dir`, `--add-dir`). A delete inside it follows the permission mode as before. A delete anywhere else is asked, and the approval box lists the files and folders that would go, with a count and size. MultiFox recognises:

- the usual delete commands of POSIX shells, cmd and PowerShell;
- `find -delete`, `xargs rm`, `git clean` and `git rm`;
- inline Python or Node code that removes files;
- the same inside `bash -c` or `powershell -Command`.

A delete whose path is only known when the command runs (a variable, `$(…)`) counts as outside.

**Installs, downloads and clones**, by any package manager, `npx` or `uvx`, `curl`/`wget`/`Invoke-WebRequest`, `git clone`, or the commands that add Claude, Copilot or editor plugins and MCP servers. `npx x` is not asked when `x` is already installed in the project's `node_modules`. After the install, whatever it added is scanned. Packages whose install scripts already ran are reported, not blocked.

**Addresses that aren't https:** `http://`, `ftp://`, `git://` and similar, in web tools and in shell commands that use the network. Commands that turn certificate checks off (`curl -k`, `GIT_SSL_NO_VERIFY`, `NODE_TLS_REJECT_UNAUTHORIZED=0`, …) are asked too. The local addresses `localhost`, `127.x.x.x`, `::1` and `*.localhost` don't count, and neither do `git@host:repo` addresses (SSH is encrypted).

**Changing MultiFox's config:** a shell command that runs `multifox config` or `mfox config`, so an agent can't turn a protection off for you. The same goes for `multifox capabilities` and `multifox caps`.

The approval box also warns when the tool can delete files, from its capability tags. That warning keeps "always", because it is information rather than a reason to ask every time.

## Security settings

Press `p` in `/capabilities` to open the settings, or edit `security:` in `~/.multifox/config.yaml`:

| Setting | Values (default first) | What it does |
|---|---|---|
| `scan` | `block`, `warn`, `off` | `warn` loads flagged items with a warning. `off` scans nothing and marks items "not scanned". |
| `providerItems` | `block`, `warn`, `off` | The same for Claude Code and Copilot items. The weaker of this and `scan` applies to them. |
| `npmPackageScan` | `true`, `false` | The package check for `npx` MCP servers. |
| `modelReview` | `flagged`, `all`, `off` | The model's second opinion. `all` adds items that only have warnings. |
| `askInstalls` | `true`, `false` | Ask before installs, downloads and clones. Nothing is scanned after an install when this is off. |
| `askInsecureUrls` | `true`, `false` | Ask before addresses that aren't https. |
| `listDeletes` | `true`, `false` | List the files in the approval box. Outside deletes are still asked. |

- **Global only.** A `security:` block in a project's `config.yaml` is ignored and reported, whether the project is trusted or not. A `security:` key in an agent, mode or workflow file is reported, and the rest of the file is used. `/config security.scan warn` without `--global` is refused.
- **One run:** `--no-security-scan` sets `scan: off`, and `--no-install-approval` sets `askInstalls: false`.
- **Turning a protection down asks first** and says what you lose. Turning one back up saves at once.
- **You can see when something is off:**
  - the footer shows `security: scan off` (click it to open the settings);
  - `/context`, `multifox status` and the start of `multifox run` say so too.

## Limits

- The checks read text. The scan, the delete check, the install check and the https check are best effort. A careful attacker can write around any pattern, and a script or program that does things on its own isn't seen. A clean scan is no proof that an item is safe.
- A model review can be fooled by the text it reads, which is why it never clears a flag.
- Turning a Claude plugin's skill or a Claude subagent off refuses its calls, but Claude Code still lists it to the model.
- Deletes inside the project still follow the permission mode. In `yolo` they run without asking. Use worktrees or git to get files back.
- Claude Code and Copilot follow redirects by their own rules. A visit to an https address that redirects to http is not seen, and neither are requests an MCP server makes itself.
- For real containment, turn on [sandbox mode](sandbox.md).
