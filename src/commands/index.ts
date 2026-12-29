import {
  GROUP_MODES,
  type Command,
  type CommandContext,
  type FlagSpec,
  type CapFilter,
  type GroupBy,
  type ParsedArgs,
  type ManageKind,
  type PickerSpec,
  type Suggestion,
} from "./types";
import { describeModel, type ModelInfo } from "../core/model-catalog";
import { freeName } from "../core/names";
import { contextReport } from "../core/context-report";
import { authStatuses } from "../auth";
import { parseArgs, splitLeadingFlags, stripFlags, textAfter, tokenize } from "./parse";
import { fuzzyFilter } from "./fuzzy";
import { askModel, type Drafter } from "./draft";
import { handoffAgent } from "./handoff";
import {
  PROVIDER_PRESETS,
  agentWizard,
  confirmWizard,
  connectWizard,
  mcpWizard,
  skillWizard,
  toolWizard,
  type ExistingProvider,
} from "./wizards";
import { startLogin } from "./login";
import { getAgent, listAgents, removeAgent } from "../registry/agents";
import { listSkills, removeSkill } from "../registry/skills";
import { describeImport, importClaudeAgents, importClaudeSkills } from "../registry/claude-import";
import { listMcp, removeMcp, setMcpDisabled } from "../registry/mcp";
import { listTools, removeTool } from "../registry/tools";
import { listProviders, removeProvider, resolveProviderRef, signsIn } from "../registry/providers";
import { initProject, setConfigValue } from "../config/loader";
import { maskSecrets } from "../config/secrets";
import { getAdapter } from "../providers/provider";
import { untrustProject, trustReview, trustReviewed, formatTrustReview } from "../config/trust";
import { SHORT_NAME_RE } from "../config/schema";
import { modeCommand } from "./modes";
import { listModes } from "../registry/modes";
import { groupNames, modelSuggestions, newAgentForm } from "./new-agent";
import { workflowCommand } from "./workflows";
import { active, branchCommand, rewindCommand } from "./rewind";
import { addDirCommand, dirsCommand, removeDirCommand, workspaceCommand } from "./workspace";
import { sandboxCommand } from "./sandbox";
import YAML from "yaml";
import type { ProviderStatus } from "../usage/types";
import { formatReset } from "../usage/resets";

const VALUE_FLAGS = [
  "name",
  "purpose",
  "model",
  "provider",
  "workspace",
  "scope",
  "permissions",
  "group",
  "mode",
  "path",
  "access",
];

const THINKING_MODES = ["collapsed", "expanded", "hidden"] as const;

/** /thinking <mode> or /thinking progress <on|off>. */
function applyDisplay(ctx: CommandContext, args: string[]): void {
  const [first, second] = args;

  if (first === "progress" && (second === "on" || second === "off")) {
    ctx.ui.setDisplay({ progress: second === "on" });

    return ctx.ui.notify(`Progress notes ${second} (saved)`, "ok");
  }

  if (THINKING_MODES.includes(first as never) && !second) {
    ctx.ui.setDisplay({ thinking: first as (typeof THINKING_MODES)[number] });

    return ctx.ui.notify(`Thinking: ${first} (saved)`, "ok");
  }

  throw new Error("Usage: /thinking [collapsed|expanded|hidden] | /thinking progress <on|off>");
}

const scopeOf = (flags: Record<string, string | true>) =>
  flags.global || flags.scope === "global" ? "global" : "project";

// ── Argument completion and pickers ─────────────────────────────────────
const agentArg =
  (n: number): Command["complete"] =>
  (ctx, i) =>
    i === n
      ? ctx.manager
          .list()
          .map((a) => ({ value: a.name, detail: `${a.providerName}:${a.model} · ${a.state}`, group: "Agents" }))
      : [];

const choices =
  (n: number, values: string[]): Command["complete"] =>
  (_ctx, i) =>
    i === n ? values.map((value) => ({ value })) : [];

const providerSuggestions = (ctx: CommandContext): Suggestion[] =>
  listProviders(ctx.manager.paths).map((p) => ({
    value:  p.name,
    detail: `${p.def.type} · ${p.scope}`,
    group:  "Providers",
  }));

/** `/new` and `/delegate`: an agent template or provider first, `provider:model` once there is a colon. */
const launchArg: Command["complete"] = (ctx, i, partial) => {
  if (i !== 0) {
    return [];
  }

  const colon = partial.indexOf(":");

  if (colon > 0) {
    const provider = partial.slice(0, colon);

    return ctx.manager.models.modelsOf(provider).map((m) => ({ value: `${provider}:${m}`, label: m, group: provider }));
  }

  const templates = listAgents(ctx.manager.paths).map((a) => ({
    value:  a.name,
    detail: a.description || "agent template",
    group:  "Agents",
  }));

  return [...templates, ...providerSuggestions(ctx)];
};

/** The provider `/new <ref> [--provider p]` will start on, for offering its models after --model. */
function launchProvider(ctx: CommandContext, args: ParsedArgs): string {
  const m   = ctx.manager;
  const ref = args.positional[0];

  if (typeof args.flags.provider === "string") {
    return m.canonicalRef(args.flags.provider) ?? args.flags.provider;
  }

  const name = ref ? (m.canonicalRef(ref) ?? ref) : undefined;
  const def  = name ? m.agentDef(name) : undefined;

  if (def) {
    return def.provider ?? m.config.defaultProvider;
  }

  return name && resolveProviderRef(m.paths, name) ? name.split(":")[0]! : m.config.defaultProvider;
}

/** The first word of `/new <ref>` names a provider (`claude`, `ollama:qwen3`) rather than an agent. */
const refIsProvider = (ctx: CommandContext, args: ParsedArgs) => {
  const ref  = args.positional[0];
  const name = ref ? (ctx.manager.canonicalRef(ref) ?? ref) : undefined;

  return Boolean(name && !ctx.manager.agentDef(name) && resolveProviderRef(ctx.manager.paths, name));
};

/**
 * Flags of /new, with the values worth offering, in the order they are usually given: what it is
 * called, where it runs (provider, then that provider's models), what it is for.
 */
