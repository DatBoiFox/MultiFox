import type { Command, CommandContext, ManageKind } from "./types";
import { parseArgs, stripFlags, textAfter } from "./parse";
import { PROVIDER_PRESETS, agentWizard, connectWizard, mcpWizard, skillWizard } from "./wizards";
import { getAgent, listAgents, removeAgent } from "../registry/agents";
import { listSkills, removeSkill } from "../registry/skills";
import { listMcp, removeMcp, setMcpDisabled } from "../registry/mcp";
import { listProviders, removeProvider, resolveProviderRef } from "../registry/providers";
import { initProject, setConfigValue } from "../config/loader";
import { getAdapter } from "../providers/provider";
import { trustProject, untrustProject } from "../config/trust";
import { AGENT_NAME_RE } from "../config/schema";
import YAML from "yaml";
import type { ProviderStatus } from "../usage/types";
import { formatReset } from "../usage/resets";

const VALUE_FLAGS = ["name", "model", "provider", "workspace", "scope", "permissions"];

function active(ctx: CommandContext, ref?: string) {
  const id    = ref ? ctx.manager.find(ref)?.id : ctx.ui.activeAgentId();
  const agent = id ? ctx.manager.get(id) : undefined;

  if (!agent) {
    throw new Error(ref ? `No agent '${ref}'` : "No active agent window. Use /new or /open first.");
  }

  return agent;
}

const scopeOf = (flags: Record<string, string | true>) =>
  flags.global || flags.scope === "global" ? "global" : "project";

