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
  script you run: read them first. YAML shell tools go through the normal shell permission checks.
- **No keychain, weaker storage.** Login tokens go to the OS keychain when `@napi-rs/keyring` loads. If
  it is missing, they go to an AES-256-GCM file (`secrets.enc.json`) whose random key sits next to it in
  an owner-only `secrets.key`. That protects against backups and stray copies of the folder, not against
  malware or another process running as you. On Windows the owner-only protection comes from the profile
  folder's ACL, since file modes are not enforced there. `/accounts` shows which backend is in use.
- **Shell commands are matched as text.** MultiFox asks before a shell command that names a protected
  path and refuses edits to those paths, but it does not parse what a command does. An approved
  command, a script it runs, or a `yolo` agent can still reach any file you can.
- **Provider runtimes have their own tools.** Claude Code and the Copilot CLI run their built-in tools
  in their own process. MultiFox checks every call they report through their permission callbacks, and
  routes Claude calls there even when a Claude settings rule would allow them. A tool that one of those
  runtimes runs without asking its host is outside MultiFox's control.
- **Agents run with your privileges.** Permission modes and approvals limit what an agent does, but a
  `--yolo` agent or an approved shell command can do anything you can. Run untrusted projects in a
  container or VM.
- **Local only.** MultiFox opens no network listeners. It sends prompts and file contents you give an
  agent to the provider you chose; check that provider's data terms.
