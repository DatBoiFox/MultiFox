# Security Policy

## Reporting a vulnerability

Please report security issues privately via GitHub's
[private vulnerability reporting](https://github.com/DatBoiFox/MultiFox/security/advisories/new)
rather than opening a public issue. Include steps to reproduce and the affected version.
You can expect an initial response within a few days.

## Supported versions

MultiFox is at 0.x: fixes go into the latest release only. Update before reporting, and say which
version you used.

## Scope

MultiFox runs AI agents that can read and write files and execute shell commands on your machine.
Its safeguards are described in the README under "Security model": project trust and the trust
review, protected config paths, workspace scope, web approval, delegation limits, the allowlisted child
environment, secret references and terminal output sanitizing. The approvals for outside deletes,
installs and addresses that aren't https, and the security scan of tools, skills, plugins and MCP
servers, are described below. Reports of ways to bypass those safeguards are especially welcome.
Examples include:

- an agent that edits `.multifox/`, `.git/` or Claude/Copilot settings;
- a read or web request that skips approval;
- untrusted project files that take effect before `/trust`;
- a credential that reaches an agent's shell or an MCP server;
- a delete outside the project, an install or an `http://` download that runs without being asked;
- a flagged item that loads while `security.scan` is `block`;
- an item turned off in `/capabilities` that still loads or can still be called;
- an agent that changes a verdict or a switch in `/capabilities`;
- a project or agent file that changes a `security` setting.

## Deletes, installs, insecure addresses and the security scan

Everything here is on by default. The `security` block in the global config can turn parts of it
down. So can the one-run flags `--no-security-scan` and `--no-install-approval`. A project config,
agent, mode or workflow can't, and `--yolo` doesn't change any of it. Whenever a protection is off,
the footer, `/context`, `multifox status` and headless runs say so. See
[docs/guides/capabilities-and-security-scan.md](docs/guides/capabilities-and-security-scan.md) for the
details.

- **Deletes outside the project.** "The project" is the project folder plus every working folder you
  added. A delete anywhere else is asked in every mode, for helpers and subagents too, with no
  "always", and the approval box lists the files that would go. A delete whose path is only known
  when the command runs counts as outside. Headless runs refuse it.
- **Installs, downloads and clones** an agent runs are asked in every mode, with no "always", and
  what they added is scanned right after.
- **Addresses that aren't https** (`http://`, `ftp://`, `git://` and similar), and options that turn
  certificate checks off, are asked in every mode, with no "always". Local addresses don't count.
- **A shell command that runs `multifox config`** (or `multifox capabilities`) is asked in every mode,
  so an agent can't turn a protection off.
- **The security scan.** Every tool, MCP server and MCP tool, skill, agent, hook and plugin of
  MultiFox, Claude Code and Copilot is listed with what it can do (read, write, delete, run programs,
  use the network). Each one is scanned for malicious code when it appears and whenever it changes.
  So is the package of an MCP server started with `npx`: it is downloaded into a quarantine folder
  with `npm pack`, without running anything. A high finding blocks the item until you review it in
  `/capabilities`:
  - the item is not loaded, and an MCP server is not started;
  - a Claude or Copilot agent does not start while one of its items is flagged.

  A package that can't be checked is blocked until it can be. Your verdict (safe, warning only,
  block) holds for that exact version: a change is scanned again and the scan's verdict applies. A
  model may give a second opinion on a flagged item, but only you can clear the flag.
- **Turning items off.** Any item can be turned off in `/capabilities`, everywhere or in one project.
  It is not loaded, and every call to it is refused in every mode, whatever `security.scan` says.
  Claude Code and Copilot are given their own switches when an agent starts. Hooks, and items a
  provider runs by itself, can only be blocked or deleted. Verdicts and switches are kept in
  `~/.multifox/state/item-decisions.json`, which agents can't write to, and only the TUI changes
  them.



## Sandbox threat model

Sandbox mode (`sandbox.enabled`, `/sandbox`) is an optional layer on top of the safeguards above. It
runs agent execution in a Docker Sandboxes (`sbx`) microVM, one per project, or in a Docker container
when you choose that backend (`sandbox.backend: docker`, see below; MultiFox never switches to it by
itself). MultiFox itself, its approvals and its policy checks stay on the host.

**What it is for.** Containing what an agent or a tool does once a call has been allowed: an approved
shell command, a `--yolo` agent, a malicious MCP server or package install, a prompt-injected agent. Inside
the VM they can reach only:

- the mounted workspaces. Read-only workspaces are enforced by the VM, also for shell commands, which
  the host-side text checks cannot fully see. In read-write workspaces, `.git/hooks`, `.git/config`,
  the folder `core.hooksPath` names, `.claude`, `.multifox` and `.github/workflows` are mounted
  read-only, because those run later on the host;
- the network allowed by the global sbx policy plus `sandbox.network.allow`, minus
  `sandbox.network.deny`;
- the environment variables MultiFox passes in.

The rest of the host (home folder, SSH keys, other projects, keychains) is not mounted.

**What it does not cover.**
- **Read-write workspaces are still writable** from inside the VM, apart from the read-only parts listed
  above. An agent can change source files that you later build or run on the host. Review changes as
  usual.
- **The rest of `.git` is writable**, or git would not work inside the VM. Git on the host could then be
  made to run a program: through `.git/commondir` (git reads config and hooks from where it points), a
  worktree's git folder, or a repository the guest creates in a folder that had none. While the sandbox
  runs, MultiFox removes a `commondir` that points to another folder, puts a worktree's back, and warns
  about a new repository and the programs its config names; MultiFox's own git turns off every program
  the repository's config names. Your own git, editor or IDE on the host are not covered by that: after
  an untrusted agent ran, check `.git/config` before you use git there.
- **Credentials inside the VM.** Claude and Copilot logins are passed into the VM by name (`-e`), so they
  sit in the environment of the runtime there. Claude Code scrubs them from its subprocesses, but a
  process in the VM running as the same user could read them from `/proc`. Copilot's shell tool may see
  its token too (this has not been checked against a live session). Variables you list in `sandbox.env`
  are visible to agents. On the host, values are passed by name, never on the `sbx` or `docker` command
  line, except the MCP server list Claude Code gets inside the sandbox (its env and headers are expanded
  there, and other processes on the host can read a command line).
- **sbx host integrations.** sbx turns on SSH-agent forwarding (the VM can sign with your SSH-agent
  keys) and opening host URLs by default. `multifox sandbox doctor` warns about both; turn them off in
  `sbx settings` when you don't need them.
- **Network egress.** The VM reaches whatever the sbx policy allows. `balanced` still allows common
  developer hosts, which an agent could use to send data out.
- **Script tools and host-side code.** `.multifox/tools/*.ts` script tools are imported by the tool runner
  inside the VM, but MultiFox's own process, the provider SDKs, and `multifox provider test` and the model
  list run on the host.
- **When the sandbox is off or unavailable**, agents run on the host as described elsewhere in this file.
  A sandbox that is not available (unsupported or unready system) or fails to start never falls back
  silently, neither to the host nor to another backend: MultiFox shows the error and asks first, and
  with `sandbox.required` set in your global config the host is not offered. Headless runs stop
  instead, unless you pass `--allow-no-sandbox`.
- **Isolation strength** is that of sbx's microVM. Escapes from it are out of scope for MultiFox, but
  reports of ways MultiFox weakens it (extra mounts, leaked variables, paths mapped wrongly) are in scope.

**The Docker container backend** (`sandbox.backend: docker`, only when set; there is no automatic fallback from sbx) gives the
same mounts, read-only parts and host-side checks, with weaker isolation:
- The container shares a kernel with Docker Desktop's VM or, on Linux, with the host. A kernel or Docker
  escape reaches that. MultiFox runs it as a non-root user (never uid 0, even when MultiFox runs as
  root) with no capabilities, `no-new-privileges` and a process limit. `/proc/sys` is left writable so that Claude Code's Bash sandbox (bubblewrap) can run; a
  user without capabilities cannot change kernel settings through it.
- There is no credential proxy: logins are passed in by name, as with sbx (same limits as above).
- Network: by default the container is on an internal Docker network, and its only way out is an
  allowlist proxy container (model APIs, GitHub, package registries, plus `sandbox.network.allow`, minus
  `sandbox.network.deny`; HTTPS only on port 443, and the Host header always that of the checked URL).
  Allowed hosts can still be used to send data out (a gist, a package publish).
  With `sandbox.docker.network: open` there is no egress control at all.
- Linux hosts: anyone in the `docker` group is effectively root on the host. That is Docker's own model,
  not something MultiFox changes.

## Known limitations

These are design limits, not vulnerabilities. They are listed so you can decide what to trust.