const NEW_FLAGS: FlagSpec[] = [
  {
    name:   "name",
    detail: "what to call the agent",
    value:  true,
    values: (ctx, args) => {
      const ref   = args.positional[0];
      const base  = (ref && (ctx.manager.canonicalRef(ref) ?? ref).split(":")[0]) || "agent";
      const taken = new Set(ctx.manager.list().map((a) => a.name));

      return [{ value: freeName(base, (n) => taken.has(n)), detail: "or type any name (letters, digits, - and _)" }];
    },
  },
  {
    name:   "provider",
    detail: "provider to run on (the agent's own when left out)",
    value:  true,

    // `/new claude` has its provider already.
    when:   (ctx, args) => !refIsProvider(ctx, args),
    values: (ctx) => ctx.manager.models.providerNames().map((value) => ({ value })),
  },
  {
    name:   "model",
    detail: "model of that provider",
    value:  true,

    // `/new ollama:qwen3` has its model already.
    when: (ctx, args) => !(refIsProvider(ctx, args) && args.positional[0]!.includes(":")),
    values: (ctx, args) => {
      const aliases = Object.entries(ctx.manager.config.aliases).map(([value, to]) => ({
        value,
        detail: `alias for ${to}`,
        group:  "Aliases",
      }));

      return [...modelSuggestions(ctx.manager, launchProvider(ctx, args)), ...aliases];
    },
  },
  { name: "purpose", detail: "what the agent is for, shown in the rail (quote it)", value: true },
  {
    name:   "group",
    detail: "rail group",
    value:  true,
    values: (ctx) => groupNames(ctx.manager).map((value) => ({ value })),
  },
  {
    name:   "mode",
    detail: "mode to start in",
    value:  true,
    values: (ctx) => listModes(ctx.manager.paths).map((d) => ({ value: d.name, detail: d.description })),
  },
  { name: "worktree", detail: "work in its own git worktree" },
];

/** `/agents`, `/skills`, `/mcp`: the subcommand, then the entry it works on. */
const manageArg =
  (subs: string[], names: (ctx: CommandContext) => string[], needName: string[]): Command["complete"] =>
  (ctx, i, _partial, prev) =>
    i === 0
      ? subs.map((value) => ({ value }))
      : i === 1 && needName.includes(prev[0] ?? "")
        ? names(ctx).map((value) => ({ value }))
        : [];

/** Make `ref` (alias or provider/model) the model new agents start with. */
function setDefaultModel(ctx: CommandContext, input: string): void {
  const target = ctx.manager.models.resolve(input);

  if (!target) {
    throw new Error(`Unknown model '${input}'. Run /model to pick one`);
  }

  setConfigValue(ctx.manager.paths, "defaultProvider", target.provider, "global");
  setConfigValue(ctx.manager.paths, "defaultModel", target.model || undefined, "global");
  ctx.reload();
  ctx.ui.notify(`New agents start on ${target.provider}${target.model ? `/${target.model}` : ""}`, "ok");
}

/** Switch the active agent (or, with none open, the default) to `input`. */
async function chooseModel(ctx: CommandContext, input: string, asDefault = false): Promise<void> {
  const id    = ctx.ui.activeAgentId();
  const agent = id ? ctx.manager.get(id) : undefined;

  if (asDefault || !agent) {
    if (!asDefault && !agent) {
      ctx.ui.notify("No agent window is open, so this sets the default model", "info");
    }

    return setDefaultModel(ctx, input);
  }

  const { ref, note } = await ctx.manager.switchModel(agent, input);

  ctx.ui.notify(`${agent.name} → ${ref}${note ? `. ${note}` : ""}`, note ? "warn" : "ok");
}

/** Suggestions for every model: favorites and recents first, then each provider's. */
function modelItems(ctx: CommandContext): Suggestion[] {
  const catalog = ctx.manager.models;
  const listed  = catalog.entries();

  const row = (m: ModelInfo, group: string): Suggestion => ({
    value:  m.ref,
    label:  m.ref,
    detail: describeModel(m),
    group,
  });

  const pinned = (refs: string[], group: string) =>
    refs.flatMap((r) => (catalog.byRef(r) ? [row(catalog.byRef(r)!, group)] : []));

  const favs    = catalog.favorites();
  const recents = catalog.recents().filter((r) => !favs.includes(r));

  return [...pinned(favs, "★ Favorites"), ...pinned(recents, "Recent"), ...listed.map((m) => row(m, m.provider))];
}

/**
 * A row for each provider that has no models to show yet (Copilot until its runtime lists them),
 * so it does not look missing. Its value ends in "/" and picking it only explains.
 */
function pendingProviders(ctx: CommandContext, loading: boolean): Suggestion[] {
  const catalog = ctx.manager.models;

  return ctx.manager.usage
    .providers()
    .filter((p) => !catalog.modelsOf(p.name).length)
    .map((p) => ({
      value:  `${p.name}/`,
      label:  `${p.name}/…`,
      detail: loading ? "loading models…" : "no models listed: sign in from /den, then open /model again",
      group:  p.name,
    }));
}

function modelPicker(ctx: CommandContext): PickerSpec {
  const catalog = ctx.manager.models;
  const id      = ctx.ui.activeAgentId();
  const agent   = id ? ctx.manager.get(id) : undefined;
  const cfg     = ctx.manager.config;
  const current = agent ? `${agent.providerName}/${agent.model}` : `${cfg.defaultProvider}/${cfg.defaultModel ?? ""}`;

  return {
    title: agent ? `Switch model · ${agent.name}` : "Default model for new agents",
    items: [...modelItems(ctx), ...pendingProviders(ctx, true)],
    current,
    empty: "No models known yet. Connect a provider with /den add",
    reload: async () => {
      await catalog.refresh();

      return [...modelItems(ctx), ...pendingProviders(ctx, false)];
    },
    onSelect: (item) => {
      if (item.value.endsWith("/")) {
        ctx.ui.notify(`${item.value.slice(0, -1)} has no models listed yet: ${item.detail}`, "warn");

        return;
      }

      return chooseModel(ctx, item.value);
    },
    actions: [
      {
        ctrl:  "f",
        label: "favorite",
        run: (item) => {
          const on = catalog.toggleFavorite(item.value);

          ctx.ui.notify(`${on ? "Added" : "Removed"} ${item.value} ${on ? "to" : "from"} favorites`);

          return modelItems(ctx);
        },
      },
    ],
  };
}

type AgentHandle = ReturnType<CommandContext["manager"]["list"]>[number];

