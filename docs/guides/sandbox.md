# Sandbox

Sandbox mode runs your agents inside a microVM, one per project, using Docker Sandboxes (`sbx`). Where sbx cannot run, you can choose a plain Docker container instead (`backend: docker`, see [Docker container backend](#docker-container-backend)); MultiFox never switches to it by itself. MultiFox itself stays on your machine; what the agents run moves into the sandbox:

- BYOM agents: their file and shell tools, custom tools, workflow `run:` steps and stdio MCP servers;
- Claude agents: Claude Code itself, with its tools and MCP servers;
- Copilot agents: the Copilot runtime, with its tools and MCP servers.

Approvals, the protected paths and the working-folder checks still run in MultiFox, so they work the same as without a sandbox. The VM only sees your workspaces. Read-only workspaces are mounted read-only, so a shell command cannot write there either. In read-write workspaces, `.git/hooks`, `.git/config`, the folder `core.hooksPath` names (`.husky/`, say), `.claude`, `.multifox` and `.github/workflows` stay read-only inside the VM, because they run later on your machine.

The rest of `.git` stays writable, or git would not work inside the VM, so that protection is best effort. While the sandbox runs, MultiFox watches the git folders of your read-write workspaces: it removes a `.git/commondir` that appears and points to another folder (git would read config and hooks from there), puts a worktree's back, and warns when a git repository is created inside the sandbox, naming the programs its config would run. MultiFox's own git turns all of those off anyway; your own git and editor do not, so check `.git/config` after an untrusted agent ran.

## Requirements

| Host | Supported | Needs |
|---|---|---|
| Windows | Windows 11, x64 | Windows Hypervisor Platform; `winget install -h Docker.sbx` |
| macOS | 14 or later, Apple silicon | `brew trust docker/tap && brew install docker/tap/sbx` |
| Linux | Ubuntu 24.04+, x64 or arm64 | KVM (user in the `kvm` group); `apt install docker-sbx` |

Then sign in once with `sbx login`. `multifox sandbox doctor` (or `/sandbox` in the TUI) checks all of this and prints the missing steps with the exact commands. MultiFox never switches to Docker or starts Docker Desktop by itself. On a system sbx does not support (Windows 10, Windows on arm64, Intel Macs, other Linux distributions) you can choose the Docker container backend instead (`backend: docker`, see below).

## Turning it on

```yaml
# ~/.multifox/config.yaml or .multifox/config.yaml
sandbox:
  enabled: true
  onExit: stop          # stop (default) | remove | keep
  backend: sbx          # sbx (default) | docker
  network:
    allow: []           # extra hosts for this project's sandbox
    deny: []
  docker:
    network: allowlist  # allowlist (default) | open; docker backend only
  env: []               # host variables passed into the VM (visible to agents there)
```

Or for one run: `multifox --sandbox` / `multifox --no-sandbox`. In the TUI, `/sandbox on` and `/sandbox off` switch it for the session. Running agents restart in the new place. MultiFox keeps their history; the Claude or Copilot session itself starts over, with the conversation so far passed in as text. MultiFox asks before it does that.

`sandbox.required: true` (only in your global config) makes MultiFox refuse to run agents without a sandbox. An untrusted project may turn the sandbox on, but never off.

## The Sandbox panel

`/sandbox`, or a click on the `sandbox: …` badge in the status line, opens the panel:

- whether the sandbox can run here (or the setup steps; click a command to copy it);
- sandbox mode, the state and uptime, the folders with their access and path inside the VM, the network rules, and which agents use it;
- buttons, each with a key: `s` start, `x` stop, `r` restart, `b` rebuild, `d` remove, `o` open a shell in a new terminal window, `m` sandbox mode on/off, `c` check again.

The badge shows `starting…`, `running`, `stopped`, `error`, `off` or `unavailable`, and reads `sandbox (container): …` when the sandbox is a Docker container. Agents that run in the sandbox carry a 🔒 (`#` in ASCII mode) in the agent rail.

The same actions work as commands: `/sandbox start|stop|restart|rebuild|rm|shell|check`. Stopping or restarting while agents use the sandbox, and every rebuild or remove, asks first (`--yes` skips that).

## When the sandbox stops

When the sandbox stops (from the panel, `sbx stop` in another terminal, or a crash), MultiFox notices within about 10 seconds. The turns in progress are cancelled, and the agents show as **paused** in the rail and in `/status`, with their history kept. Sending one of them a message asks: **Start sandbox** or **Continue without sandbox** for this session. Either way your message is sent afterwards.

If the sandbox is not available (sbx not installed, not signed in, not supported here) or fails to start, MultiFox does not fall back by itself, neither to your machine nor to Docker. It shows the error and asks: retry, continue without sandbox for this session, or stop the agent. Headless `multifox run` stops with an error unless you pass `--allow-no-sandbox`.

## Workspace changes

The VM's folders are fixed when it is created. When you add or change a workspace while the sandbox runs, MultiFox offers to rebuild it now. Otherwise it is rebuilt with the new folders the next time MultiFox starts. A rebuild keeps your files but loses packages installed inside the VM.

## Lifecycle

The sandbox starts on first use and stops when MultiFox closes (`onExit: stop`), even when the terminal window is closed. Its disk is kept, so the next start is quick. Several MultiFox windows on one project share the sandbox; the last one to close stops it.

The VM is created from sbx's plain `shell` kit, with no agent preinstalled, because agents of every provider share it. On the first start MultiFox installs Node (the version on your machine), Claude Code (the version the Agent SDK was built for) and the Copilot runtime into the VM's home folder. That takes a minute or two once. Sandboxes an older MultiFox created from sbx's `claude` kit are rebuilt once.

From the shell: `multifox sandbox status | doctor | ls | start | stop [--all] | rebuild | rm [--all] | shell`. `rm --all` lists the sandboxes it would delete and asks first; add `--yes` in scripts.

## Docker container backend

`sandbox.backend` picks what runs the sandbox:

- `sbx` (default): only sbx. When it is not ready, MultiFox asks before agents run without it.
- `docker`: always a container, even where sbx would work. Only used when you set it; MultiFox never picks it by itself. The old value `auto` now means `sbx`.

A container is **weaker isolation** than a microVM. It shares the kernel with Docker Desktop's VM (Windows, macOS) or with your machine (Linux), and there is no credential proxy. The panel shows `container` instead of `microVM` and says so. MultiFox hardens it as far as plain Docker allows:

- it runs as a user without root (your own uid on Linux and macOS, so files it writes stay yours; never uid 0, even when MultiFox runs as root), with no capabilities, `no-new-privileges` and a process limit;
- the same folders as with sbx, at the same paths (`D:\x` → `/d/x`), read-only where they would be read-only in the VM;
- `/proc/sys` is writable inside the container, because Claude Code's Bash sandbox (which keeps the login out of its commands) needs it. The user there has no capabilities, so this does not reach kernel settings.

**Network.** With `docker.network: allowlist` (the default) the container has no route out. Its only way out is a small proxy container (`<name>-proxy`), which lets through only an allowlist: the Claude and GitHub/Copilot APIs and the common package registries (npm, PyPI, crates.io, Go, Maven, RubyGems, Debian), plus `sandbox.network.allow`, minus `sandbox.network.deny` (`*.example.com` also matches `example.com`). Programs find it through `HTTP(S)_PROXY`; ones that ignore those variables cannot connect at all. HTTPS goes through only to port 443, and a request always reaches the host its URL names (the proxy sets the Host header). `docker logs <name>-proxy` lists every allowed and refused host. A changed allow or deny list rebuilds the sandbox. A custom `ANTHROPIC_BASE_URL` host must be added to `network.allow`. With `docker.network: open` the container uses Docker's default network and reaches any host, and the allow/deny lists do not apply.

**Image.** By default MultiFox builds a small image once (`multifox-sandbox:1`: Debian with curl, git, bubblewrap and socat). Node, Claude Code (the version the Agent SDK was built for) and the Copilot runtime are installed into the container's home folder on first start, as with sbx. `sandbox.template` names your own image instead. It needs to be Debian- or Ubuntu-based (glibc) with `sh`, `bash`, `curl`, `tar`, `git`, `bubblewrap` and `socat`.

**Requirements.** Docker Desktop (Windows 10/11, macOS) in Linux-containers mode, or Docker Engine on Linux with your user in the `docker` group. `multifox sandbox doctor` shows what is missing.

## Limits

- Logins: Claude and Copilot tokens are passed into the VM by name (`-e`), so they are in the environment of the runtime there. Claude Code's own subprocesses do not get them. Claude uses a token or key saved with `/login claude`, else your Claude Code login. Copilot needs a token: a fine-grained token saved with `/login copilot`, or `COPILOT_GITHUB_TOKEN`. A `copilot login` or `gh auth login` stays on your machine and cannot be passed in.
- Claude Code's own Bash sandbox, which keeps the login out of its commands, puts empty placeholder files in the folders it may write to while a Claude agent runs (`.env*`, `package.json`, lock files, `.npmrc`, `node_modules/.bin`, …), for the ones that don't exist yet. In a repository it also adds some to `.git` (`commondir` pointing to `.git` itself, `config.worktree`, empty folders such as `lfs` and `worktrees`). MultiFox removes them when the Claude session ends, but only the ones that are still empty. While the agent runs, tools on your machine can see them.
- Folders mounted from Windows cannot hold symlinks. `npm install` inside a mounted project, `node_modules/.bin` and repos with symlinks may break inside the sandbox.
- sbx turns on SSH-agent forwarding and opening host URLs by default. `multifox sandbox doctor` warns about both; turn them off with `sbx settings` if you don't need them.
- With sbx, the network reaches whatever the global sbx policy allows, plus `sandbox.network.allow`. With the docker backend, see [above](#docker-container-backend).
- Switching between sbx and docker creates a new sandbox in the other backend; the old one stays until you remove it there (`sbx rm`, `docker rm -f`).
