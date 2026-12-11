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

## Known limitations

These are design limits, not vulnerabilities. They are listed so you can decide what to trust.

- **Script tools are not sandboxed.** A `.multifox/tools/*.ts` tool runs in the MultiFox process with
  your user's full permissions. The only protection is the project trust gate: a project's tools do not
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
  container or VM.
- **Local only.** MultiFox opens no network listeners. It sends prompts and file contents you give an
  agent to the provider you chose; check that provider's data terms.
