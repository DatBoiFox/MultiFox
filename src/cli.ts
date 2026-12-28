import { Command } from "commander";
import { resolve, join } from "node:path";
import YAML from "yaml";
import { VERSION } from "./version";
import { loadConfig, initProject, setConfigValue, ConfigWatcher } from "./config/loader";
import { securityFlagsIn, securityNote, securityOf, securityOverrides } from "./config/security";
import type { Config } from "./config/schema";
import { AgentManager } from "./core/agent-manager";
import { ModelCatalog } from "./core/model-catalog";
import { listAgents, getAgent, saveAgent, removeAgent, agentProblems } from "./registry/agents";
import { listSkills, saveSkill, removeSkill, skillProblems } from "./registry/skills";
import { listMcp, saveMcp, removeMcp, mcpProblems } from "./registry/mcp";
import {
  insecureBaseURL,
  listProviders,
  providerProblems,
  saveProvider,
  removeProvider,
  resolveProviderRef,
} from "./registry/providers";
import { readJson } from "./registry/fs-utils";
import { untrustProject, isTrusted, trustReview, trustReviewed, formatTrustReview } from "./config/trust";
import { createInterface } from "node:readline/promises";
import { getAdapter } from "./providers/provider";
import { mask } from "./config/secrets";
import { defaultSecretStore } from "./auth";
import { cleanupSaved } from "./core/cleanup";
import { welcomeSeen } from "./tui/welcome-state";
import { cleanLabel, sanitizeTerminal } from "./core/sanitize";
import { headlessDenial, type HeadlessRequest } from "./core/headless";
import { askModel } from "./commands/draft";
import { CapabilityRegistry, type CapabilityEntry } from "./registry/capabilities";
import { tokenize } from "./commands/parse";
import type { AgentSnapshot, PermissionMode, TranscriptEntry } from "./core/types";
import type { AgentRuntime } from "./core/agent-runtime";
import { formatDuration, formatTokens, progressBar } from "./tui/theme";
import { onShutdown, runShutdown } from "./core/shutdown";
import { formatSupport } from "./sandbox/support";
import { SANDBOX_PREFIX, pidAlive } from "./sandbox/manager";

const program = new Command();

program
  .name("multifox")
  .description(
    "🦊 MultiFox — run and coordinate many AI agents (Claude, GitHub Copilot, any OpenAI-compatible BYOM) from one terminal",
  )
  .version(VERSION, "-v, --version")

  // Global options go before the subcommand, so `agent add x --provider p` reaches the subcommand.
  .enablePositionalOptions()
  .option("-C, --cwd <dir>", "working directory", process.cwd())
  .option("-p, --provider <name>", "default provider for this run")
  .option("-m, --model <model>", "model for this run: a name, provider/model or an alias from config")
  .option("-a, --agent <name>", "default agent template for this run")
  .option("--permissions <mode>", "ask | auto-edits | yolo")
  .option("--ascii", "force ASCII icons")
  .option("--no-alt-screen", "render in the main terminal buffer")
  .option("--no-mouse", "keyboard only (keeps the terminal's own click-drag selection)")
  .option("--sandbox", "run agents in the project's sandbox (sbx microVM or Docker container) for this run")
  .option("--no-sandbox", "do not use the sandbox for this run")
  .option("--no-security-scan", "skip the malware scan of tools, skills, plugins and MCP servers for this run")
  .option("--no-install-approval", "let agents install, download and clone without asking for this run")
  .option(
    "--add-dir <dir>",
    "another working folder for all agents for this run, e.g. a sibling repo (repeat for more)",
    (v: string, prev: string[]) => [...prev, v],
    [] as string[],
  );

/** Add the --add-dir folders to a manager; a bad one stops the run with a clear message. */
function addDirs(manager: AgentManager, say: (line: string) => void): void {
  for (const d of (globalOpts()["addDir"] as string[] | undefined) ?? []) {
    say(manager.addWorkDir(d));
  }
}

function overrides(opts: Record<string, unknown>): Partial<Config> {
  const o: Partial<Config> = {};

  if (opts.provider) {
    o.defaultProvider = String(opts.provider);
  }

  if (opts.model) {
    // --model takes an alias, provider/model, provider:model or a bare model name.
    const base = loadConfig(resolve(String(opts.cwd ?? process.cwd())));

    const named = new ModelCatalog(base).resolve(
      String(opts.model),
      String(opts.provider ?? base.config.defaultProvider),
    );

    if (!named) {
      o.defaultModel = String(opts.model);
    } else {
      if (!opts.provider) {
        o.defaultProvider = named.provider;
      }

      if (named.model) {
        o.defaultModel = named.model;
      }
    }
  }

  if (opts.agent) {
    o.defaultAgent = String(opts.agent);
  }

  if (opts.permissions) {
    o.permissions = opts.permissions as PermissionMode;
  }

  if (opts.ascii) {
    o.icons = "ascii";
  }

  if (typeof opts.sandbox === "boolean") {
    // Deep-merged over the loaded config, so the other sandbox settings stay.
    o.sandbox = { enabled: opts.sandbox } as Config["sandbox"];
  }

  // One-run switches; deep-merged too, so the other security settings stay.
  const security = securityOverrides(opts);

  if (security) {
    o.security = security as Config["security"];
  }

  return o;
}

