# Sandbox

Sandbox mode runs your agents inside a microVM, one per project, using Docker Sandboxes (`sbx`). MultiFox itself stays on your machine; what the agents run moves into the VM:

- BYOM agents: their file and shell tools, custom tools, workflow `run:` steps and stdio MCP servers;
- Claude agents: Claude Code itself, with its tools and MCP servers;
- Copilot agents: the Copilot runtime, with its tools and MCP servers.

Approvals, the protected paths and the working-folder checks still run in MultiFox, so they work the same as without a sandbox. The VM only sees your workspaces. Read-only workspaces are mounted read-only, so a shell command cannot write there either. In read-write workspaces, `.git/hooks`, `.git/config`, `.claude`, `.multifox` and `.github/workflows` stay read-only inside the VM, because they run later on your machine.

## Requirements

| Host | Supported | Needs |
|---|---|---|
| Windows | Windows 11, x64 | Windows Hypervisor Platform; `winget install -h Docker.sbx` |
| macOS | 14 or later, Apple silicon | `brew trust docker/tap && brew install docker/tap/sbx` |
| Linux | Ubuntu 24.04+, x64 or arm64 | KVM (user in the `kvm` group); `apt install docker-sbx` |

Then sign in once with `sbx login`. `multifox sandbox doctor` (or `/sandbox` in the TUI) checks all of this and prints the missing steps with the exact commands. On a system sbx does not support, MultiFox runs normally without a sandbox.

## Turning it on

```yaml
# ~/.multifox/config.yaml or .multifox/config.yaml
sandbox:
  enabled: true
  onExit: stop          # stop (default) | remove | keep
  network:
    allow: []           # extra hosts for this project's sandbox
    deny: []
  env: []               # host variables passed into the VM (visible to agents there)
```

Or for one run: `multifox --sandbox` / `multifox --no-sandbox`. In the TUI, `/sandbox on` and `/sandbox off` switch it for the session. Running agents restart in the new place. MultiFox keeps their history; the Claude or Copilot session itself starts over, with the conversation so far passed in as text. MultiFox asks before it does that.

`sandbox.required: true` (only in your global config) makes MultiFox refuse to run agents without a sandbox. An untrusted project may turn the sandbox on, but never off.

## The Sandbox panel

`/sandbox`, or a click on the `sandbox: …` badge in the status line, opens the panel:

- whether the sandbox can run here (or the setup steps; click a command to copy it);
- sandbox mode, the state and uptime, the folders with their access and path inside the VM, the network rules, and which agents use it;
- buttons, each with a key: `s` start, `x` stop, `r` restart, `b` rebuild, `d` remove, `o` open a shell in a new terminal window, `m` sandbox mode on/off, `c` check again.

The badge shows `starting…`, `running`, `stopped`, `error`, `off` or `unavailable`. Agents that run in the sandbox carry a 🔒 (`#` in ASCII mode) in the agent rail.

The same actions work as commands: `/sandbox start|stop|restart|rebuild|rm|shell|check`. Stopping or restarting while agents use the sandbox, and every rebuild or remove, asks first (`--yes` skips that).

## When the sandbox stops

When the sandbox stops (from the panel, `sbx stop` in another terminal, or a crash), MultiFox notices within about 10 seconds. The turns in progress are cancelled, and the agents show as **paused** in the rail and in `/status`, with their history kept. Sending one of them a message asks: **Start sandbox** or **Continue without sandbox** for this session. Either way your message is sent afterwards.

If the sandbox fails to start, MultiFox does not fall back to your machine by itself. It asks: retry, run without sandbox for this session, or stop the agent. Headless `multifox run` stops with an error unless you pass `--allow-no-sandbox`.

## Workspace changes

The VM's folders are fixed when it is created. When you add or change a workspace while the sandbox runs, MultiFox offers to rebuild it now. Otherwise it is rebuilt with the new folders the next time MultiFox starts. A rebuild keeps your files but loses packages installed inside the VM.

## Lifecycle

The sandbox starts on first use and stops when MultiFox closes (`onExit: stop`), even when the terminal window is closed. Its disk is kept, so the next start is quick. Several MultiFox windows on one project share the sandbox; the last one to close stops it.

From the shell: `multifox sandbox status | doctor | ls | start | stop [--all] | rebuild | rm [--all] | shell`.

## Limits

- Logins: Claude and Copilot tokens are passed into the VM by name (`-e`), so they are in the environment of the runtime there. Claude Code's own subprocesses do not get them.
- Folders mounted from Windows cannot hold symlinks. `npm install` inside a mounted project, `node_modules/.bin` and repos with symlinks may break inside the sandbox.
- sbx turns on SSH-agent forwarding and opening host URLs by default. `multifox sandbox doctor` warns about both; turn them off with `sbx settings` if you don't need them.
- The network reaches whatever the global sbx policy allows, plus `sandbox.network.allow`.
