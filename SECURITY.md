# Security Policy

## Reporting a vulnerability

Please report security issues privately via GitHub's
[private vulnerability reporting](https://github.com/DatBoiFox/MultiFox/security/advisories/new)
rather than opening a public issue. Include steps to reproduce and the affected version.
You can expect an initial response within a few days.

## Scope

MultiFox runs AI agents that can read and write files and execute shell commands on your machine.
Its safeguards are described in the README under "Security model": project trust and the trust
review, protected config paths, workspace scope, web approval, delegation limits, the allowlisted child
environment, secret references and terminal output sanitizing. Reports of ways to bypass those
safeguards are especially welcome. Examples include an agent that edits `.multifox/`, `.git/` or
Claude/Copilot settings, a read or web request that skips approval, untrusted project files that take
effect before `/trust`, or a credential that reaches an agent's shell or an MCP server.

## Sandbox threat model

Sandbox mode (`sandbox.enabled`, `/sandbox`) is an optional layer on top of the safeguards above. It
runs agent execution in a Docker Sandboxes (`sbx`) microVM, one per project, or, where sbx cannot run,
in a Docker container (`sandbox.backend`, see below). MultiFox itself, its approvals and its policy
checks stay on the host.

**What it is for.** Containing what an agent or a tool does once a call has been allowed: an approved
shell command, a `--yolo` agent, a malicious MCP server or package install, a prompt-injected agent. Inside
the VM they can reach only:

- the mounted workspaces. Read-only workspaces are enforced by the VM, also for shell commands, which
  the host-side text checks cannot fully see. In read-write workspaces, `.git/hooks`, `.git/config`,
  `.claude`, `.multifox` and `.github/workflows` are mounted read-only, because those run later on the
  host;
- the network allowed by the global sbx policy plus `sandbox.network.allow`, minus
  `sandbox.network.deny`;
- the environment variables MultiFox passes in.

The rest of the host (home folder, SSH keys, other projects, keychains) is not mounted.

**What it does not cover.**
- **Read-write workspaces are still writable** from inside the VM, apart from the read-only parts listed
  above. An agent can change source files that you later build or run on the host. Review changes as
  usual.
- **Credentials inside the VM.** Claude and Copilot logins are passed into the VM by name (`-e`), so they
  sit in the environment of the runtime there. Claude Code scrubs them from its subprocesses, but a
  process in the VM running as the same user could read them from `/proc`. Whether Copilot's shell tool
  inherits its token is not verified yet. Variables you list in `sandbox.env` are visible to agents.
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
  escape reaches that. MultiFox runs it as a non-root user with no capabilities, `no-new-privileges` and a
  process limit. `/proc/sys` is left writable so that Claude Code's Bash sandbox (bubblewrap) can run; a
  user without capabilities cannot change kernel settings through it.
- There is no credential proxy: logins are passed in by name, as with sbx (same limits as above).
- Network: by default the container is on an internal Docker network, and its only way out is an
  allowlist proxy container (model APIs, GitHub, package registries, plus `sandbox.network.allow`, minus
  `sandbox.network.deny`). Allowed hosts can still be used to send data out (a gist, a package publish).
  With `sandbox.docker.network: open` there is no egress control at all.
- Linux hosts: anyone in the `docker` group is effectively root on the host. That is Docker's own model,
  not something MultiFox changes.

## Known limitations

These are design limits, not vulnerabilities. They are listed so you can decide what to trust.

- **Script tools are not sandboxed unless sandbox mode is on.** Without it, a `.multifox/tools/*.ts` tool
  runs in the MultiFox process with your user's full permissions. The only protection is the project trust gate: a project's tools do not
  load until you run `/trust`, and editing them afterwards requires trusting again. Treat them like any
  script you run: read them first. A project script tool may only import packages and files inside
  `.multifox/tools/` (so trust pins everything it runs); imports built at run time are refused. That check
  reads the source as text, so it is a guard against mistakes, not a sandbox. YAML shell tools go through
  the normal shell permission checks.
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
  path or a path outside the working folders (absolute paths, `..`, `~`, `$HOME`, `%APPDATA%`, a bare
  `cd`), or builds a command at run time (`eval`, base64-decoded commands, globs that match a protected
  name). It does not run or parse the command: a path built at run time (`cd $(…)`, a variable), or a
  script or program that opens files on its own, is not seen. Once you approve a command, it can reach
  any file you can.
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