const globalOpts = () => program.opts<Record<string, unknown> & { cwd: string }>();
const cwd        = () => resolve(globalOpts().cwd);
const paths      = () => loadConfig(cwd()).paths;

// ── Start-up hardening (every command) ────────────────────────────────
/** Shown once: the old secrets file was migrated or removed (see SecretStore.migrateLegacy). */
let startupNotice: string | undefined;

program.hook("preAction", async (_root, action) => {
  // Windows: a bare program name never resolves to a file in the current folder (a cloned repo),
  // for MultiFox and every process it starts.
  if (process.platform === "win32") {
    process.env.NoDefaultCurrentDirectoryInExePath = "1";
  }

  try {
    startupNotice = await defaultSecretStore().migrateLegacy();
  } catch {
    startupNotice = undefined;
  }

  // The TUI shows it in the session instead (the alternate screen would hide it).
  if (startupNotice && action !== program) {
    console.error(`⚠ ${startupNotice}`);
  }
});

// ── Interactive TUI (default) ─────────────────────────────────────────
program.action(async () => {
  const opts = globalOpts();
  const dir  = cwd();

  const [{ render }, React, { App }, icons, mouse, { MouseProvider }] = await Promise.all([
    import("ink"),
    import("react"),
    import("./tui/App"),
    import("./tui/icons"),
    import("./tui/mouse"),
    import("./tui/Clickable"),
  ]);

  let loaded    = loadConfig(dir, overrides(opts));
  const manager = new AgentManager(loaded.config, loaded.paths, dir);

  manager.securityFlags = securityFlagsIn(opts);

  addDirs(manager, (line) => manager.notify(line));

  if (startupNotice) {
    manager.notify(startupNotice);
  }

  for (const p of loaded.problems ?? []) {
    manager.notify(`⚠ ${p}`);
  }

  icons.loadIconOverrides(loaded.paths);

  const iconMode    = icons.detectIconMode(loaded.config.icons);
  let shownProblems = "";

  const reload = () => {
    try {
      loaded         = loadConfig(dir, overrides(opts));
      manager.config = loaded.config;
      manager.paths  = loaded.paths;
      icons.loadIconOverrides(loaded.paths);

      // Files edited while running: say once what could not be read.
      const problems = [
        ...agentProblems(
          loaded.paths,
          listSkills(loaded.paths).map((s) => s.name),
        ),
        ...skillProblems(loaded.paths),
        ...providerProblems(loaded.paths),
      ];

      const key = problems.join("|");

      if (key !== shownProblems && problems.length) {
        manager.notify(
          `${problems[0]}${problems.length > 1 ? ` (+${problems.length - 1} more, see /agents and /skills)` : ""}`,
        );
      }

      shownProblems = key;

      // A tool, skill or MCP server added or changed: look at it again.
      void manager.scanCapabilities().catch(() => undefined);
    } catch (err) {
      manager.notify(`Config error: ${(err as Error).message}`);
    }
  };

  const watcher = new ConfigWatcher(loaded.paths);

  watcher.on("change", reload);

  // One shutdown, however many ways ask for it (/quit, Ctrl+C twice, the exit path): every caller
  // waits for the same run, so nothing exits while the sandbox is still being stopped.
  let shuttingDown: Promise<void> | undefined;

  const shutdown = () =>
    (shuttingDown ??= (async () => {
      watcher.close();

      await manager.shutdown();
    })());

  onShutdown(shutdown, () => manager.sandbox.exitFallback());

  // Old saved tool output and helper answers go, in the background.
  void cleanupSaved(loaded.paths, loaded.config.cleanup.keepDays);

  // Support check and leftovers from a killed session, in the background (startup is not slowed).
  void manager.sandbox.startupCheck();

  // What every tool, skill, plugin and MCP server can do, in the background (the capability registry).
  manager.capabilityScans = true;

  // A model's second opinion on flagged items (it explains; it never clears a flag).
  manager.reviewer = (prompt) => askModel(manager, prompt, 120_000);
  void manager.scanCapabilities().catch(() => undefined);

  const altScreen = opts.altScreen !== false;
  const useMouse  = opts.mouse !== false && loaded.config.mouse && Boolean(process.stdin.isTTY && process.stdout.isTTY);

  mouse.mouseLog(
    `startup v${VERSION} · mouse ${useMouse ? "on" : "off"} (flag ${opts.mouse !== false}, config ${loaded.config.mouse}, stdin tty ${Boolean(process.stdin.isTTY)}, stdout tty ${Boolean(process.stdout.isTTY)}) · alt screen ${altScreen}`,
  );

  // The wrapper also remaps keys (see remapKeys), so it is used without the mouse too.
  const keyInput   = process.stdin.isTTY ? mouse.createMouseStdin(process.stdin) : undefined;
  const mouseInput = useMouse ? keyInput : undefined;

  const appEl = React.createElement(App, {
    manager,
    version: VERSION,
    iconMode,
    reload,
    watchAuth: true,
    welcome:   !welcomeSeen(loaded.paths.global.root),
    onExit:    () => void shutdown(),
  });

  const tree = mouseInput
    ? React.createElement(MouseProvider, { events: mouseInput.events, altScreen, children: appEl })
    : appEl;

  const app = render(tree, {
    exitOnCtrlC:     false,
    alternateScreen: altScreen,
    maxFps:          20,
    ...(keyInput ? { stdin: keyInput.stdin } : {}),
    ...(mouseInput && altScreen ? { stdout: mouse.anchorAltScreen(process.stdout) } : {}),
  });

  const disableMouse = mouseInput ? mouse.enableMouse(process.stdout) : undefined;

  await app.waitUntilExit();

  disableMouse?.();

  await runShutdown();

  process.exit(0);
});