export const commands: Command[] = [
  // ── Agents & windows ────────────────────────────────────────────────
  {
    name:        "new",
    aliases:     ["n", "spawn"],
    group:       "Agents & windows",
    usage:       "/new [agent|provider[:model]] [--provider p] [--model m] [--name x] [--worktree] [prompt]",
    description: "Start an agent in a new window (e.g. /new lead, /new copilot, /new ollama:qwen3-coder fix the tests)",
    async run({ positional, flags, rest }, ctx) {
      const ref    = positional[0];
      const prompt = ref ? stripFlags(textAfter(rest, 1), VALUE_FLAGS) : "";

      const agent = await ctx.manager.spawn({
        agent:       ref,
        name:        typeof flags.name === "string" ? flags.name : undefined,
        provider:    typeof flags.provider === "string" ? flags.provider : undefined,
        model:       typeof flags.model === "string" ? flags.model : undefined,
        workspace:   flags.worktree ? "worktree" : typeof flags.workspace === "string" ? flags.workspace : undefined,
        permissions: typeof flags.permissions === "string" ? (flags.permissions as "ask") : undefined,
        prompt:      prompt || undefined,
      });

      ctx.ui.openWindow(agent.id);
      ctx.ui.notify(`Started ${agent.name} (${agent.providerName}:${agent.model})`, "ok");
    },
  },
  {
    name:        "open",
    aliases:     ["o", "win"],
    group:       "Agents & windows",
    usage:       "/open <agent>",
    description: "Open (or switch to) an agent's window",
    run({ positional }, ctx) {
      if (!positional[0]) {
        throw new Error("Usage: /open <agent>");
      }

      ctx.ui.openWindow(active(ctx, positional[0]).id);
    },
  },
  {
    name:        "close",
    group:       "Agents & windows",
    usage:       "/close [agent]",
    description: "Leave an agent's window. The agent keeps running (see the rail or /status); use /kill to stop it",
    run({ positional }, ctx) {
      ctx.ui.closeWindow(active(ctx, positional[0]).id);
    },
  },
  {
    name:        "rename",
    group:       "Agents & windows",
    usage:       "/rename <new-name>",
    description: "Rename the active agent",
    run({ positional }, ctx) {
      const name = positional[0];

      if (!name || !AGENT_NAME_RE.test(name)) {
        throw new Error("Usage: /rename <new-name> (1-40 letters, digits, - and _)");
      }

      if (ctx.manager.find(name)) {
        throw new Error(`An agent named ${name} already exists`);
      }

      active(ctx).name = name;
    },
  },
  {
    name:        "model",
    aliases:     ["m"],
    group:       "Agents & windows",
    usage:       "/model [model]",
    description: "Show or switch the active agent's model",
    async run({ positional }, ctx) {
      const agent = active(ctx);

      if (!positional[0]) {
        const ref            = resolveProviderRef(ctx.manager.paths, agent.providerName);
        let models: string[] = ref?.def.models ?? [];

        try {
          if (ref) {
            models = (await (await getAdapter(ref.def.type)).listModels?.(ref.def)) ?? models;
          }
        } catch {
          // listing is best effort
        }

        ctx.ui.setView({
          kind:  "text",
          title: `Models · ${agent.providerName}`,
          text:  `Current: ${agent.model}\n\n${models.join("\n") || "(provider does not list models)"}\n\nSwitch with /model <name>`,
        });

        return;
      }

      if (!agent.session?.setModel) {
        throw new Error("This provider does not support switching models mid-session");
      }

      await agent.session.setModel(positional[0]);

      agent.model = positional[0];
      agent.system(`model → ${positional[0]}`);
    },
  },
  {
    name:        "stop",
    aliases:     ["interrupt"],
    group:       "Agents & windows",
    usage:       "/stop [agent]",
    description: "Interrupt what an agent is doing (Esc does this for the active window)",
    async run({ positional }, ctx) {
      await ctx.manager.interrupt(active(ctx, positional[0]).id);
    },
  },
  {
    name:        "kill",
    group:       "Agents & windows",
    usage:       "/kill [agent]",
    description: "Stop an agent and close its window (releases its locks and tasks)",
    async run({ positional }, ctx) {
      const a = active(ctx, positional[0]);

      ctx.ui.closeWindow(a.id);

      await ctx.manager.kill(a.id);

      ctx.ui.notify(`Killed ${a.name}`, "warn");
    },
  },
  {
    name:        "status",
    aliases:     ["s", "ps"],
    group:       "Agents & windows",
    usage:       "/status",
    description: "Status board: every agent, what it is doing, progress and time",
    run(_a, ctx) {
      ctx.ui.setView({ kind: "status" });
    },
  },
  {
    name:        "home",
    group:       "Agents & windows",
    usage:       "/home",
    description: "Go to the home screen",
    run(_a, ctx) {
      ctx.ui.setView({ kind: "home" });
    },
  },

  // Before /deny so that Tab on "/de" completes /den.
  {
    name:    "den",
    aliases: ["providers", "provider"],
    group:   "Manage",
    usage:   "/den [add | test <name> | refresh [name] | live <name> on|off | show <name> | rm <name>]",
    description:
      "Providers dashboard: connected models, usage limits and resets; connect Claude, Copilot, OpenAI, OpenRouter, Ollama or any BYOM",
    async run(args, ctx) {
      const [sub, name, value] = args.positional;
      const usage              = ctx.manager.usage;

      if (sub === "test") {
        const ref = name && resolveProviderRef(ctx.manager.paths, name);

        if (!ref) {
          throw new Error("Usage: /den test <name> [model]");
        }

        ctx.ui.notify(`Testing ${ref.name}…`);

        const adapter = await getAdapter(ref.def.type);
        const res     = adapter.test ? await adapter.test(ref.def, value ?? ref.model) : "no test available";

        void usage.refresh(ref.name, true);
        ctx.ui.setView({ kind: "text", title: `Provider test · ${ref.name}`, text: res });

        return;
      }

      if (sub === "refresh") {
        void usage.refresh(name, true);
        ctx.ui.setView({ kind: "den" });

        return;
      }

      if (sub === "live") {
        if (!name || (value !== "on" && value !== "off")) {
          throw new Error("Usage: /den live <name> on|off");
        }

        setLiveQuota(ctx, name, value === "on");

        return;
      }

      if (sub === "show") {
        const p = name && usage.providers().find((x) => x.name === name);

        if (!p) {
          throw new Error(`Usage: /den show <name>`);
        }

        ctx.ui.setView({
          kind:  "text",
          title: `Den · ${p.name}`,
          text:  describeProvider(usage.status(p), YAML.stringify({ [p.name]: p.def })),
        });

        return;
      }

      if (sub === "rm" || sub === "remove") {
        usage.forget(name ?? "");
      }

      manage("providers", args, ctx);
    },
  },
  {
    name:        "allow",
    aliases:     ["y"],
    group:       "Agents & windows",
    usage:       "/allow [always]",
    description: "Approve the active agent's pending tool request (or press y / a)",
    run({ positional }, ctx) {
      if (!ctx.manager.resolvePermission(active(ctx).id, positional[0] === "always" ? "always" : "yes")) {
        throw new Error("Nothing to approve");
      }
    },
  },
  {
    name:        "deny",
    group:       "Agents & windows",
    usage:       "/deny",
    description: "Deny the active agent's pending tool request (or press n)",
    run(_a, ctx) {
      if (!ctx.manager.resolvePermission(active(ctx).id, "no")) {
        throw new Error("Nothing to deny");
      }
    },
  },

  // ── Collaboration ───────────────────────────────────────────────────
  {
    name:        "send",
    aliases:     ["msg"],
    group:       "Collaboration",
    usage:       "/send <agent> <message>",
    description: "Message an agent through the bus (wakes it if idle)",
    run({ positional, rest }, ctx) {
      if (positional.length < 2) {
        throw new Error("Usage: /send <agent> <message>");
      }

      ctx.manager.sendFromUser(positional[0]!, textAfter(rest, 1));
    },
  },
  {
    name:        "broadcast",
    aliases:     ["all"],
    group:       "Collaboration",
    usage:       "/broadcast <message>",
    description: "Message every agent",
    run({ rest }, ctx) {
      if (!rest.trim()) {
        throw new Error("Usage: /broadcast <message>");
      }

      ctx.manager.sendFromUser("*", rest.trim());
    },
  },
  {
    name:  "delegate",
    group: "Collaboration",
    usage: "/delegate <agent|provider[:model]> [--worktree] <task>",
    description:
      "Hand a task to a new helper agent (child of the active window's agent) and track it on the task board",
    async run({ positional, flags, rest }, ctx) {
      const prompt = stripFlags(textAfter(rest, 1), VALUE_FLAGS);

      if (!positional[0] || !prompt) {
        throw new Error("Usage: /delegate <agent|provider> <task>");
      }

      const parentId = ctx.ui.activeAgentId();

      const task = ctx.manager.board.create(prompt.slice(0, 80), {
        description: prompt,
        createdBy:   parentId ?? "user",
      });

      const helper = await ctx.manager.spawn({
        agent: positional[0],
        parentId,
        role:      "helper",
        workspace: flags.worktree ? "worktree" : undefined,
      });

      ctx.manager.board.claim(task.id, helper.id);
      helper.taskId = task.id;
      helper.task   = task.title;

      helper.send(
        `Task ${task.id}: ${prompt}\n\nReport progress with report_progress and finish with complete_task (id ${task.id}).`,
      );

      ctx.ui.notify(`${task.id} → ${helper.name}`, "ok");
    },
  },
  {
    name:        "tasks",
    aliases:     ["t"],
    group:       "Collaboration",
    usage:       "/tasks [add <title> | done <id> | rm <id>]",
    description: "Shared task board",
    run({ positional, rest }, ctx) {
      const [sub, id] = positional;

      if (sub === "add") {
        ctx.manager.board.create(textAfter(rest, 1), { createdBy: "user" });
      } else if (sub === "done" && id) {
        ctx.manager.board.complete(id, "closed by user");
      } else if (sub === "rm" && id) {
        ctx.manager.board.remove(id);
      }

      ctx.ui.setView({ kind: "tasks" });
    },
  },
  {
    name:        "locks",
    group:       "Collaboration",
    usage:       "/locks [release <path>]",
    description: "Show file locks held by agents (or force-release one)",
    run({ positional }, ctx) {
      if (positional[0] === "release" && positional[1]) {
        const l = ctx.manager.locks.holder(positional[1], ctx.manager.cwd);

        if (l) {
          ctx.manager.locks.release(positional[1], l.owner, ctx.manager.cwd);
        }
      }

      ctx.ui.setView({ kind: "tasks" });
    },
  },
  {
    name:        "diff",
    group:       "Collaboration",
    usage:       "/diff <agent>",
    description: "Show the changes in an agent's git worktree",
    async run({ positional }, ctx) {
      const a = active(ctx, positional[0]);

      ctx.ui.setView({
        kind:  "text",
        title: `Diff · ${a.name} (${a.worktree?.branch ?? "no worktree"})`,
        text:  await ctx.manager.diff(a.id),
      });
    },
  },
  {
    name:        "merge",
    group:       "Collaboration",
    usage:       "/merge <agent> [--cleanup]",
    description: "Commit and merge an agent's worktree branch into the main branch",
    async run({ positional, flags }, ctx) {
      const a   = active(ctx, positional[0]);
      const res = await ctx.manager.merge(a.id, { cleanup: Boolean(flags.cleanup) });

      ctx.ui.notify(`Merged ${a.name}: ${res}`, "ok");
    },
  },

  // ── Manage ──────────────────────────────────────────────────────────
  {
    name:        "agents",
    group:       "Manage",
    usage:       "/agents [new | show <name> | rm <name> [--global]]",
    description: "Agent definitions (templates): list, create, inspect, remove",
    run(args, ctx) {
      manage("agents", args, ctx);
    },
  },
  {
    name:        "skills",
    group:       "Manage",
    usage:       "/skills [new | show <name> | rm <name> [--global]]",
    description: "Skills (SKILL.md instructions attached to agents)",
    run(args, ctx) {
      manage("skills", args, ctx);
    },
  },
  {
    name:        "mcp",
    group:       "Manage",
    usage:       "/mcp [add | rm <name> | enable <name> | disable <name> [--global]]",
    description: "MCP servers available to agents",
    run(args, ctx) {
      manage("mcp", args, ctx);
    },
  },
  {
    name:        "config",
    group:       "Manage",
    usage:       "/config [key value] [--global]",
    description: "Show merged config, or set a value (e.g. /config defaultProvider copilot)",
    run({ positional, flags }, ctx) {
      if (positional.length >= 2) {
        const raw          = positional.slice(1).join(" ");
        let value: unknown = raw;

        try {
          value = YAML.parse(raw);
        } catch {
          // keep as string
        }

        setConfigValue(ctx.manager.paths, positional[0]!, value, scopeOf(flags));
        ctx.reload();
        ctx.ui.notify(`Set ${positional[0]} = ${raw} (${scopeOf(flags)})`, "ok");

        return;
      }

      const p = ctx.manager.paths;

      ctx.ui.setView({
        kind:  "text",
        title: "Config (merged)",
        text:  `${YAML.stringify(ctx.manager.config)}\nFiles:\n  global : ${p.global.config}\n  project: ${p.project.config}\n  state  : ${p.project.state}`,
      });
    },
  },
  {
    name:  "trust",
    group: "Manage",
    usage: "/trust [revoke]",
    description:
      "Trust this project's .multifox config (MCP servers, providers, agent permissions). Re-needed after outside edits",
    run({ positional }, ctx) {
      const p = ctx.manager.paths;

      if (positional[0] === "revoke") {
        untrustProject(p);
      } else {
        trustProject(p);
      }

      ctx.reload();
      ctx.ui.notify(positional[0] === "revoke" ? "Project trust revoked" : `Trusted ${p.project.root}`, "ok");
    },
  },
  {
    name:        "init",
    group:       "Manage",
    usage:       "/init",
    description: "Create .multifox/ in this directory (config, agents, skills, mcp.json)",
    run(_a, ctx) {
      const { created } = initProject(ctx.manager.cwd);

      ctx.reload();

      ctx.ui.setView({
        kind:  "text",
        title: "Init",
        text:  created.length ? `Created:\n${created.map((c) => `  ${c}`).join("\n")}` : "Already initialized.",
      });
    },
  },

  // ── General ─────────────────────────────────────────────────────────
  {
    name:        "help",
    aliases:     ["h", "?"],
    group:       "General",
    usage:       "/help",
    description: "Commands and keyboard shortcuts",
    run(_a, ctx) {
      ctx.ui.setView({ kind: "help" });
    },
  },
  {
    name:        "quit",
    aliases:     ["exit", "q"],
    group:       "General",
    usage:       "/quit",
    description: "Stop all agents and exit",
    run(_a, ctx) {
      ctx.ui.exit();
    },
  },
];

