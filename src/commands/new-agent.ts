import type { CommandContext, FormSpec, Suggestion } from "./types";
import type { AgentManager } from "../core/agent-manager";
import { SHORT_NAME_RE } from "../config/schema";
import { describeModel } from "../core/model-catalog";
import { freeName } from "../core/names";
import { resolveProviderRef } from "../registry/providers";
import { listModes } from "../registry/modes";
import { saveAgent } from "../registry/agents";

/** "Start from" answer that means no saved agent: just a provider and model. */
const BLANK = "none";

/** What `/new [ref]` already said, to fill the form with (with flags, /new starts at once instead). */
export interface NewAgentStart {
  /** A saved agent ("lead") or a provider ref ("claude", "ollama:qwen3"). */
  ref?: string;
}

/**
 * The /new form: name, provider, model and purpose (group, mode and worktree under "more"),
 * all filled in, so Enter starts the agent at once. Bare /new also asks what to start from.
 * "Save as agent" writes the answers to an agent file (reusable as /new <name>) and starts it.
 */
/** The rail groups agents are in now, for suggestions. */
export function groupNames(manager: AgentManager): string[] {
  return [...new Set(manager.list().flatMap((a) => (a.group ? [a.group] : [])))];
}

/**
 * The models of a provider for suggestions: favourites, then recent ones, then the rest of what it
 * lists. `detail` adds what is known about each model (context, price).
 */
export function modelSuggestions(manager: AgentManager, provider: string, o: { detail?: boolean } = {}): Suggestion[] {
  const catalog = manager.models;

  const mine = (refs: string[]) =>
    refs.filter((r) => r.startsWith(`${provider}/`)).map((r) => r.slice(provider.length + 1));

  const favs    = mine(catalog.favorites());
  const recents = mine(catalog.recents());

  return [...new Set([...favs, ...recents, ...catalog.modelsOf(provider)])].map((value) => {
    const info = o.detail ? catalog.byRef(`${provider}/${value}`) : undefined;

    return {
      value,
      ...(info ? { detail: describeModel(info) || undefined } : {}),
      group: favs.includes(value) ? "★ Favorites" : recents.includes(value) ? "Recent" : provider,
    };
  });
}