// ── init ──────────────────────────────────────────────────────────────
program
  .command("init")
  .description("create .multifox/ (config, agents, skills, mcp.json) in the current directory and ~/.multifox")
  .action(() => {
    const { created, paths: p } = initProject(cwd());

    console.log(created.length ? `Created:\n${created.map((c) => `  ${c}`).join("\n")}` : "Already initialized.");
    console.log(`\nProject: ${p.project.root}\nGlobal:  ${p.global.root}`);
  });

// ── trust ─────────────────────────────────────────────────────────────
program
  .command("trust")
  .description("trust this project's .multifox config (MCP servers, providers, agent permissions, shell)")
  .option("--revoke", "stop trusting it")
  .option("-y, --yes", "trust without asking (scripts); the review is still printed")
  .action(async (o: { revoke?: boolean; yes?: boolean }) => {
    const p = paths();

    if (o.revoke) {
      untrustProject(p);

      return console.log(`No longer trusting ${p.project.root}`);
    }

    const review = trustReview(p);

    console.log(formatTrustReview(review.entries));

    if (!review.entries.length) {
      return;
    }

    // The project's items the security scan flagged stay blocked after trusting: say so before asking.
    const registry = new CapabilityRegistry(() => p);

    await registry.refresh().catch(() => undefined);

    const flagged = registry.projectFlagged();

    if (flagged.length) {
      console.error(
        `\n✖ The security scan flagged ${flagged.length === 1 ? "1 item" : `${flagged.length} items`} in this project. ${flagged.length === 1 ? "It stays" : "They stay"} blocked after trusting until you review ${flagged.length === 1 ? "it" : "them"} in /capabilities:`,
      );

      for (const e of flagged) {
        console.error(`  ${cleanLabel(CapabilityRegistry.blockReason(e))}`);
      }
    }

    if (!o.yes) {
      if (!process.stdin.isTTY) {
        console.error("\nNot trusted: confirm interactively, or pass --yes after reviewing the files above.");
        process.exitCode = 1;

        return;
      }

      if (!(await confirmCli(`\nTrust ${p.project.root}?`))) {
        return console.log("Not trusted.");
      }
    }

    if (!trustReviewed(p, review.hash)) {
      console.error("The files changed while you were reviewing them; run `multifox trust` again.");
      process.exitCode = 1;

      return;
    }

    console.log(`Trusted ${p.project.root}. Any later edit made outside MultiFox requires trusting again.`);
  });