- **Script tools are not sandboxed unless sandbox mode is on.** Without it, a `.multifox/tools/*.ts` tool
  runs in the MultiFox process with your user's full permissions. The only protection is the project trust gate: a project's tools do not
  load until you run `/trust`, and editing them afterwards requires trusting again. Treat them like any
  script you run: read them first. A project script tool may only import Node's built-in modules and
  files and packages inside `.multifox/tools/` (packages installed in `.multifox/tools/node_modules`),
  and so may every file it imports; imports built at run time are refused. That check reads the source
  as text, so it is a guard against mistakes, not a sandbox: a package's own dependencies resolved from
  elsewhere are not followed. YAML shell tools go through the normal shell permission checks.
- **No keychain, weaker storage.** Login tokens go to the OS keychain when `@napi-rs/keyring` loads. If
  it is missing, they go to an AES-256-GCM file (`secrets.enc.json`) whose random key sits next to it in
  an owner-only `secrets.key`. That protects against backups and stray copies of the folder, not against
  malware or another process running as you. On Windows the owner-only protection comes from the profile
  folder's ACL, since file modes are not enforced there. `/accounts` shows which backend is in use.
- **Sign-in goes through the official tools.** `/login claude` runs `claude auth login`, and
  `/login copilot` runs `copilot login` or `gh auth login`. MultiFox has no OAuth client of its own. It
  reads Claude Code's credentials file only to show the login status and plan usage; the Claude Agent SDK and
  the Copilot runtime find and use the logins themselves. A pasted token (`claude setup-token`, an Anthropic API key, or a fine-grained GitHub token)
  is stored as described above and passed to the agent's runtime in its environment
  (`CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, or the Copilot SDK's token option).
- **Shell commands are matched as text.** MultiFox asks before a shell command that names a protected
  path or a path outside the working folders (absolute paths, `..`, `~`, `$HOME`, `$PWD/..`,
  `%APPDATA%`, `$PROFILE`, `C:Users\x`, a path glued to an option such as `-T/etc/x` or `@/etc/x`, a
  bare `cd`, `cd..`), or builds a command at run time (`eval`, base64-decoded commands, globs that match
  a protected name, names split by quotes such as `.gi''t`). It does not run or parse the command: a
  path built at run time (`cd $(…)`, a variable), or a script or program that opens files on its own, is
  not seen. Once you approve a command, it can reach any file you can.
- **The security scan reads text.** It looks for the common tricks of malicious agent skills: download
  and run, reading keys and sending them out, persistence, hidden code and prompt injection. A careful
  attacker can write around any pattern, so a clean scan is no proof that an item is safe. Medium
  findings (install scripts, injection-like words in code comments) are shown and logged but don't
  block, because honest tools use them too. A model review can be fooled by the text it reads, which is
  why it never clears a flag. A package's install scripts that already ran are reported after the
  install, not undone. Claude Code has no switch for a plugin's skills or a subagent: turned off, they
  stay listed to the model and only their calls are refused.
- **The delete, install and https checks read text too.** A path or address a command builds at run
  time, or a script or program that deletes, downloads or connects on its own, is not seen. Deletes
  inside the project follow the permission mode: in `yolo` they run without asking.
- **Redirects and provider fetches.** Claude Code and Copilot follow redirects by their own rules. MCP
  servers make their own requests. An https address that redirects to http is not seen by MultiFox.
- **Claude Code keeps its own login.** The Claude Code process needs its `ANTHROPIC_*` / `CLAUDE_*`
  credentials (and AWS or Google ones for Bedrock or Vertex) to sign in, so its Bash tool can see them.
  Other credentials are scrubbed. Prefer `claude login` (an OAuth session) over an API key in the
  environment if that matters to you.
- **Provider runtimes have their own tools.** Claude Code and the Copilot CLI run their built-in tools
  in their own process. MultiFox checks every call they report through their permission callbacks, and
  routes Claude calls there even when a Claude settings rule would allow them. A tool that one of those
  runtimes runs without asking its host is outside MultiFox's control.
- **Agents run with your privileges.** Permission modes and approvals limit what an agent does, but a
  `--yolo` agent or an approved shell command can do anything you can. Run untrusted projects in a
  container or VM, or turn on sandbox mode (see "Sandbox threat model" above).
- **Local only.** MultiFox opens no network listeners. It sends prompts and file contents you give an
  agent to the provider you chose; check that provider's data terms.