const agentPicker =
  (
    title: string,
    keep: (a: AgentHandle) => boolean,
    onSelect: (ctx: CommandContext, name: string) => void,
    empty: string,
  ): Command["pick"] =>
  (ctx) => ({
    title,
    empty,
    items: ctx.manager
      .list()
      .filter(keep)
      .map((a) => ({
        value:  a.name,
        detail: `${a.spec.purpose ? `${a.spec.purpose} · ` : ""}${a.providerName}:${a.model} · ${a.state}`,
        group:  a.archived ? "Archived" : "Agents",
      })),
    current:  ctx.manager.get(ctx.ui.activeAgentId() ?? "")?.name,
    onSelect: (item) => onSelect(ctx, item.value),
  });

export const commands: Command[] = [
  // ── Agents & windows ────────────────────────────────────────────────
  {
    name:    "new",
    aliases: ["n", "spawn"],
    group:   "Agents & windows",
    usage:
      "/new [agent|provider[:model]] [--provider p] [--model m] [--name x] [--purpose text] [--group g] [--mode m] [--worktree] [prompt]",
    description:
      "Start an agent in a new window. /new or /new lead opens a form (name, provider, model, purpose; Save as agent keeps it); with a message or --flags it starts at once",
    complete: launchArg,
    flags:    NEW_FLAGS,
    async run({ rest }, ctx) {
      if (!rest.trim()) {
        return ctx.ui.form(newAgentForm(ctx));
      }

      // Flags before the agent and right after it; the message after them is kept word for word.
      const head   = splitLeadingFlags(rest, VALUE_FLAGS);
      const ref    = /^\S+/.exec(head.text)?.[0];
      const tail   = ref ? splitLeadingFlags(head.text.slice(ref.length), VALUE_FLAGS) : { flags: {}, text: "" };
      const flags  = { ...head.flags, ...tail.flags };
      const prompt = tail.text;
      const group  = typeof flags.group === "string" ? flags.group : undefined;

      // `/new lead` alone: the form, filled in for lead, so it can be named first (Enter starts it).
      if (ref && !prompt && !Object.keys(flags).length) {
        if (!ctx.manager.canonicalRef(ref)) {
          throw new Error(`No agent or provider named '${ref}'. See /agents and /den`);
        }

        return ctx.ui.form(newAgentForm(ctx, { ref }));
      }

      if (group !== undefined && !SHORT_NAME_RE.test(group)) {
        throw new Error(`Invalid group '${group}': use 1-40 letters, digits, - and _`);
      }

      if (typeof flags.permissions === "string" && !["ask", "auto-edits", "yolo"].includes(flags.permissions)) {
        throw new Error(`Unknown permission level '${flags.permissions}': use ask, auto-edits or yolo`);
      }

      const agent = await ctx.manager.spawn({
        agent:       ref,
        name:        typeof flags.name === "string" ? flags.name : undefined,
        purpose:     typeof flags.purpose === "string" ? flags.purpose : undefined,
        provider:    typeof flags.provider === "string" ? flags.provider : undefined,
        model:       typeof flags.model === "string" ? flags.model : undefined,
        workspace:   flags.worktree ? "worktree" : typeof flags.workspace === "string" ? flags.workspace : undefined,
        permissions: typeof flags.permissions === "string" ? (flags.permissions as "ask") : undefined,
        mode:        typeof flags.mode === "string" ? flags.mode : undefined,
        prompt:      prompt || undefined,
        group,
      });

      ctx.ui.openWindow(agent.id);
      ctx.ui.notify(`Started ${agent.name} (${agent.providerName}:${agent.model})`, "ok");
    },
  },
  {
    name:    "clear",
    aliases: ["reset"],
    group:   "Agents & windows",
    usage:   "/clear [agent]",
    description:
      "Start a fresh conversation with the same agent: empty window, no memory of before (/new starts another agent instead)",
    complete: agentArg(0),
    async run({ positional }, ctx) {
      const agent = active(ctx, positional[0]);

      await ctx.manager.clearSession(agent);

      ctx.ui.notify(`Cleared ${agent.name}. Fresh conversation`, "ok");
    },
  },
  {
    name:    "context",
    aliases: ["ctx"],
    group:   "Agents & windows",
    usage:   "/context [agent] [all]",
    description:
      "What fills an agent's context window: system prompt, tools, messages, MCP servers and their state (all: every skill, memory file and server)",
    complete: (ctx, i, partial, prev) => [
      ...(agentArg(0)!(ctx, i, partial, prev) ?? []),
      ...(i < 2 && !prev.includes("all") ? [{ value: "all", detail: "list everything" }] : []),
    ],
    async run({ positional }, ctx) {
      const [first, second] = positional;

      // "all" on its own means everything about the agent on screen, unless an agent has that name.
      const alone  = first === "all" && !ctx.manager.find("all");
      const agent  = active(ctx, alone ? undefined : first);
      const report = await contextReport(ctx.manager, agent);

      ctx.ui.setView({ kind: "context", agentId: agent.id, report, all: alone || second === "all" });
    },
  },
  {
    name:  "compact",
    group: "Agents & windows",
    usage: "/compact [agent]",
    description:
      "Summarize the older part of the conversation to free context (the ctx chip in the footer shows how full it is)",
    complete: agentArg(0),
    async run({ positional }, ctx) {
      const agent = active(ctx, positional[0]);

      if (agent.busy) {
        throw new Error(`${agent.name} is working. Wait for it to finish (or /stop it) before compacting`);
      }

      if (agent.session?.compact) {
        ctx.ui.notify("Compacting…", "info");

        const note = await agent.session.compact();

        ctx.ui.notify(note ?? "Nothing to compact yet", note ? "ok" : "info");
      } else if (agent.providerName === "claude") {
        // The Claude Code engine has its own /compact; sending it as a prompt runs it.
        agent.send("/compact");
        ctx.ui.notify(`Asked ${agent.name} to compact its conversation`, "ok");
      } else {
        throw new Error(`${agent.providerName} compacts its own history; /handoff or /clear are the options here`);
      }
    },
  },
  {
    name:        "handoff",
    group:       "Agents & windows",
    usage:       "/handoff [agent]",
    description: "Summarize the conversation, start it fresh, and carry only the summary over into the new one",
    complete:    agentArg(0),
    async run({ positional }, ctx) {
      const agent = active(ctx, positional[0]);

      ctx.ui.notify("Summarizing…", "info");

      const { summaryTokens, fullTokens } = await handoffAgent(ctx.manager, agent);

      ctx.ui.notify(
        `Handed off ${agent.name}: fresh context with a summary (~${summaryTokens} tokens instead of ~${fullTokens})`,
        "ok",
      );
    },
  },
  {
    name:        "open",
    aliases:     ["o", "win"],
    group:       "Agents & windows",
    usage:       "/open <agent>",
    description: "Open (or switch to) an agent's window",
    complete:    agentArg(0),
    pick: agentPicker(
      "Open agent",
      () => true,
      (ctx, name) => ctx.ui.openWindow(active(ctx, name).id),
      "No agents yet. /new starts one.",
    ),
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
    complete:    agentArg(0),
    run({ positional }, ctx) {
      ctx.ui.closeWindow(active(ctx, positional[0]).id);
    },
  },
  {
    name:        "rename",
    group:       "Agents & windows",
    usage:       "/rename [agent] <new-name>",
    description: "Rename an agent (the active one if none is given)",
    run({ positional }, ctx) {
      const [ref, name] = positional.length > 1 ? positional : [undefined, positional[0]];

      if (!name || !SHORT_NAME_RE.test(name)) {
        throw new Error("Usage: /rename [agent] <new-name> (1-40 letters, digits, - and _)");
      }

      const agent = active(ctx, ref);

      if (ctx.manager.list().some((a) => a.name === name && a !== agent)) {
        throw new Error(`An agent named ${name} already exists`);
      }

      const old = agent.name;

      agent.name = name;
      agent.organize({});
      ctx.ui.notify(`Renamed ${old} to ${name}`, "ok");
    },
  },
  {
    name:        "purpose",
    group:       "Agents & windows",
    usage:       "/purpose [agent] <text> | /purpose [agent] --clear",
    description: "Say what an agent is for; shown in the rail and its window, and told to the agent",
    complete:    agentArg(0),
    run({ positional, flags, rest }, ctx) {
      // Only an exact agent name counts as the target, so a purpose may start with any word.
      const named = (n?: string) => ctx.manager.list().some((a) => a.name === n);
      const ref   = (positional.length > 1 || flags.clear) && named(positional[0]) ? positional[0] : undefined;

      const text = stripFlags(ref ? textAfter(rest, 1) : rest, VALUE_FLAGS)
        .trim()
        .replace(/^(["'])(.*)\1$/, "$2");

      const agent = active(ctx, ref);

      if (flags.clear) {
        agent.setPurpose(undefined);
        ctx.ui.notify(`Cleared the purpose of ${agent.name}`, "ok");

        return;
      }

      if (!text) {
        if (!agent.spec.purpose) {
          throw new Error("Usage: /purpose [agent] <text> (e.g. /purpose reviews the auth changes)");
        }

        ctx.ui.notify(`${agent.name}: ${agent.spec.purpose}`);

        return;
      }

      agent.setPurpose(text);
      ctx.ui.notify(`${agent.name}: ${agent.spec.purpose}`, "ok");
    },
  },
  {
    name:        "group",
    group:       "Agents & windows",
    usage:       "/group <name|none> [agent]",
    description: "Put an agent in a group for the rail (helpers it starts join it too); none removes it",
    complete: (ctx, i, partial, prev) =>
      i === 0
        ? [
            { value: "none", detail: "remove the group" },
            ...groupNames(ctx.manager).map((value) => ({ value, group: "Groups" })),
          ]
        : agentArg(1)!(ctx, i, partial, prev),
    run({ positional }, ctx) {
      const name = positional[0];

      if (!name || (name !== "none" && !SHORT_NAME_RE.test(name))) {
        throw new Error("Usage: /group <name|none> [agent] (1-40 letters, digits, - and _)");
      }

      const agent = active(ctx, positional[1]);

      agent.organize({ group: name === "none" ? null : name });

      ctx.ui.notify(
        name === "none" ? `${agent.name} is no longer in a group` : `${agent.name} is in group ${name}`,
        "ok",
      );
    },
  },
  {
    name:        "groupby",
    group:       "Agents & windows",
    usage:       `/groupby <${GROUP_MODES.join("|")}>`,
    description: "Group the agents rail by team, state, provider, group or worktree (g in the rail cycles)",
    complete:    choices(0, GROUP_MODES),
    pick: (ctx) => ({
      title:    "Group the rail by",
      items:    GROUP_MODES.map((value) => ({ value })),
      onSelect: (item) => ctx.ui.groupBy(item.value as GroupBy),
    }),
    run({ positional }, ctx) {
      const mode = positional[0] as GroupBy | undefined;

      if (!mode || !GROUP_MODES.includes(mode)) {
        throw new Error(`Usage: /groupby <${GROUP_MODES.join("|")}>`);
      }

      ctx.ui.groupBy(mode);
      ctx.ui.notify(`Agents grouped by ${mode}`, "ok");
    },
  },
  {
    name:        "thinking",
    group:       "Agents & windows",
    usage:       "/thinking [collapsed|expanded|hidden] | /thinking progress <on|off>",
    description: "Show model thinking and progress notes (retries, compaction, subagents) or hide them; saved globally",
    complete(_ctx, argIndex, _partial, prev) {
      if (argIndex === 0) {
        return [...THINKING_MODES, "progress"].map((value) => ({ value }));
      }

      return argIndex === 1 && prev[0] === "progress" ? [{ value: "on" }, { value: "off" }] : [];
    },
    pick: (ctx) => {
      const d = ctx.manager.config.display ?? { thinking: "collapsed", progress: true };

      return {
        title:   "What the session window shows",
        current: `thinking:${d.thinking}`,
        items: [
          { value: "thinking:collapsed", label: "Thinking: collapsed", detail: "one line per thought; Ctrl+O cycles" },
          { value: "thinking:expanded", label: "Thinking: expanded", detail: "the model's full thinking text" },
          { value: "thinking:hidden", label: "Thinking: hidden", detail: "no thinking lines at all" },
          {
            value:  `progress:${d.progress ? "off" : "on"}`,
            label:  `Progress notes: ${d.progress ? "on → turn off" : "off → turn on"}`,
            detail: "retries, compaction, subagents (warnings always show)",
          },
        ],
        onSelect: (item) => {
          const [key, value] = item.value.split(":") as [string, string];

          applyDisplay(ctx, key === "progress" ? ["progress", value] : [value]);
        },
      };
    },
    run({ positional }, ctx) {
      applyDisplay(ctx, positional);
    },
  },
  {
    name:        "pin",
    group:       "Agents & windows",
    usage:       "/pin [agent]",
    description: "Keep an agent at the top of the rail",
    complete:    agentArg(0),
    run({ positional }, ctx) {
      const agent = active(ctx, positional[0]);

      agent.organize({ pinned: true });
      ctx.ui.notify(`Pinned ${agent.name}`, "ok");
    },
  },
  {
    name:        "unpin",
    group:       "Agents & windows",
    usage:       "/unpin [agent]",
    description: "Remove an agent from the pinned section",
    complete:    agentArg(0),
    run({ positional }, ctx) {
      const agent = active(ctx, positional[0]);

      agent.organize({ pinned: false });
      ctx.ui.notify(`Unpinned ${agent.name}`, "ok");
    },
  },
  {
    name:  "archive",
    group: "Agents & windows",
    usage: "/archive [agent] [--idle]",
    description:
      "Move an agent (and its team) out of the way without stopping it; --idle archives every idle top-level agent",
    complete: agentArg(0),
    run({ positional, flags }, ctx) {
      if (flags.idle) {
        const all   = ctx.manager.list();
        const shown = ctx.ui.activeAgentId();

        const idle = all.filter(
          (a) =>
            !a.archived &&
            a.id !== shown &&
            (!a.parentId || !ctx.manager.get(a.parentId)) &&
            (a.state === "idle" || a.state === "stopped") &&
            !a.busy &&
            !a.pendingPermission &&
            !all.some((h) => h.parentId === a.id && (h.busy || h.pendingPermission)),
        );

        for (const a of idle) {
          a.organize({ archived: true });
        }

        ctx.ui.notify(
          idle.length
            ? `Archived ${idle.length} idle agent${idle.length === 1 ? "" : "s"}`
            : "No idle agents to archive",
          idle.length ? "ok" : "warn",
        );

        return;
      }

      const agent = active(ctx, positional[0]);

      agent.organize({ archived: true });
      ctx.ui.notify(`Archived ${agent.name}. Opening it again restores it.`, "ok");
    },
  },
  {
    name:        "unarchive",
    group:       "Agents & windows",
    usage:       "/unarchive <agent|--all>",
    description: "Bring an archived agent back into the rail",
    complete:    agentArg(0),
    pick: agentPicker(
      "Restore agent",
      (a) => a.archived,
      (ctx, name) => active(ctx, name).organize({ archived: false }),
      "No archived agents.",
    ),
    run({ positional, flags }, ctx) {
      if (!flags.all && !positional[0]) {
        throw new Error("Usage: /unarchive <agent|--all>");
      }

      const targets = flags.all ? ctx.manager.list().filter((a) => a.archived) : [active(ctx, positional[0])];

      for (const a of targets) {
        a.organize({ archived: false });
      }

      ctx.ui.notify(
        targets.length ? `Restored ${targets.map((a) => a.name).join(", ")}` : "No archived agents",
        targets.length ? "ok" : "warn",
      );
    },
  },
  {
    name:    "model",
    aliases: ["m"],
    group:   "Agents & windows",
    usage:   "/model [model|alias] [--default] | refresh | fav [model]",
    description:
      "Switch the active agent's model (no name: pick from a list). --default sets the model new agents start with",
    complete: (ctx, i) => {
      if (i !== 0) {
        return [];
      }

      const subs = [
        { value: "refresh", detail: "reload model lists and metadata (context, price)" },
        { value: "fav", detail: "star or unstar a model" },
      ];

      const aliases = Object.entries(ctx.manager.config.aliases).map(([value, to]) => ({
        value,
        detail: `alias for ${to}`,
        group:  "Aliases",
      }));

      return [...subs, ...aliases, ...modelItems(ctx).filter((m) => m.group !== "★ Favorites" && m.group !== "Recent")];
    },
    pick: modelPicker,
    async run({ positional, flags }, ctx) {
      const [first, second] = positional;
      const catalog         = ctx.manager.models;

      if (first === "refresh") {
        ctx.ui.notify("Refreshing models…");

        await catalog.refresh();

        try {
          const n = await catalog.refreshMetadata();

          ctx.ui.notify(`Model lists reloaded; metadata for ${n} models from models.dev`, "ok");
        } catch (e) {
          ctx.ui.notify(`Model lists reloaded; models.dev metadata unavailable (${(e as Error).message})`, "warn");
        }

        return;
      }

      if (first === "fav") {
        const target = second ? catalog.resolve(second) : undefined;
        const ref    = target?.model ? `${target.provider}/${target.model}` : undefined;

        if (!ref) {
          throw new Error("Usage: /model fav <provider/model>");
        }

        ctx.ui.notify(
          `${catalog.toggleFavorite(ref) ? "Added" : "Removed"} ${ref} ${catalog.isFavorite(ref) ? "to" : "from"} favorites`,
          "ok",
        );

        return;
      }

      if (!first) {
        throw new Error("Usage: /model [model|alias] [--default]");
      }

      await chooseModel(ctx, first, Boolean(flags.default));
    },
  },
  modeCommand,
  rewindCommand,
  branchCommand,
  workflowCommand,
  {
    name:        "stop",
    aliases:     ["interrupt"],
    group:       "Agents & windows",
    usage:       "/stop [agent]",
    description: "Interrupt what an agent is doing (Esc does this for the active window)",
    complete:    agentArg(0),
    async run({ positional }, ctx) {
      await ctx.manager.interrupt(active(ctx, positional[0]).id);
    },
  },
  {
    name:        "kill",
    group:       "Agents & windows",
    usage:       "/kill [agent]",
    description: "Stop an agent and close its window (releases its locks and tasks)",
    complete:    agentArg(0),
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
    usage:
      "/den [add | test <name> | refresh [name] | live <name> on|off | show <name> | default <name> | logout <name> | rm <name>]",
    description:
      "Providers dashboard: connected models, usage limits and resets; connect Claude, Copilot, OpenAI, OpenRouter, Ollama or any BYOM",
    complete: (ctx, i, _partial, prev) =>
      i === 0
        ? ["add", "test", "refresh", "live", "show", "default", "logout", "rm"].map((value) => ({ value }))
        : i === 1 && ["test", "refresh", "live", "show", "default", "logout", "rm"].includes(prev[0] ?? "")
          ? providerSuggestions(ctx)
          : i === 2 && prev[0] === "live"
            ? [{ value: "on" }, { value: "off" }]
            : [],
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

        const p = usage.providers().find((x) => x.name === name);

        if (!p) {
          throw new Error(`Unknown provider '${name}'`);
        }

        if (value === "on" && usage.status(p).live === "unsupported") {
          throw new Error(`${name} has no live quota probe; its limits come from response headers`);
        }

        setLiveQuota(ctx, name, value === "on");

        return;
      }

      if (sub === "show") {
        if (!name) {
          throw new Error("Usage: /den show <name>");
        }

        const p = usage.providers().find((x) => x.name === name);

        if (!p) {
          throw new Error(`Unknown provider '${name}'`);
        }

        ctx.ui.setView({
          kind:  "text",
          title: `Den · ${p.name}`,
          text:  describeProvider(usage.status(p), YAML.stringify({ [p.name]: maskSecrets(p.def) })),
        });

        return;
      }

      // s in the Den: new agents start on this provider, with its own default model.
      if (sub === "default") {
        const ref = name ? resolveProviderRef(ctx.manager.paths, name) : undefined;

        if (!ref) {
          throw new Error("Usage: /den default <name>");
        }

        setConfigValue(ctx.manager.paths, "defaultProvider", ref.name, "global");
        setConfigValue(ctx.manager.paths, "defaultModel", undefined, "global");
        ctx.reload();
        ctx.ui.notify(`New agents start on ${ref.name}${ref.def.defaultModel ? `/${ref.def.defaultModel}` : ""}`, "ok");

        return;
      }

      // o in the Den: sign out of Claude or Copilot, after a yes.
      if (sub === "logout") {
        const p    = name ? usage.providers().find((x) => x.name === name) : undefined;
        const auth = p && ctx.manager.auth.get(p.def.type);

        if (!p || !auth) {
          throw new Error("Usage: /den logout <name> (Claude or Copilot providers)");
        }

        const status = await auth.status();

        if (status.state === "out") {
          throw new Error(`Not signed in to ${auth.title}`);
        }

        await doLogout(ctx, auth.id, { detail: status.detail, after: () => void usage.refresh(undefined, true) });

        return;
      }

      // c on a provider in the Den: sign in again (Claude, Copilot) or change its URL / key.
      if (sub === "connect" && name) {
        const p = listProviders(ctx.manager.paths).find((x) => x.name === name);

        if (p) {
          await reconnect(ctx, p);

          return;
        }
      }

      if (sub === "rm" || sub === "remove") {
        const p = usage.providers().find((x) => x.name === name);

        if (p?.scope === "builtin") {
          throw new Error(`${name} is built in and cannot be removed (override it with /den add)`);
        }

        usage.forget(name ?? "");
      }

      await manage("providers", args, ctx);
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
    complete:    agentArg(0),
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
    complete: launchArg,
    async run({ rest }, ctx) {
      // Flags only before the task, so a task that mentions `--worktree` keeps every word.
      const head       = splitLeadingFlags(rest, VALUE_FLAGS);
      const agentRef   = /^\S+/.exec(head.text)?.[0];
      const tail       = agentRef ? splitLeadingFlags(head.text.slice(agentRef.length), VALUE_FLAGS) : undefined;
      const flags      = { ...head.flags, ...tail?.flags };
      const positional = agentRef ? [agentRef] : [];
      const prompt     = tail?.text ?? "";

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
    complete: (ctx, i, _partial, prev) =>
      i === 0
        ? ["add", "done", "rm"].map((value) => ({ value }))
        : i === 1 && (prev[0] === "done" || prev[0] === "rm")
          ? ctx.manager.board.list().map((t) => ({ value: t.id, detail: t.title }))
          : [],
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
    complete:    agentArg(0),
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
    complete:    agentArg(0),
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
    usage:       "/agents [new | import | show <name> | rm <name> [--global]]",
    description: "Agent definitions (templates): list, create, import from .claude/agents, inspect, remove",
    complete: manageArg(["new", "import", "show", "rm"], (ctx) => listAgents(ctx.manager.paths).map((a) => a.name), [
      "show",
      "rm",
    ]),
    run(args, ctx) {
      manage("agents", args, ctx);
    },
  },
  {
    name:        "skills",
    group:       "Manage",
    usage:       "/skills [new | import | show <name> | rm <name> [--global]]",
    description: "Skills (SKILL.md instructions attached to agents); import copies .claude/skills",
    complete: manageArg(["new", "import", "show", "rm"], (ctx) => listSkills(ctx.manager.paths).map((a) => a.name), [
      "show",
      "rm",
    ]),
    run(args, ctx) {
      manage("skills", args, ctx);
    },
  },
  {
    name:        "tools",
    group:       "Manage",
    usage:       "/tools [new | show <name> | rm <name> [--global]]",
    description: "Custom tools agents can call: YAML shell commands and script modules in .multifox/tools/",
    complete: manageArg(["new", "show", "rm"], (ctx) => listTools(ctx.manager.paths).map((a) => a.name), [
      "show",
      "rm",
    ]),
    run(args, ctx) {
      manage("tools", args, ctx);
    },
  },
  {
    name:        "mcp",
    group:       "Manage",
    usage:       "/mcp [add | rm <name> | enable <name> | disable <name> [--global]]",
    description: "MCP servers available to agents",
    complete: manageArg(["add", "rm", "enable", "disable"], (ctx) => listMcp(ctx.manager.paths).map((a) => a.name), [
      "rm",
      "enable",
      "disable",
    ]),
    run(args, ctx) {
      manage("mcp", args, ctx);
    },
  },
  {
    name:        "login",
    group:       "Manage",
    usage:       "/login [claude|copilot]",
    description: "Sign in to a provider: official CLI login (claude, copilot, gh) or a pasted token",
    complete:    (ctx, i) => (i === 0 ? ctx.manager.auth.providers.map((p) => ({ value: p.id, detail: p.title })) : []),
    pick:        (ctx) => accountsPicker(ctx, "Sign in to…", (id) => startLogin(ctx, id)),
    async run({ positional }, ctx) {
      const p = ctx.manager.auth.get(positional[0] ?? "");

      if (!p) {
        throw new Error(`Usage: /login <${ctx.manager.auth.providers.map((x) => x.id).join("|")}>`);
      }

      await startLogin(ctx, p.id);
    },
  },
  {
    name:        "logout",
    group:       "Manage",
    usage:       "/logout [claude|copilot]",
    description: "Sign out of a provider",
    complete:    (ctx, i) => (i === 0 ? ctx.manager.auth.providers.map((p) => ({ value: p.id, detail: p.title })) : []),
    pick:        (ctx) => accountsPicker(ctx, "Sign out of…", (id) => doLogout(ctx, id)),
    async run({ positional }, ctx) {
      if (!ctx.manager.auth.get(positional[0] ?? "")) {
        throw new Error(`Usage: /logout <${ctx.manager.auth.providers.map((x) => x.id).join("|")}>`);
      }

      await doLogout(ctx, positional[0]!);
    },
  },
  {
    name:        "accounts",
    group:       "Manage",
    usage:       "/accounts",
    description: "Logins per provider: status, expiry, re-login and logout",
    pick: (ctx) =>
      accountsPicker(ctx, "Accounts", (id) =>
        ctx.ui.pick({
          title: `${id}: what now?`,
          items: [
            { value: "login", label: "Sign in / change sign-in", detail: "official CLI login or a pasted token" },
            { value: "logout", label: "Log out", detail: "forget this login" },
          ],
          onSelect: (a) =>
            void (a.value === "login" ? startLogin(ctx, id) : doLogout(ctx, id)).catch((e) =>
              ctx.ui.notify((e as Error).message, "error"),
            ),
        }),
      ),
    run(_a, ctx) {
      ctx.ui.notify("Use /accounts without arguments to open the list");
    },
  },
  {
    name:        "config",
    group:       "Manage",
    usage:       "/config [key value] [--global]",
    description: "Show merged config, or set a value (e.g. /config defaultProvider copilot)",
    complete:    choices(0, ["defaultProvider", "defaultModel", "icons", "den.autoRefresh", "rail.autoArchiveMinutes"]),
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
    name:    "capabilities",
    aliases: ["caps"],
    group:   "Manage",
    usage:   "/capabilities [flagged|delete|write|shell|off|scan|security]",
    description:
      "What every tool, MCP server, skill, agent, hook and plugin can do, and what the security scan found; turn items on or off, give your verdict on a version (safe, warning only, block), delete; `security` opens the security settings",
    complete: choices(0, ["flagged", "delete", "write", "shell", "off", "scan", "security"]),
    run({ positional }, ctx) {
      const want   = positional[0];
      const filter = (["flagged", "delete", "write", "shell", "off"] as const).find((f) => f === want) ?? "all";

      if (want && want !== "scan" && want !== "all" && want !== "security" && filter === "all") {
        throw new Error("Usage: /capabilities [flagged|delete|write|shell|off|scan|security]");
      }

      ctx.ui.setView({
        kind:   "capabilities",
        filter: filter satisfies CapFilter,
        ...(want === "security" ? { settings: true } : {}),
      });

      // Nothing scanned yet, or asked for: scan now (packages that could not be checked included).
      if (want === "scan" || !ctx.manager.capabilities.entries().length) {
        void ctx.manager.scanCapabilities(want === "scan").catch((e) => ctx.ui.notify((e as Error).message, "error"));
      }
    },
  },
  {
    name:  "trust",
    group: "Manage",
    usage: "/trust [revoke]",
    description:
      "Trust this project's .multifox config (MCP servers, providers, agent permissions). Re-needed after outside edits",
    complete: choices(0, ["revoke"]),
    run({ positional }, ctx) {
      const p = ctx.manager.paths;

      if (positional[0] === "revoke") {
        untrustProject(p);
        ctx.reload();

        return ctx.ui.notify("Project trust revoked", "ok");
      }

      // Show every file first; trust only after an explicit yes, and only the files that were shown.
      const review = trustReview(p);

      ctx.ui.setView({ kind: "text", title: "Trust review", text: formatTrustReview(review.entries) });

      if (!review.entries.length) {
        return;
      }

      const changed = review.entries.filter((e) => e.status === "new" || e.status === "changed").length;

      // The project's items the security scan flagged stay blocked after trusting: say so first.
      const flagged = ctx.manager.capabilities.projectFlagged().length;

      const warn = (n: number) =>
        n
          ? ` ✖ The security scan flagged ${n === 1 ? "1 item" : `${n} items`} in this project: ${n === 1 ? "it stays" : "they stay"} blocked until you review ${n === 1 ? "it" : "them"} in /capabilities.`
          : "";

      ctx.ui.startWizard(
        confirmWizard(
          "Trust project",
          `Trust ${p.project.root}? ${changed} new or changed file${changed === 1 ? "" : "s"} shown above.${warn(flagged)}`,
          async () => {
            if (!trustReviewed(p, review.hash)) {
              return "The files changed while you were reviewing them; run /trust again";
            }

            ctx.reload();

            await ctx.manager.capabilities.refresh().catch(() => undefined);

            return `Trusted ${p.project.root}.${warn(ctx.manager.capabilities.projectFlagged().length)}`;
          },
          "Not trusted",
        ),
      );
    },
  },
  workspaceCommand,
  sandboxCommand,
  addDirCommand,
  removeDirCommand,
  dirsCommand,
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
    usage:       "/help [topic]",
    description: "Commands and keyboard shortcuts; /help <command|guide|question> explains one",
    complete:    (_ctx, argIndex) => (argIndex === 0 ? helpTopics() : []),
    run(a, ctx) {
      if (!a.rest.trim()) {
        return ctx.ui.setView({ kind: "help" });
      }

      ctx.ui.setView(helpTopicView(a.rest.trim()));
    },
  },
  {
    name:        "welcome",
    group:       "General",
    usage:       "/welcome",
    description: "Show the welcome page from the first start again",
    run(_a, ctx) {
      ctx.ui.setView({ kind: "welcome" });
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

    ctx.ui.startWizard(connectWizard(paths, connected(ctx), name));

    return;
  }

  if (sub === "import" && (what === "agents" || what === "skills")) {
    const res = what === "agents" ? importClaudeAgents(paths, scope) : importClaudeSkills(paths, scope);

    ctx.reload();
    ctx.ui.setView({ kind: "text", title: `Import ${what} from .claude`, text: describeImport(what, res) });

    return;
  }

  if (sub === "new" || sub === "add") {
    const drafter: Drafter = { ask: (p) => askModel(ctx.manager, p), notify: (m) => ctx.ui.notify(m, "info") };
    const done             = () => ctx.reload();

    const wiz = {
      agents: () => agentWizard(paths, done, drafter),
      skills: () => skillWizard(paths, done, drafter),
      tools:  () => toolWizard(paths, done, drafter),
      mcp:    () => mcpWizard(paths, done),
    }[what as Exclude<ManageKind, "providers">];

    ctx.ui.startWizard(wiz());

    return;
  }

  if (!name) {
    throw new Error(`Usage: /${what} ${sub} <name>`);
  }

  if (sub === "rm" || sub === "remove") {
    // Providers are global unless --scope/--global says otherwise.
    const providerScope = what === "providers" && !flags.scope && !flags.global ? "global" : scope;

    const ok =
      what === "agents"
        ? removeAgent(paths, name, scope)
        : what === "skills"
          ? removeSkill(paths, name, scope)
          : what === "tools"
            ? removeTool(paths, name, scope)
            : what === "mcp"
              ? removeMcp(paths, name, scope)
              : removeProvider(paths, name, providerScope);

    ctx.ui.notify(ok ? `Removed ${name}` : `${name} not found in ${providerScope} scope`, ok ? "ok" : "warn");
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
          : what === "tools"
            ? listTools(paths).find((t) => t.name === name)
            : what === "mcp"
              ? listMcp(paths).find((m) => m.name === name)
              : listProviders(paths).find((p) => p.name === name);

    if (!item) {
      throw new Error(`${name} not found`);
    }

    ctx.ui.setView({ kind: "text", title: `${what} · ${name}`, text: YAML.stringify(maskSecrets(item)) });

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

  if (cmd.pick && !restLine) {
    return ctx.ui.pick(await cmd.pick(ctx));
  }

  const parsed = parseArgs(restLine, VALUE_FLAGS);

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

/** Completions for the argument being typed at the end of a command line like "/model cl". */
export function completeArgs(input: string, ctx: CommandContext): Suggestion[] {
  const m   = /^\/(\S+)\s(.*)$/s.exec(input);
  const cmd = m && findCommand(m[1]!);

  if (!m || !cmd?.complete) {
    return [];
  }

  const rest    = m[2]!;
  const tokens  = tokenize(rest);
  const partial = !rest || /\s$/.test(rest) ? "" : (tokens.pop() ?? "");
  const flagOf  = (t: string | undefined) => cmd.flags?.find((f) => t === `--${f.name}`);
  const last    = flagOf(tokens.at(-1));

  // Positional arguments only: flags and the values that follow them are left out.
  const prev = tokens.filter(
    (t, i) =>
      !t.startsWith("-") && !(VALUE_FLAGS.includes(tokens[i - 1]?.slice(2) ?? "") && tokens[i - 1]!.startsWith("--")),
  );

  const used  = new Set(tokens.filter((t) => t.startsWith("--")).map((t) => t.slice(2).split("=")[0]));
  const typed = parseArgs(tokens.join(" "), VALUE_FLAGS);

  const flagItems = () =>
    (cmd.flags ?? [])
      .filter((f) => !used.has(f.name) && (f.when?.(ctx, typed) ?? true))
      .map((f) => ({ value: `--${f.name}`, detail: f.detail }));

  let found: Suggestion[];

  try {
    if (last?.value) {
      // The value of a flag: `/new claude --model █`.
      found = last.values?.(ctx, typed) ?? [];
    } else if (partial.startsWith("-")) {
      found = flagItems();
    } else {
      found = cmd.complete(ctx, prev.length, partial, prev);
    }
  } catch {
    return [];
  }

  return fuzzyFilter(found, partial.replace(/^--?/, ""), (x) => [
    [x.value, 2],
    [x.label ?? "", 1],
    [x.detail ?? "", 0.2],
  ]).slice(0, 8);
}

import { helpTopics, helpTopicView } from "./help";

/**
 * `/logout`, the accounts list and the Den: sign out after a yes. Signing out of Claude signs Claude
 * Code itself out on this machine, not only MultiFox, so it is never one keystroke. `detail` is shown
 * with the name; `after` runs once the sign-out was tried.
 */
async function doLogout(
  ctx: CommandContext,
  id: string,
  o: { detail?: string; after?: () => void } = {},
): Promise<void> {
  const p = ctx.manager.auth.get(id);

  if (!p) {
    throw new Error(`Unknown provider: ${id}`);
  }

  ctx.ui.startWizard(
    confirmWizard(
      `Log out of ${p.title}`,
      `Log out of ${p.title}${o.detail ? ` (${o.detail})` : ""}? ${id === "claude" ? "This signs Claude Code out on this machine too. " : ""}Agents that are running keep going`,
      async () => {
        try {
          await logoutNow(ctx, id);
        } finally {
          o.after?.();
        }
      },
    ),
  );
}

async function logoutNow(ctx: CommandContext, id: string): Promise<void> {
  const p = ctx.manager.auth.get(id);

  if (p) {
    ctx.ui.notify(await p.logout(), "ok");
  }
}

/** After the connect wizard saved a provider: show it in the Den, and sign in to Claude or Copilot. */
function connected(ctx: CommandContext): (name: string, type: string) => void {
  return (saved, type) => {
    ctx.reload();
    ctx.ui.setView({ kind: "den" });
    void ctx.manager.usage.refresh(saved, true);

    if (signsIn(type)) {
      startLogin(ctx, type, () => void ctx.manager.usage.refresh(saved, true)).catch((e) =>
        ctx.ui.notify((e as Error).message, "error"),
      );
    }
  };
}

/** Connect a provider that is already in the Den again. */
async function reconnect(ctx: CommandContext, p: ExistingProvider): Promise<void> {
  if (signsIn(p.def.type)) {
    await startLogin(ctx, p.def.type, () => void ctx.manager.usage.refresh(p.name, true));

    return;
  }

  if (p.def.type === "mock") {
    ctx.ui.notify(`${p.name} runs offline: there is nothing to connect`);

    return;
  }

  ctx.ui.startWizard(connectWizard(ctx.manager.paths, connected(ctx), undefined, p));
}

/** One entry per provider with its login state; the callback gets the provider id. */
async function accountsPicker(
  ctx: CommandContext,
  title: string,
  onPick: (id: string) => void | Promise<void>,
): Promise<PickerSpec> {
  const rows = await authStatuses(ctx.manager.auth);

  return {
    title,
    items: rows.map(({ provider, status }) => ({
      value:  provider.id,
      label:  provider.title,
      detail: `${status.state === "out" ? "○" : status.state === "ok" ? "●" : "⚠"} ${status.detail}`,
      group:  status.state === "out" ? "Not signed in" : "Signed in",
    })),
    onSelect: (item) => onPick(item.value),
  };
}