// ── run (headless) ────────────────────────────────────────────────────
program
  .command("run")
  .description("run one agent headlessly on a prompt and stream its output (helpers it spawns run too)")
  .argument("<agent>", "agent template or provider[:model] (e.g. lead, claude, ollama:qwen3-coder)")
  .argument("<prompt...>", "the prompt")
  .option("--model <model>", "model override")
  .option("--mode <mode>", "start in a mode (plan, research, build, guided, review or a custom one)")
  .option("--worktree", "run in a dedicated git worktree")
  .option("--yolo", "auto-approve every tool call")
  .option("--auto-edits", "auto-approve file edits (shell still denied)")
  .option("--json", "print events as JSON lines")
  .option("--allow-no-sandbox", "if the sandbox is not available or fails to start, run without it instead of stopping")
  .action(
    async (
      agentRef: string,
      promptParts: string[],
      o: {
        model?: string;
        mode?: string;
        worktree?: boolean;
        yolo?: boolean;
        autoEdits?: boolean;
        json?: boolean;
        allowNoSandbox?: boolean;
      },
    ) => {
      const { config, paths: p, problems } = loadConfig(cwd(), overrides(globalOpts()));
      const manager                        = new AgentManager(config, p, cwd());
      const permissions: PermissionMode    = o.yolo ? "yolo" : o.autoEdits ? "auto-edits" : config.permissions;
      const securityOff                    = securityNote(securityOf(config));

      manager.securityFlags = securityFlagsIn(globalOpts());

      for (const line of problems ?? []) {
        console.error(`⚠ ${line}`);
      }

      // A protection that is off is said at the start of the log.
      if (securityOff) {
        console.error(`⚠ ${securityOff}${manager.securityFlags.length ? ` (${manager.securityFlags.join(" ")})` : ""}`);
      }

      addDirs(manager, (line) => console.error(line));
      manager.on("notify", (m: string) => console.error(m));

      // Flagged items are skipped (or, set to warn, loaded): one line each (no model review without a TUI).
      manager.on("flagged", (entries: CapabilityEntry[]) => {
        for (const e of entries) {
          const blocked = manager.blocks(e);

          console.error(`${blocked ? "✖" : "⚠"} ${CapabilityRegistry.blockReason(e, blocked)}`);
        }
      });

      // The quick file scan only: MCP servers are listed when the agent connects to them.
      manager.capabilityScans = true;

      await manager.capabilities.refresh().catch(() => undefined);

      onShutdown(
        () => manager.shutdown(),
        () => manager.sandbox.exitFallback(),
      );

      // Headless: nobody to ask, so a sandbox that is not available or fails to start stops the run
      // unless --allow-no-sandbox.
      manager.sandbox.onStartFailure = async (reason, allowHost) => {
        console.error(`✖ The sandbox did not start: ${reason}`);

        return o.allowNoSandbox && allowHost ? "host" : "stop";
      };

      // Headless: anything that still needs approval is denied (there is nobody to ask).
      manager.on("permission", (req: HeadlessRequest & { agentId: string }) => {
        const { event, text } = headlessDenial(req, manager.get(req.agentId)?.name);

        log(event, text);
        manager.resolvePermission(req.agentId, "no");
      });

      const log = (obj: Record<string, unknown>, text: string) => {
        if (o.json) {
          process.stdout.write(JSON.stringify(obj) + "\n");
        } else {
          process.stderr.write(text + "\n");
        }
      };

      const attach = (a: AgentRuntime) => {
        let printed = 0;

        const flush = (all: boolean) => {
          // The last entry may still be streaming; print it once the agent goes idle.
          for (; printed < a.transcript.length - (all ? 0 : 1); printed++) {
            emit(a, a.transcript[printed]!);
          }
        };

        a.on("update", () => flush(false));
        a.on("idle", () => flush(true));
      };

      let leadId = "";

      const emit = (a: AgentRuntime, e: TranscriptEntry) => {
        const tag = a.id === leadId ? "" : `[${a.name}] `;

        if (o.json) {
          return void process.stdout.write(JSON.stringify({ agent: a.name, ...e }) + "\n");
        }

        if (e.kind === "assistant") {
          process.stdout.write(`${tag}${e.text}\n`);
        } else if (e.kind === "tool_call") {
          process.stderr.write(
            `${tag}⚙ ${e.text} ${sanitizeTerminal(JSON.stringify(e.meta?.input ?? {}), { keepSgr: false }).slice(0, 120)}\n`,
          );
        } else if (e.kind === "error") {
          process.stderr.write(`${tag}✖ ${e.text}\n`);
        } else if (e.kind === "system" || e.kind === "message") {
          process.stderr.write(`${tag}${e.text}\n`);
        }
      };

      manager.on("spawn", attach);

      const lead = await manager.spawn({
        agent:     agentRef,
        model:     o.model,
        mode:      o.mode,
        workspace: o.worktree ? "worktree" : undefined,
        permissions,
      });

      leadId = lead.id;

      if (lead.state === "error") {
        // Said once more, and flushed before exiting: an unflushed pipe would drop the reason.
        await writeOut(process.stderr, `✖ ${lead.name} could not start: ${lead.detail ?? "unknown error"}\n`);
        await runShutdown();

        process.exit(1);
      }

      lead.send(promptParts.join(" "));

      await lead.waitForIdle();

      // Let helpers that were started without waiting finish too.
      for (;;) {
        const busy = manager.list().filter((a) => a.busy);

        if (!busy.length) {
          break;
        }

        await Promise.all(busy.map((a) => a.waitForIdle()));
      }

      const failed = lead.snapshot().state === "error";

      await runShutdown();

      process.exit(failed ? 1 : 0);
    },
  );

// ── status ────────────────────────────────────────────────────────────
program
  .command("status")
  .description("show agents of the running MultiFox session in this project, plus tasks and locks")
  .option("--json", "machine readable output")
  .action((o: { json?: boolean }) => {
    const p = paths();

    const snap = readJson<{ pid: number; updatedAt: number; agents: AgentSnapshot[] }>(
      join(p.project.state, "agents.json"),
    );

    const tasks    = readJson<{ tasks: unknown[] }>(join(p.project.state, "tasks.json"))?.tasks ?? [];
    const locks    = readJson<unknown[]>(join(p.project.state, "locks.json")) ?? [];
    const alive    = snap ? pidAlive(snap.pid) : false;
    const trusted  = isTrusted(p);
    const security = securityOf(loadConfig(cwd()).config);

    if (o.json) {
      return console.log(
        JSON.stringify({ running: alive, trusted, security, ...(snap ?? { agents: [] }), tasks, locks }, null, 2),
      );
    }

    if (!trusted) {
      console.log(
        "⚠ project config (.multifox/, .claude/settings) is not trusted (run `multifox trust` after reviewing it)\n",
      );
    }

    const off = securityNote(security);

    if (off) {
      console.log(`⚠ ${off} (~/.multifox/config.yaml)\n`);
    }

    if (!snap || !snap.agents.length) {
      console.log("No agents recorded for this project.");
    } else {
      console.log(
        `${alive ? "🦊 session running" : "session not running (last known state)"} · pid ${snap.pid} · updated ${new Date(snap.updatedAt).toLocaleTimeString()}\n`,
      );

      // The state files can come from a cloned repo or carry model-written notes: no escapes.
      for (const a of snap.agents) {
        console.log(
          `${cleanLabel(String(a.name)).padEnd(16)} ${cleanLabel(`${a.provider}:${a.model}`).padEnd(28)} ${cleanLabel(String(a.state)).padEnd(9)} ${progressBar(a.progress, 10, true)} ${String(a.progress ?? "").padStart(3)}% ${formatDuration(a.activeMs).padStart(6)} ${formatTokens(a.inputTokens + a.outputTokens).padStart(6)}  ${cleanLabel(String(a.task ?? ""))}`,
        );
      }
    }

    if (tasks.length) {
      console.log(sanitizeTerminal(`\nTasks:\n${YAML.stringify(tasks)}`, { keepSgr: false }));
    }

    if (locks.length) {
      console.log(sanitizeTerminal(`Locks:\n${YAML.stringify(locks)}`, { keepSgr: false }));
    }
  });