/** Turn the live quota probe for a provider on or off (global config). */
function setLiveQuota(ctx: CommandContext, name: string, on: boolean): void {
  const cfg  = ctx.manager.config;
  const list = cfg.den.liveQuota.filter((n) => n !== name).concat(on ? [name] : []);

  setConfigValue(ctx.manager.paths, "den.liveQuota", list, "global");
  cfg.den.liveQuota = list;
  ctx.reload();
  void ctx.manager.usage.refresh(name, true);
  ctx.ui.notify(on ? `Live quota on for ${name}` : `Live quota off for ${name}`, "ok");
}

/** Plain-text detail page for one provider. */
function describeProvider(s: ProviderStatus, yaml: string): string {
  const lines = [
    `${s.name} · ${s.type} · ${s.scope}${s.plan ? ` · ${s.plan}` : ""}`,
    `State: ${s.state}${s.error ? ` (${s.error})` : ""}`,
    "",
  ];

  for (const m of s.meters) {
    const pct = m.usedPercent === undefined ? "" : ` ${Math.round(m.usedPercent)}% used`;

    lines.push(
      `${m.label}:${pct}${m.detail ? ` · ${m.detail}` : ""}${m.resetsAt ? ` · ${formatReset(m.resetsAt, Date.now(), m.resetVerb)}` : ""}${m.note ? ` · ${m.note}` : ""}`,
    );
  }

  if (s.meters.length) {
    lines.push("");
  }

  for (const [k, v] of s.facts) {
    lines.push(`${k}: ${v}`);
  }

  if (s.live !== "unsupported") {
    lines.push(`Live quota: ${s.live} (${s.liveSource})`);
  }

  if (s.models?.length) {
    lines.push("", `Models (${s.models.length}):`, ...s.models.map((m) => `  ${m}`));
  }

  lines.push("", "Config:", yaml);

  return lines.join("\n");
}

