import YAML from "yaml";
import { phaseOffer } from "./handoff";
import type { Command, CommandContext, PickerSpec, Suggestion, WizardSpec } from "./types";
import { EFFORT_LEVELS, MODE_NAME_RE } from "../config/schema";
import type { MultiFoxPaths } from "../config/paths";
import {
  MODE_CYCLE,
  getMode,
  listModes,
  modeProblems,
  removeMode,
  saveMode,
  type ScopedModeDef,
} from "../registry/modes";

export const modeLabel = (m: { name: string; icon?: string }): string => `${m.icon ? m.icon + " " : ""}${m.name}`;

/** Short description of what a mode restricts, for pickers and /mode show. */
export function describePolicy(m: ScopedModeDef): string {
  const bits: string[] = [];

  if (m.tools.allow?.length) {
    bits.push(`only ${m.tools.allow.join(", ")}`);
  }

  if (m.tools.deny?.length) {
    bits.push(`no ${m.tools.deny.join(", ")}`);
  }

  if (m.editFiles) {
    bits.push(`edits: ${m.editFiles}`);
  }

  if (m.permissions) {
    bits.push(m.permissions);
  }

  if (m.model) {
    bits.push(m.model);
  }

  if (m.effort) {
    bits.push(`effort ${m.effort}`);
  }

  return bits.join(" · ");
}

/** The mode after `current` in the Shift+Tab cycle: the built-in order first, then custom modes; "off" at the end. */
export function nextMode(paths: MultiFoxPaths, current: string | undefined, dir: 1 | -1 = 1): string | undefined {
  const names = listModes(paths).map((m) => m.name);
  const order = [...MODE_CYCLE.filter((n) => names.includes(n)), ...names.filter((n) => !MODE_CYCLE.includes(n))];
  const ring: Array<string | undefined> = [...order, undefined];
  const at = ring.indexOf(current);

  return ring[(at + dir + ring.length) % ring.length];
}

const modeSuggestions = (ctx: CommandContext): Suggestion[] =>
  listModes(ctx.manager.paths).map((m) => ({
    value:  m.name,
    label:  modeLabel(m),
    detail: m.description || describePolicy(m),
    group:  m.scope === "builtin" ? "Built-in" : "Custom",
  }));

function activeAgent(ctx: CommandContext) {
  const id = ctx.ui.activeAgentId();

  return id ? ctx.manager.get(id) : undefined;
}

/** Put the agent on screen in a mode and say what changed. */
export async function chooseMode(ctx: CommandContext, name: string | undefined): Promise<void> {
  const agent = activeAgent(ctx);

  if (!agent) {
    throw new Error("Open an agent window first; /mode changes the mode of the agent on screen");
  }

  const previous       = agent.mode?.name;
  const { mode, note } = await ctx.manager.setMode(agent, name);
  const next           = mode?.exitTo ? ` · next: /mode ${mode.exitTo}` : "";

  ctx.ui.notify(
    mode ? `${agent.name} → ${modeLabel(mode)} mode${next}${note ? `. ${note}` : ""}` : `${agent.name}: mode off`,
    note ? "warn" : "ok",
  );

  const offer = phaseOffer(ctx.manager, agent, previous, mode?.name);

  if (offer) {
    ctx.ui.startWizard(offer);
  }
}

function modePicker(ctx: CommandContext): PickerSpec {
  const agent = activeAgent(ctx);

  return {
    title: agent ? `Mode · ${agent.name}` : "Modes",
    items: [
      ...modeSuggestions(ctx),
      { value: "off", label: "off", detail: "no mode: the agent's own tools and permissions", group: "Built-in" },
    ],
    current:  agent?.mode?.name ?? (agent ? "off" : undefined),
    empty:    "No modes defined.",
    onSelect: (item) => chooseMode(ctx, item.value === "off" ? undefined : item.value),
  };
}