const scopeOpt = (o: { global?: boolean }) => (o.global ? "global" : "project");

/** Write and wait until it is handed to the OS, so a following process.exit keeps it. */
function writeOut(stream: NodeJS.WriteStream, text: string): Promise<void> {
  return new Promise((resolve) => stream.write(text, () => resolve()));
}

/** Ask a yes/no question on the terminal; without one, refuse and point at --yes. */
async function confirmCli(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) {
    throw new Error(`${question} Run it again with --yes to confirm.`);
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });

  try {
    return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
  } finally {
    rl.close();
  }
}

/** Report an `rm`: a name that was not there is an error (exit code 1), so scripts notice. */
function removed(ok: boolean, name: string): void {
  if (!ok) {
    throw new Error(`Not found: ${name}`);
  }

  console.log("Removed");
}

// ── workspace ─────────────────────────────────────────────────────────
const workspace = program
  .command("workspace")
  .alias("ws")
  .description("the folders agents may use (.multifox/workspaces.json): read-write or read-only");

/** Run a change through a manager (no session state), print its line, and close it. */
async function withWorkspaces(fn: (m: AgentManager) => string | void): Promise<void> {
  const loaded = loadConfig(cwd(), {});
  const m      = new AgentManager(loaded.config, loaded.paths, cwd(), { persist: false });

  try {
    const out = fn(m);

    if (out) {
      console.log(out);
    }
  } catch (err) {
    console.error((err as Error).message);
    process.exitCode = 1;
  } finally {
    await m.shutdown();
  }
}

const accessOpt = (o: { ro?: boolean; access?: string }) => {
  const a = o.ro ? "read-only" : o.access;

  if (a !== undefined && a !== "read-only" && a !== "read-write") {
    throw new Error("--access must be read-write or read-only");
  }

  return a as "read-only" | "read-write" | undefined;
};

workspace
  .command("list", { isDefault: true })
  .alias("ls")
  .action(() =>
    withWorkspaces((m) => {
      for (const w of m.workspaces) {
        console.log(
          `${w.primary ? "*" : " "} ${cleanLabel(w.name).padEnd(20)} ${(w.access === "read-only" ? "ro" : "rw").padEnd(3)} ${w.source.padEnd(8)} ${cleanLabel(w.dir)}`,
        );
      }

      for (const p of m.workspaceProblems) {
        console.error(`! ${cleanLabel(p)}`);
      }
    }),
  );

workspace
  .command("add <path>")
  .option("--name <name>", "short label (default: the folder name)")
  .option("--ro", "read-only: agents may read, writes are refused")
  .option("--access <access>", "read-write (default) or read-only")
  .option("--primary", "agents start in this folder")
  .action((path: string, o: { name?: string; ro?: boolean; access?: string; primary?: boolean }) =>
    withWorkspaces((m) => m.addWorkspace({ path, name: o.name, access: accessOpt(o), primary: o.primary })),
  );

workspace
  .command("rm <ws>")
  .alias("remove")
  .description("remove a workspace by name or folder (the folder itself is kept)")
  .action((ref: string) => withWorkspaces((m) => m.removeWorkspace(ref)));

workspace
  .command("edit <ws>")
  .option("--path <path>", "another folder")
  .option("--name <name>")
  .option("--ro", "make it read-only")
  .option("--access <access>", "read-write or read-only")
  .option("--primary", "agents start in this folder")
  .option("--no-primary", "no longer primary")
  .action((ref: string, o: { path?: string; name?: string; ro?: boolean; access?: string; primary?: boolean }) =>
    withWorkspaces((m) =>
      m.editWorkspace(ref, {
        ...(o.path !== undefined ? { path: o.path } : {}),
        ...(o.name !== undefined ? { name: o.name } : {}),
        ...(accessOpt(o) ? { access: accessOpt(o) } : {}),
        ...(o.primary !== undefined ? { primary: o.primary } : {}),
      }),
    ),
  );

workspace
  .command("migrate")
  .description("move additionalDirectories from .multifox/config.yaml into workspaces.json")
  .action(() => withWorkspaces((m) => m.migrateConfigDirs()));

// ── sandbox ───────────────────────────────────────────────────────────
const sandbox = program
  .command("sandbox")
  .description(
    "the project's sandbox (sbx microVM or Docker container): status, doctor, start, stop, rebuild, rm, shell, ls",
  );