export function newAgentForm(ctx: CommandContext, start: NewAgentStart = {}): FormSpec {
  const manager  = ctx.manager;
  const cfg      = manager.config;
  const ref      = start.ref ? (manager.canonicalRef(start.ref) ?? start.ref) : undefined;
  const refDef   = ref ? manager.agentDef(ref) : undefined;
  const template = (v: Record<string, string>) => (v.from && v.from !== BLANK ? manager.agentDef(v.from) : undefined);
  const taken    = () => new Set(manager.list().map((a) => a.name));

  const freeAgentName = (base: string) => {
    const used = taken();

    return freeName(base, (n) => used.has(n));
  };

  const baseName = (v: Record<string, string>) =>
    template(v)?.name ?? ((v.provider ?? "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 30) || "agent");

  const defaultModel = (v: Record<string, string>) => {
    const t = template(v);

    if (t?.model && (t.provider ?? cfg.defaultProvider) === v.provider) {
      return t.model;
    }

    const p = resolveProviderRef(manager.paths, v.provider ?? "");

    return (p?.model ?? (p?.name === cfg.defaultProvider ? cfg.defaultModel : undefined) ?? p?.def.defaultModel) || "";
  };

  /** The provider field can be typed by hand, so "Ollama" counts as "ollama". */
  const providerOf = (v: Record<string, string>) => manager.canonicalRef(v.provider ?? "") ?? v.provider ?? "";

  const modelChoices = (v: Record<string, string>): Suggestion[] =>
    modelSuggestions(manager, providerOf(v), { detail: true });

  /** Until the provider is asked, only its configured, default and recent models are known. */
  const loadModels = async (v: Record<string, string>): Promise<Suggestion[]> => {
    const provider = providerOf(v);

    await manager.models.refresh(provider, 10_000);

    if (!manager.models.hasListed(provider)) {
      throw new Error(
        `Could not load the models of ${provider || "this provider"}. Check its sign-in in /den, or type the model in the field`,
      );
    }

    return modelChoices(v);
  };

  // Start values: the saved agent or provider named on the line.
  const refProvider            = ref && !refDef && resolveProviderRef(manager.paths, ref) ? ref : undefined;
  const [refHead, ...refModel] = (refProvider ?? "").split(":");

  const values: Record<string, string> = {
    from: refDef?.name ?? (!ref && cfg.defaultAgent && manager.agentDef(cfg.defaultAgent) ? cfg.defaultAgent : BLANK),
  };

  values.provider = refProvider ? refHead! : (template(values)?.provider ?? cfg.defaultProvider);
  values.model    = refModel.length ? refModel.join(":") : defaultModel(values);
  values.name     = freeAgentName(baseName(values));
  values.purpose  = template(values)?.description ?? "";
  values.group    = "";
  values.mode     = template(values)?.mode ?? "";
  values.worktree = template(values)?.workspace.mode === "worktree" ? "on" : "";

  // `agent: ""` (not undefined) starts from nothing, so the configured default agent is not used either.
  const spawn = (v: Record<string, string>, agent: string) =>
    manager.spawn({
      agent,
      name:      v.name,
      provider:  v.provider,
      model:     v.model || undefined,
      purpose:   v.purpose || undefined,
      group:     v.group || undefined,
      mode:      v.mode || undefined,
      workspace: v.worktree ? "worktree" : undefined,
    });

  const started = (agent: Awaited<ReturnType<typeof spawn>>) => {
    ctx.ui.openWindow(agent.id);

    return `Started ${agent.name} (${agent.providerName}:${agent.model})`;
  };

  return {
    title: refDef ? `New agent · from ${refDef.name}` : refProvider ? `New agent · ${refHead}` : "New agent",
    fields: [
      ...(ref
        ? []
        : [
            {
              key:   "from",
              label: "Start from",
              kind:  "choice" as const,
              choices: () => [
                { value: BLANK, detail: "just a provider and model" },
                ...manager.agentDefs().map((d) => ({
                  value:  d.name,
                  detail: d.description,
                  group:  d.scope === "builtin" ? "Built in" : "Saved agents",
                })),
              ],
            },
          ]),
      { key: "name", label: "Name", kind: "text" },
      {
        key:     "provider",
        label:   "Provider",
        kind:    "choice",
        choices: () => manager.models.providerNames().map((value) => ({ value })),
      },
      {
        key:         "model",
        label:       "Model",
        kind:        "choice",
        placeholder: "provider default",
        choices:     modelChoices,
        reload:      loadModels,
      },
      { key: "purpose", label: "Purpose", kind: "text", placeholder: "what is this agent for? (optional)" },
      {
        key:         "group",
        label:       "Group",
        kind:        "choice",
        advanced:    true,
        placeholder: "none",
        choices:     () => groupNames(manager).map((value) => ({ value })),
      },
      {
        key:         "mode",
        label:       "Mode",
        kind:        "choice",
        advanced:    true,
        placeholder: "none",
        choices: () => [
          { value: "", label: "none" },
          ...listModes(manager.paths).map((m) => ({ value: m.name, detail: m.description })),
        ],
      },
      { key: "worktree", label: "Own worktree", kind: "toggle", advanced: true },
    ],
    values,
    onChange: (key, v, touched) => {
      const next = { ...v };
      const keep = (k: string) => touched.has(k);

      if (key === "from") {
        const t = template(next);

        if (!keep("provider")) {
          next.provider = t?.provider ?? cfg.defaultProvider;
        }

        if (!keep("purpose")) {
          next.purpose = t?.description ?? "";
        }

        if (!keep("mode")) {
          next.mode = t?.mode ?? "";
        }
      }

      if (key === "from" || key === "provider") {
        // A model belongs to its provider, so a new provider always resets it.
        if (key === "provider" || !keep("model")) {
          next.model = defaultModel(next);
        }

        if (!keep("name")) {
          next.name = freeAgentName(baseName(next));
        }
      }

      return next;
    },
    validate: (v) => {
      if (!SHORT_NAME_RE.test(v.name ?? "")) {
        return "Name: use 1-40 letters, digits, - and _";
      }

      if (taken().has(v.name!)) {
        return `An agent named ${v.name} is already running`;
      }

      if (
        !manager.canonicalRef(v.provider ?? "") ||
        !resolveProviderRef(manager.paths, manager.canonicalRef(v.provider!)!)
      ) {
        return `Unknown provider '${v.provider}'. Add it with /den add`;
      }

      if (v.group && !SHORT_NAME_RE.test(v.group)) {
        return "Group: use 1-40 letters, digits, - and _";
      }

      return undefined;
    },
    buttons: [
      {
        label: "Start",
        run:   async (v) => started(await spawn(v, template(v)?.name ?? "")),
      },
      {
        label: "Save as agent",
        run: async (v) => {
          if (manager.agentDef(v.name!)) {
            throw new Error(`A saved agent is already called ${v.name}. Pick another name to save this one`);
          }

          const base                       = template(v);
          const { scope: _scope, ...copy } = base ?? { scope: undefined };

          // A copy of a global agent stays global: its instructions are the user's own, and the
          // project folder may be shared.
          const scope = base?.scope === "global" ? "global" : "project";

          const file = saveAgent(
            manager.paths,
            {
              role:   "solo",
              skills: [],
              mcp:    [],
              tools:  {},
              ...copy,
              name:        v.name!,
              description: v.purpose || undefined,
              provider:    manager.canonicalRef(v.provider!) ?? v.provider,
              model:       v.model || undefined,
              mode:        v.mode || undefined,
              workspace:   v.worktree ? { mode: "worktree" } : (base?.workspace ?? { mode: "shared" }),
            },
            scope,
          );

          return `${started(await spawn(v, v.name!))}. Saved as agent ${v.name}: start it again with /new ${v.name}; add instructions in ${file}`;
        },
      },
    ],
  };
}