export function modeWizard(paths: MultiFoxPaths, done: () => void): WizardSpec {
  return {
    title: "New mode",
    steps: [
      {
        key:      "name",
        prompt:   "Mode name",
        validate: (v) => (MODE_NAME_RE.test(v) ? undefined : "Use 1-40 letters, digits, - and _"),
      },
      { key: "icon", prompt: "Icon (an emoji, optional)", optional: true },
      { key: "description", prompt: "What is this mode for? (one line)", optional: true },
      { key: "prompt", prompt: "Instructions for the agent in this mode", optional: true },
      {
        key:     "kind",
        prompt:  "Tools",
        options: ["everything", "read-only", "read + shell (no edits)", "edit only some files"],
        default: "everything",
      },
      {
        key:    "editFiles",
        prompt: "Regex the edited file paths must match (e.g. \\.mdx?$)",
        when:   (a) => a.kind === "edit only some files",
        validate: (v) => {
          try {
            new RegExp(v);

            return undefined;
          } catch {
            return "Not a valid regular expression";
          }
        },
      },
      {
        key:      "permissions",
        prompt:   "Permissions (blank = the agent's own)",
        options:  ["ask", "auto-edits", "yolo"],
        optional: true,
      },
      { key: "model", prompt: "Model (alias or provider/model, blank = keep the agent's)", optional: true },
      { key: "effort", prompt: "Effort (blank = default)", options: [...EFFORT_LEVELS], optional: true },
      {
        key:      "exitTo",
        prompt:   "Suggested next mode",
        options:  () => listModes(paths).map((m) => m.name),
        optional: true,
      },
      { key: "scope", prompt: "Save to", options: ["project", "global"], default: "project" },
    ],
    onDone(a) {
      const tools =
        a.kind === "read-only"
          ? { allow: ["read", "web"], deny: ["edit", "bash"] }
          : a.kind === "read + shell (no edits)"
            ? { allow: ["read", "bash"], deny: ["edit"] }
            : a.kind === "edit only some files"
              ? { allow: ["read", "edit"], deny: ["bash"] }
              : {};

      const file = saveMode(
        paths,
        {
          name:        a.name!,
          icon:        a.icon || undefined,
          description: a.description ?? "",
          prompt:      a.prompt ?? "",
          tools,
          editFiles:   a.kind === "edit only some files" ? a.editFiles : undefined,
          permissions: (a.permissions as "ask") || undefined,
          model:       a.model || undefined,
          effort:      (a.effort as "high") || undefined,
          exitTo:      a.exitTo || undefined,
        },
        a.scope as "project",
      );

      done();

      return `Saved mode ${a.name} → ${file}. Switch to it with /mode ${a.name} (or Shift+Tab)`;
    },
  };
}

export const modeCommand: Command = {
  name:  "mode",
  group: "Agents & windows",
  usage: "/mode [name|off] | list | show <name> | new | rm <name> [--global]",
  description:
    "Set the mode of the active agent: plan, research, build, guided, review or your own (.multifox/modes/*.md). Shift+Tab cycles",
  complete: (ctx, i, _partial, prev) =>
    i === 0
      ? [
          ...modeSuggestions(ctx),
          { value: "off", detail: "no mode" },
          { value: "list", detail: "all modes and what they restrict" },
          { value: "show", detail: "show a mode's definition" },
          { value: "new", detail: "create a mode" },
          { value: "rm", detail: "delete a custom mode" },
        ]
      : i === 1 && ["show", "rm"].includes(prev[0] ?? "")
        ? modeSuggestions(ctx)
        : [],
  pick: modePicker,
  async run({ positional, flags }, ctx) {
    const [first, second] = positional;
    const paths           = ctx.manager.paths;

    if (!first) {
      throw new Error("Usage: /mode <name|off>");
    }

    if (first === "off" || first === "none") {
      return chooseMode(ctx, undefined);
    }

    if (first === "list") {
      const rows = listModes(paths).map(
        (m) =>
          `${modeLabel(m).padEnd(16)} ${m.scope.padEnd(8)} ${m.description}${describePolicy(m) ? `\n${" ".repeat(25)}${describePolicy(m)}` : ""}`,
      );

      const problems = modeProblems(paths);

      ctx.ui.setView({
        kind:  "text",
        title: "Modes",
        text: [...rows, ...(problems.length ? ["", "Ignored files:", ...problems.map((p) => `  ⚠ ${p}`)] : [])].join(
          "\n",
        ),
      });

      return;
    }

    if (first === "new" || first === "add") {
      ctx.ui.startWizard(modeWizard(paths, () => ctx.reload()));

      return;
    }

    if (first === "show") {
      const m = second && getMode(paths, second);

      if (!m) {
        throw new Error(
          `Usage: /mode show <name>. Modes: ${listModes(paths)
            .map((x) => x.name)
            .join(", ")}`,
        );
      }

      const { prompt, scope, problem: _p, ...def } = m;

      ctx.ui.setView({
        kind:  "text",
        title: `mode · ${m.name} (${scope})`,
        text:  `${YAML.stringify(def).trim()}\n\n${prompt}`,
      });

      return;
    }

    if (first === "rm" || first === "remove") {
      if (!second) {
        throw new Error("Usage: /mode rm <name> [--global]");
      }

      if (listModes(paths).find((m) => m.name === second)?.scope === "builtin") {
        throw new Error(`${second} is built in; override it by creating a mode with the same name`);
      }

      const ok = removeMode(paths, second, flags.global ? "global" : "project");

      ctx.reload();

      ctx.ui.notify(
        ok ? `Removed mode ${second}` : `Mode ${second} not found in ${flags.global ? "global" : "project"} scope`,
        ok ? "ok" : "warn",
      );

      return;
    }

    await chooseMode(ctx, first);
  },
};