/** A manager for sandbox commands (no session state, no agents). */
async function withSandbox(fn: (m: AgentManager) => Promise<void> | void): Promise<void> {
  const loaded = loadConfig(cwd(), overrides(globalOpts()));
  const m      = new AgentManager(loaded.config, loaded.paths, cwd(), { persist: false });

  m.on("notify", (line: string) => console.error(line));

  try {
    await fn(m);
  } catch (err) {
    console.error(`✖ ${(err as Error).message}`);
    process.exitCode = 1;
  } finally {
    await m.shutdown();
  }
}

/** Fails with the setup steps when the sandbox cannot run here. */
async function readySandbox(m: AgentManager): Promise<void> {
  const s = await m.sandbox.support();

  if (s.state !== "ready") {
    throw new Error(formatSupport(s).join("\n"));
  }
}

sandbox
  .command("status", { isDefault: true })
  .description("support status, sandbox mode, and this project's sandbox with its folders")
  .action(() =>
    withSandbox(async (m) => {
      const s = await m.sandbox.support();
      const c = m.config.sandbox;

      console.log(formatSupport(s).join("\n"));

      console.log(
        `\nSandbox mode: ${c.enabled || c.required ? "on" : "off"}${c.required ? " (required)" : ""} · on exit: ${c.onExit}`,
      );

      console.log(`Sandbox:      ${m.sandbox.name}`);

      if (s.state !== "ready") {
        return;
      }

      const info = await m.sandbox.status();

      console.log(`State:        ${info ? info.rawState : "not created"}`);
      console.log("Folders:");

      for (const mt of info?.mounts.length ? info.mounts : m.sandbox.mounts()) {
        console.log(`  ${mt.readOnly ? "ro" : "rw"} ${cleanLabel(mt.host)}  →  ${m.sandbox.guestDir(mt.host) ?? "?"}`);
      }

      if (info && !m.sandbox.mountsMatch(info.mounts)) {
        console.log("\n⚠ The workspaces changed since the sandbox was created: multifox sandbox rebuild");
      }
    }),
  );

sandbox
  .command("doctor")
  .description("check whether the sandbox can run here, and what to set up")
  .action(() =>
    withSandbox(async (m) => {
      const s = await m.sandbox.support(true);

      console.log(formatSupport(s).join("\n"));

      if (s.state !== "ready") {
        process.exitCode = 1;
      }
    }),
  );

sandbox
  .command("ls")
  .description("every MultiFox sandbox on this machine")
  .action(() =>
    withSandbox(async (m) => {
      await readySandbox(m);

      const all = await m.sandbox.backend.list(SANDBOX_PREFIX);

      if (!all.length) {
        return console.log("No MultiFox sandboxes.");
      }

      for (const vm of all) {
        console.log(
          `${vm.name === m.sandbox.name ? "*" : " "} ${vm.name.padEnd(18)} ${vm.rawState.padEnd(9)} ${cleanLabel(vm.mounts[0]?.host ?? "")}`,
        );
      }
    }),
  );

sandbox
  .command("start")
  .description("create (or rebuild) and start this project's sandbox, and set it up")
  .action(() =>
    withSandbox(async (m) => {
      await readySandbox(m);
      await m.sandbox.start();

      console.log(`Sandbox ${m.sandbox.name} is running. Stop it with: multifox sandbox stop`);

      // Started by hand: it keeps running after this command (no owner window).
      m.sandbox.detach();
    }),
  );

sandbox
  .command("stop")
  .description("stop this project's sandbox (--all: every MultiFox sandbox)")
  .option("--all", "every MultiFox sandbox on this machine")
  .action((o: { all?: boolean }) =>
    withSandbox(async (m) => {
      await readySandbox(m);

      const backend = m.sandbox.backend;
      const names   = o.all ? (await backend.list(SANDBOX_PREFIX)).map((v) => v.name) : [m.sandbox.name];

      for (const n of names) {
        const info = await backend.status(n);

        if (info?.state === "running") {
          await backend.stop(n);

          console.log(`Stopped ${n}`);
        } else if (!o.all) {
          console.log(info ? `${n} is not running` : `${n} does not exist`);
        }
      }
    }),
  );

sandbox
  .command("rm")
  .alias("remove")
  .description("delete this project's sandbox; files on the host are kept (--all: every MultiFox sandbox)")
  .option("--all", "every MultiFox sandbox on this machine")
  .option("-y, --yes", "do not ask before deleting every sandbox")
  .action((o: { all?: boolean; yes?: boolean }) =>
    withSandbox(async (m) => {
      await readySandbox(m);

      const backend = m.sandbox.backend;
      const names   = o.all ? (await backend.list(SANDBOX_PREFIX)).map((v) => v.name) : [m.sandbox.name];

      if (!o.all && !(await backend.status(m.sandbox.name))) {
        return console.log(`${m.sandbox.name} does not exist`);
      }

      // Other projects' sandboxes (and what was installed in them) go too: ask first.
      if (
        o.all &&
        names.length &&
        !o.yes &&
        !(await confirmCli(`Delete ${names.length} sandbox(es): ${names.join(", ")}?`))
      ) {
        return console.log("Kept");
      }

      for (const n of names) {
        await backend.rm(n);

        console.log(`Removed ${n}`);
      }
    }),
  );

sandbox
  .command("rebuild")
  .description("delete and create this project's sandbox again with the current workspaces")
  .action(() =>
    withSandbox(async (m) => {
      await readySandbox(m);

      // rebuild() refuses while another MultiFox window uses the sandbox.
      await m.sandbox.rebuild();

      console.log(`Rebuilt ${m.sandbox.name}.`);
      m.sandbox.detach();
    }),
  );