function manage(
  what: ManageKind,
  { positional, flags }: { positional: string[]; flags: Record<string, string | true> },
  ctx: CommandContext,
): void {
  const [sub, name] = positional;
  const paths       = ctx.manager.paths;
  const scope       = scopeOf(flags);

  // Providers live in the Den.
  const home = (): void => ctx.ui.setView(what === "providers" ? { kind: "den" } : { kind: "manage", what });

  if (!sub) {
    return home();
  }

  if (what === "providers" && (sub === "new" || sub === "add" || sub === "connect")) {
    if (name && !(name in PROVIDER_PRESETS)) {
      throw new Error(`Unknown preset '${name}'. Try: ${Object.keys(PROVIDER_PRESETS).join(", ")}`);
    }

    ctx.ui.startWizard(
      connectWizard(
        paths,
        (saved) => {
          ctx.reload();
          ctx.ui.setView({ kind: "den" });
          void ctx.manager.usage.refresh(saved, true);
        },
        name,
      ),
    );

    return;
  }

  if (sub === "new" || sub === "add") {
    const wiz = { agents: agentWizard, skills: skillWizard, mcp: mcpWizard }[what as Exclude<ManageKind, "providers">];

    ctx.ui.startWizard(wiz(paths, () => ctx.reload()));

    return;
  }

  if (!name) {
    throw new Error(`Usage: /${what} ${sub} <name>`);
  }

  if (sub === "rm" || sub === "remove") {
    const ok =
      what === "agents"
        ? removeAgent(paths, name, scope)
        : what === "skills"
          ? removeSkill(paths, name, scope)
          : what === "mcp"
            ? removeMcp(paths, name, scope)
            : removeProvider(paths, name, scope === "project" && !flags.scope && !flags.global ? "global" : scope);

    ctx.ui.notify(ok ? `Removed ${name}` : `${name} not found in ${scope} scope`, ok ? "ok" : "warn");
    home();

    return;
  }

  if (what === "mcp" && (sub === "enable" || sub === "disable")) {
    if (!setMcpDisabled(paths, name, sub === "disable")) {
      throw new Error(`No MCP server ${name}`);
    }

    ctx.ui.setView({ kind: "manage", what });

    return;
  }

  if (sub === "show") {
    const item =
      what === "agents"
        ? getAgent(paths, name)
        : what === "skills"
          ? listSkills(paths).find((s) => s.name === name)
          : what === "mcp"
            ? listMcp(paths).find((m) => m.name === name)
            : listProviders(paths).find((p) => p.name === name);

    if (!item) {
      throw new Error(`${name} not found`);
    }

    ctx.ui.setView({ kind: "text", title: `${what} · ${name}`, text: YAML.stringify(item) });

    return;
  }

  throw new Error(`Unknown subcommand '${sub}'`);
}

export function findCommand(name: string): Command | undefined {
  return commands.find((c) => c.name === name || c.aliases?.includes(name));
}

/** Run a slash command line like "/new claude fix tests". */
export async function runCommand(line: string, ctx: CommandContext): Promise<void> {
  const body = line.replace(/^\//, "");
  const name = body.split(/\s+/)[0] ?? "";
  const cmd  = findCommand(name);

  if (!cmd) {
    throw new Error(`Unknown command /${name}. Try /help`);
  }

  const restLine = textAfter(body, 1);
  const parsed   = parseArgs(restLine, VALUE_FLAGS);

  await cmd.run({ ...parsed, rest: restLine }, ctx);
}

/** Suggestions for the command palette. */
export function completeCommand(input: string): Command[] {
  if (!input.startsWith("/") || input.includes(" ")) {
    return [];
  }

  const q = input.slice(1);

  return commands.filter((c) => c.name.startsWith(q) || c.aliases?.some((a) => a.startsWith(q))).slice(0, 8);
}

export { listAgents, listSkills, listMcp, listProviders };