sandbox
  .command("shell")
  .description("open a shell inside this project's sandbox")
  .action(() =>
    withSandbox(async (m) => {
      await readySandbox(m);

      if (!(await m.sandbox.status())) {
        throw new Error(`${m.sandbox.name} does not exist yet: multifox sandbox start`);
      }

      const { spawn } = await import("node:child_process");
      const sh        = m.sandbox.backend.shellCommand(m.sandbox.name, m.sandbox.guestDir(cwd()));

      const code = await new Promise<number>((r) =>
        spawn(sh.command, sh.args, { stdio: "inherit" }).on("close", (c) => r(c ?? 0)),
      );

      process.exitCode = code;
    }),
  );

// ── agent ─────────────────────────────────────────────────────────────
const agent = program.command("agent").description("manage agent definitions");

agent
  .command("list")
  .alias("ls")
  .action(() => {
    for (const a of listAgents(paths())) {
      console.log(
        `${cleanLabel(a.name).padEnd(16)} ${a.scope.padEnd(8)} ${cleanLabel(a.provider ?? "(default)").padEnd(14)} ${a.role.padEnd(7)} ${cleanLabel(a.description ?? "")}`,
      );
    }
  });

agent.command("show <name>").action((name: string) => {
  const found = getAgent(paths(), name);

  if (!found) {
    throw new Error(`No agent ${name}`);
  }

  console.log(sanitizeTerminal(YAML.stringify(found), { keepSgr: false }));
});

agent
  .command("add <name>")
  .description("create or update an agent definition")
  .option("--provider <p>")
  .option("--model <m>")
  .option("--role <r>", "solo | lead | helper", "solo")
  .option("--icon <i>")
  .option("--prompt <text>", "system prompt / instructions")
  .option("--skills <list>", "comma separated")
  .option("--mcp <list>", "comma separated")
  .option("--deny <list>", "comma separated tool names or categories (read, edit, bash)")
  .option("--workspace <w>", "shared | worktree | path:<dir>", "shared")
  .option("--permissions <mode>")
  .option("-g, --global", "save to ~/.multifox")
  .action((name: string, o: Record<string, string | boolean | undefined>) => {
    const split = (v: unknown) =>
      typeof v === "string"
        ? v
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : [];

    const file = saveAgent(
      paths(),
      {
        name,
        provider:     o.provider as string | undefined,
        model:        o.model as string | undefined,
        role:         o.role as "solo",
        icon:         o.icon as string | undefined,
        systemPrompt: o.prompt as string | undefined,
        skills:       split(o.skills),
        mcp:          split(o.mcp),
        tools:        o.deny ? { deny: split(o.deny) } : {},
        workspace: (String(o.workspace).startsWith("path:")
          ? { mode: "path", path: String(o.workspace).slice(5) }
          : { mode: o.workspace }) as { mode: "shared" },
        permissions: o.permissions as PermissionMode | undefined,
      },
      scopeOpt(o),
    );

    console.log(`Saved ${file}`);
  });

agent
  .command("rm <name>")
  .option("-g, --global")
  .action((name: string, o: { global?: boolean }) => removed(removeAgent(paths(), name, scopeOpt(o)), name));

// ── skill ─────────────────────────────────────────────────────────────
const skill = program.command("skill").description("manage skills (SKILL.md)");

skill
  .command("list")
  .alias("ls")
  .action(() => {
    for (const s of listSkills(paths())) {
      console.log(`${cleanLabel(s.name).padEnd(20)} ${s.scope.padEnd(8)} ${cleanLabel(s.description)}`);
    }
  });

skill
  .command("add <name>")
  .requiredOption("-d, --description <text>")
  .option("-b, --body <text>", "instructions", "")
  .option("-g, --global")
  .action((name: string, o: { description: string; body: string; global?: boolean }) =>
    console.log(`Saved ${saveSkill(paths(), { name, description: o.description, body: o.body }, scopeOpt(o))}`),
  );

skill
  .command("rm <name>")
  .option("-g, --global")
  .action((name: string, o: { global?: boolean }) => removed(removeSkill(paths(), name, scopeOpt(o)), name));

// ── mcp ───────────────────────────────────────────────────────────────
const mcp = program.command("mcp").description("manage MCP servers");

mcp
  .command("list")
  .alias("ls")
  .action(() => {
    for (const m of listMcp(paths())) {
      console.log(
        cleanLabel(
          `${m.name.padEnd(20)} ${m.scope.padEnd(8)} ${m.def.disabled ? "disabled " : ""}${"command" in m.def ? `${m.def.command} ${(m.def.args ?? []).join(" ")}` : `${m.def.type} ${m.def.url}`}`,
        ),
      );
    }

    for (const p of mcpProblems(paths())) {
      console.error(`! ${cleanLabel(p)}`);
    }
  });

mcp
  .command("add <name> <commandOrUrl...>")
  .description(
    "add a stdio server (command line) or http/sse server (URL); put the server command after -- if it has its own flags",
  )
  .allowUnknownOption()
  .option("--sse", "URL is an SSE endpoint")
  .option("-e, --env <kv...>", "KEY=VALUE env vars (stdio) or headers (http)")
  .option("-g, --global")
  .action((name: string, parts: string[], o: { sse?: boolean; env?: string[]; global?: boolean }) => {
    const kv    = Object.fromEntries((o.env ?? []).map((p) => [p.split("=")[0]!, p.split("=").slice(1).join("=")]));
    const first = parts[0]!;

    const def = /^https?:\/\//.test(first)
      ? { type: (o.sse ? "sse" : "http") as "http", url: first, headers: Object.keys(kv).length ? kv : undefined }
      : (() => {
          const [command, ...args] = parts.length === 1 ? tokenize(first) : parts;

          return { command: command!, args, env: Object.keys(kv).length ? kv : undefined };
        })();

    console.log(`Saved ${saveMcp(paths(), name, def, scopeOpt(o))}`);

    for (const p of mcpProblems(paths())) {
      console.error(`! ${p}`);
    }
  });

mcp
  .command("rm <name>")
  .option("-g, --global")
  .action((name: string, o: { global?: boolean }) => removed(removeMcp(paths(), name, scopeOpt(o)), name));

// ── provider ──────────────────────────────────────────────────────────
const provider = program.command("provider").description("manage model providers (Claude, Copilot, BYOM)");

provider
  .command("list")
  .alias("ls")
  .action(() => {
    for (const pr of listProviders(paths())) {
      console.log(
        `${pr.name.padEnd(14)} ${pr.scope.padEnd(8)} ${pr.def.type.padEnd(14)} ${(pr.def.defaultModel ?? "").padEnd(22)} ${pr.def.baseURL ?? ""} ${pr.def.type === "openai-compat" ? mask(pr.def.apiKey) : ""}`,
      );
    }
  });

provider
  .command("add <name>")
  .description("add a provider; BYOM = --type openai-compat --base-url <url>")
  .option("-t, --type <type>", "openai-compat | claude | copilot", "openai-compat")
  .option("-u, --base-url <url>")
  .option("-k, --api-key <key>", "${env:VAR} reference, or a key (saved in the keychain, not the file)")
  .option("--model <m>", "default model")
  .option("--project", "save to the project instead of ~/.multifox")
  .option("--allow-http", "accept a plain http:// base URL on another machine (the key travels unencrypted)")
  .action(
    (
      name: string,
      o: { type: string; baseUrl?: string; apiKey?: string; model?: string; project?: boolean; allowHttp?: boolean },
    ) => {
      if (insecureBaseURL(o.baseUrl) && !o.allowHttp) {
        throw new Error(
          `${o.baseUrl} uses plain http to another machine: the API key, prompts and code would travel unencrypted. Use https, or pass --allow-http.`,
        );
      }

      const file = saveProvider(
        paths(),
        name,
        {
          type:         o.type as "openai-compat",
          baseURL:      o.baseUrl,
          apiKey:       o.apiKey,
          defaultModel: o.model,
          ...(insecureBaseURL(o.baseUrl) ? { allowHttp: true } : {}),
        },
        o.project ? "project" : "global",
      );

      console.log(`Saved ${file}`);
    },
  );

provider
  .command("rm <name>")
  .option("--project")
  .action((name: string, o: { project?: boolean }) =>
    removed(removeProvider(paths(), name, o.project ? "project" : "global"), name),
  );

provider
  .command("test <name> [model]")
  .description("check connectivity/auth by sending a tiny prompt")
  .action(async (name: string, model?: string) => {
    const ref = resolveProviderRef(paths(), name);

    if (!ref) {
      throw new Error(`Unknown provider ${name}`);
    }

    const adapter = await getAdapter(ref.def.type);

    console.log(
      adapter.test
        ? sanitizeTerminal(await adapter.test(ref.def, model ?? ref.model), { keepSgr: false })
        : "No test available",
    );

    const { shutdownCopilot } = await import("./providers/copilot");

    await shutdownCopilot();

    process.exit(0);
  });

provider.command("models <name>").action(async (name: string) => {
  const ref = resolveProviderRef(paths(), name);

  if (!ref) {
    throw new Error(`Unknown provider ${name}`);
  }

  const adapter = await getAdapter(ref.def.type);

  console.log(((await adapter.listModels?.(ref.def)) ?? []).map((m) => cleanLabel(String(m))).join("\n"));

  const { shutdownCopilot } = await import("./providers/copilot");

  await shutdownCopilot();

  process.exit(0);
});

// ── config ────────────────────────────────────────────────────────────
const config = program.command("config").description("show or change configuration");

config.command("show", { isDefault: true }).action(() => {
  const { config: c, paths: p } = loadConfig(cwd());

  console.log(YAML.stringify(c));
  console.log(`global : ${p.global.root}\nproject: ${p.project.root}`);
});

config
  .command("set <key> <value>")
  .option("-g, --global")
  .action((key: string, value: string, o: { global?: boolean }) => {
    let v: unknown = value;

    try {
      v = YAML.parse(value);
    } catch {
      // keep string
    }

    setConfigValue(paths(), key, v, scopeOpt(o));
    loadConfig(cwd()); // validate
    console.log(`Set ${key} = ${value}`);
  });

program.parseAsync().catch((err: Error) => {
  console.error(`✖ ${err.message}`);
  process.exit(1);
});
