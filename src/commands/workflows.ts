import { askModel, unfence, type Ask } from "./draft";
import { stripFlags, textAfter, parseArgs } from "./parse";
import type { Command, CommandContext, PickerSpec, Suggestion, WizardSpec } from "./types";
import type { MultiFoxPaths } from "../config/paths";
import type { Scope } from "../registry/agents";
import { listAgents } from "../registry/agents";
import { listModes } from "../registry/modes";
import {
  WORKFLOW_NAME_RE,
  getWorkflow,
  listWorkflows,
  parseWorkflow,
  removeWorkflow,
  renderGraph,
  saveWorkflow,
  workflowProblems,
  workflowYaml,
  type WorkflowDef,
} from "../registry/workflows";
import type { WorkflowRun } from "../core/workflow-engine";

const RULES = "Reply with the YAML file only: no explanation before or after, and do not call any tools.";

const SPEC = `A workflow is a YAML file:

name: <name>
description: <one line>
trigger: { manual: true }
inputs: { task: string }          # values the user gives when starting; refer to them as {{inputs.task}}
steps:
  <step-id>:                       # ids start with a letter: letters, digits, - and _
    needs: [<other step ids>]      # runs after those finish; steps with no needs start first; independent steps run side by side
    # exactly ONE of these four:
    agent: <agent name>            # run that agent
    prompt: "text with {{inputs.task}} or {{steps.<id>.summary}}"
    mode: <mode name>              # optional, with agent
    parallel:                      # several agents at once (fan-out); their results are merged
      - { agent: <name>, mode: <optional>, prompt: <optional> }
    run: "<shell command>"         # runs in the project root; {{...}} values are inserted with shell characters removed
    gate: human                    # pauses until the user approves; optional message: "text"
    # optional on any step:
    if: "{{ steps.<id>.findings.count > 0 }}"      # skip the step unless it holds (==, !=, >, >=, <, <= or a bare value)
    loop: { back_to: <step id>, max: 3 }           # after this step, go back to that step (itself or one it depends on) and repeat, at most max times

Every agent step ends with a structured result that later steps can read: steps.<id>.status, .summary, .findings (a list; use .findings.count) and .artifacts. Use findings.count in "if" to decide whether a fix step is needed.`;

export interface WorkflowDraft {
  def: WorkflowDef;
  yaml: string;
  notes: string[];
}

/** Ask the model to write (or change) a workflow; the result is checked but not saved. */
export async function draftWorkflow(
  ask: Ask,
  paths: MultiFoxPaths,
  name: string,
  request: string,
  current?: WorkflowDef,
): Promise<WorkflowDraft> {
  const agents = listAgents(paths).map((a) => `${a.name}${a.description ? ` (${a.description})` : ""}`);
  const modes  = listModes(paths).map((m) => m.name);

  const prompt = [
    "You are the MultiFox workflow architect. You turn a description of a process into a workflow file.",
    "",
    SPEC,
    "",
    `Agents that exist: ${agents.join("; ") || "none"}. Prefer these. If the process needs a role none of them covers, use the closest one.`,
    `Modes that exist: ${modes.join(", ")}.`,
    "Keep it small: only the steps the description asks for. Loops need a max. Put a human gate before anything that is hard to undo (commits, deploys).",
    current
      ? `\nThe current workflow:\n${workflowYaml(current)}\nApply this change and return the whole updated file: ${request}`
      : `\nWrite the workflow named "${name}" for this process: ${request}`,
    "",
    RULES,
  ].join("\n");

  const { def, error } = parseWorkflow(unfence(await ask(prompt)), name);

  if (!def || error) {
    throw new Error(
      `the model's draft was not a valid workflow (${error}). Try again, or write the file by hand in .multifox/workflows/`,
    );
  }

  const final: WorkflowDef = { ...def, name };
  const notes: string[]    = [];
  const known              = new Set(listAgents(paths).map((a) => a.name));
  const unknown            = new Set<string>();

  for (const s of Object.values(final.steps)) {
    for (const a of [s.agent, ...(s.parallel ?? []).map((p) => p.agent)]) {
      if (a && !known.has(a)) {
        unknown.add(a);
      }
    }
  }

  if (unknown.size) {
    notes.push(
      `agents that do not exist yet: ${[...unknown].join(", ")} (create them with /agents new, or edit the workflow)`,
    );
  }

  const modeNames = new Set(modes);

  for (const s of Object.values(final.steps)) {
    for (const m of [s.mode, ...(s.parallel ?? []).map((p) => p.mode)]) {
      if (m && !modeNames.has(m)) {
        notes.push(`unknown mode '${m}'`);
      }
    }
  }

  if (final.permissions) {
    notes.push(`dropped permissions: ${final.permissions} (a draft never sets its own permissions)`);
    final.permissions = undefined;
  }

  if (Object.values(final.steps).some((s) => s.run)) {
    notes.push("it runs shell commands: read them before you run it");
  }

  return { def: final, yaml: workflowYaml(final), notes };
}

/** Every shell command a workflow would run, in full: the graph shortens them. */
export function shellLines(def: WorkflowDef): string[] {
  const cmds = Object.entries(def.steps).filter(([, st]) => st.run);

  return cmds.length
    ? [
        "",
        "Runs these shell commands (check them before saving):",
        ...cmds.map(([id, st]) => `  ${id}: ${st.run!.trim()}`),
      ]
    : [];
}

/** Show the drafted graph and let the user save it, ask for a change, or drop it. */
export function confirmDraft(ctx: CommandContext, draft: WorkflowDraft, scope: Scope, request: string): WizardSpec {
  const { paths } = ctx.manager;
  const existing  = getWorkflow(paths, draft.def.name);

  const prompt = [
    `Workflow ${draft.def.name}${draft.def.description ? ` - ${draft.def.description}` : ""}`,
    "",
    renderGraph(draft.def),
    ...shellLines(draft.def),
    ...(draft.notes.length ? ["", ...draft.notes.map((n) => `· ${n}`)] : []),
    ...(existing && existing.scope === scope ? ["", `· this replaces the saved ${existing.name}`] : []),
    "",
    "Save it, or describe what to change?",
  ].join("\n");

  return {
    title: `Workflow · ${draft.def.name}`,
    steps: [
      { key: "choice", prompt, options: ["save", "change", "discard"], default: "save" },
      {
        key:    "change",
        prompt: "What should change? (e.g. add a test step after fix)",
        when:   (a) => a.choice === "change",
      },
    ],
    async onDone(a) {
      if (a.choice === "save") {
        const file = saveWorkflow(paths, draft.def, scope);

        ctx.reload();

        return `Saved workflow ${draft.def.name} → ${file}\nRun it with /workflow run ${draft.def.name}`;
      }

      if (a.choice === "discard") {
        return "Draft discarded";
      }

      ctx.ui.notify("Revising the workflow with your default model…", "info");

      const next = await draftWorkflow((p) => askModel(ctx.manager, p), paths, draft.def.name, a.change!, draft.def);

      ctx.ui.startWizard(confirmDraft(ctx, next, scope, request));
    },
  };
}

/** `/workflow new`: name, then a description the model turns into steps. */
export function workflowWizard(ctx: CommandContext, preset?: string): WizardSpec {
  const { paths } = ctx.manager;

  return {
    title: "New workflow",
    steps: [
      {
        key:      "name",
        prompt:   "Workflow name",
        default:  preset,
        validate: (v) => (WORKFLOW_NAME_RE.test(v) ? undefined : "Use 1-40 letters, digits, - and _"),
      },
      {
        key: "describe",
        prompt:
          "Describe the process (e.g. after coding, run security and code review in parallel, fix findings up to 3 times, then ask me before committing)",
      },
      { key: "scope", prompt: "Save to", options: ["project", "global"], default: "project" },
    ],
    async onDone(a) {
      ctx.ui.notify(`Designing workflow ${a.name} with your default model…`, "info");

      const draft = await draftWorkflow((p) => askModel(ctx.manager, p), paths, a.name!, a.describe!);

      ctx.ui.startWizard(confirmDraft(ctx, draft, a.scope as Scope, a.describe!));
    },
  };
}

// ── Runs ────────────────────────────────────────────────────────────────

const stamp = (t: number): string => new Date(t).toISOString().slice(5, 16).replace("T", " ");

export function showRun(ctx: CommandContext, run: WorkflowRun): void {
  ctx.ui.setView({ kind: "text", title: `workflow run · ${run.id}`, text: ctx.manager.workflows.describe(run) });
}

/** What can be done with a run right now, as one clickable choice. */
function runMenu(ctx: CommandContext, run: WorkflowRun): WizardSpec | undefined {
  const engine            = ctx.manager.workflows;
  const gate              = Object.entries(run.steps).find(([, s]) => s.status === "waiting");
  const actions: string[] = [];

  if (gate && engine.isActive(run.id)) {
    actions.push("approve", "reject");
  }

  if (engine.isActive(run.id) && (run.status === "running" || run.status === "waiting")) {
    actions.push("cancel");
  }

  if (!engine.isActive(run.id) && (run.status === "failed" || run.status === "running" || run.status === "waiting")) {
    actions.push("resume");
  }

  if (!actions.length) {
    return undefined;
  }

  return {
    title: `Run · ${run.id}`,
    steps: [
      {
        key:     "action",
        prompt:  `${run.id} is ${run.status}${gate ? `, waiting at '${gate[0]}'` : ""}. What now?`,
        options: [...actions, "close"],
        default: actions[0],
      },
    ],
    async onDone(a) {
      if (a.action === "approve") {
        engine.approve(run.id);
      } else if (a.action === "reject") {
        engine.reject(run.id);
      } else if (a.action === "cancel") {
        await engine.cancel(run.id);
      } else if (a.action === "resume") {
        engine.resume(run.id);
      } else {
        return;
      }

      return `${a.action}: ${run.id}`;
    },
  };
}

function runsPicker(ctx: CommandContext): PickerSpec {
  const runs = ctx.manager.workflows.list();

  return {
    title: "Workflow runs",
    empty: "No workflow runs yet. Start one with /workflow run <name>.",
    items: runs.map((r) => ({
      value:  r.id,
      label:  `${r.id}`,
      detail: `${r.status} · ${stamp(r.created)}${r.error ? ` · ${r.error}` : ""}`,
      group:  r.status === "waiting" ? "Needs you" : r.status === "running" ? "Running" : "Finished",
    })),
    onSelect(item) {
      const run = ctx.manager.workflows.get(item.value);

      if (!run) {
        return;
      }

      showRun(ctx, run);

      const menu = runMenu(ctx, run);

      if (menu) {
        ctx.ui.startWizard(menu);
      }
    },
  };
}

/** Start a run, asking for the inputs that were not given. */
export function startRun(ctx: CommandContext, name: string, given: Record<string, string>): void {
  const wf = getWorkflow(ctx.manager.paths, name);

  if (!wf) {
    throw new Error(
      `No workflow named '${name}'. Workflows: ${
        listWorkflows(ctx.manager.paths)
          .map((w) => w.name)
          .join(", ") || "none"
      }`,
    );
  }

  const missing = Object.keys(wf.inputs).filter((k) => !given[k]?.trim());

  const go = (inputs: Record<string, string>) => {
    const run = ctx.manager.workflows.start(name, inputs);

    showRun(ctx, run);
    ctx.ui.notify(`Started ${run.id}. Watch it with /workflow status ${run.id}`, "ok");
  };

  if (!missing.length) {
    return go(given);
  }

  ctx.ui.startWizard({
    title: `Run · ${name}`,
    steps: missing.map((k) => ({
      key:    k,
      prompt: `${k}${typeof wf.inputs[k] === "string" ? ` (${wf.inputs[k]})` : ""}`,
    })),
    onDone(a) {
      go({ ...given, ...a });
    },
  });
}

function workflowMenu(ctx: CommandContext, name: string): WizardSpec {
  const wf = getWorkflow(ctx.manager.paths, name)!;

  return {
    title: `Workflow · ${name}`,
    steps: [
      {
        key:     "action",
        prompt:  `${renderGraph(wf)}${shellLines(wf).join("\n")}\n\n${wf.problem ? `⚠ ${wf.problem}\n\n` : ""}What now?`,
        options: wf.problem ? ["show", "edit", "delete", "close"] : ["run", "show", "edit", "delete", "close"],
        default: wf.problem ? "show" : "run",
      },
    ],
    async onDone(a) {
      if (a.action === "run") {
        startRun(ctx, name, {});
      } else if (a.action === "show") {
        showWorkflow(ctx, name);
      } else if (a.action === "edit") {
        editWorkflow(ctx, name);
      } else if (a.action === "delete") {
        const ok = removeWorkflow(ctx.manager.paths, name, wf.scope);

        ctx.reload();

        return ok ? `Deleted workflow ${name}` : `Workflow ${name} not found`;
      }
    },
  };
}

function showWorkflow(ctx: CommandContext, name: string): void {
  const wf = getWorkflow(ctx.manager.paths, name);

  if (!wf) {
    throw new Error(`No workflow named '${name}'`);
  }

  const { scope, file, problem, ...def } = wf;

  ctx.ui.setView({
    kind:  "text",
    title: `workflow · ${name} (${scope})`,
    text: [renderGraph(def), ...(problem ? ["", `⚠ ${problem}`] : []), "", file, "", workflowYaml(def).trim()].join(
      "\n",
    ),
  });
}

function editWorkflow(ctx: CommandContext, name: string): void {
  const wf = getWorkflow(ctx.manager.paths, name);

  if (!wf) {
    throw new Error(`No workflow named '${name}'`);
  }

  if (wf.problem && !Object.keys(wf.steps).length) {
    throw new Error(`${wf.problem}. Fix the file by hand: ${wf.file}`);
  }

  const { scope, file: _f, problem: _p, ...def } = wf;

  ctx.ui.startWizard({
    title: `Edit workflow · ${name}`,
    steps: [{ key: "change", prompt: "What should change? (e.g. add a test step after fix)" }],
    async onDone(a) {
      ctx.ui.notify(`Changing workflow ${name} with your default model…`, "info");

      const draft = await draftWorkflow((p) => askModel(ctx.manager, p), ctx.manager.paths, name, a.change!, def);

      ctx.ui.startWizard(confirmDraft(ctx, draft, scope, a.change!));
    },
  });
}

const workflowItems = (ctx: CommandContext): Suggestion[] =>
  listWorkflows(ctx.manager.paths).map((w) => ({
    value:  w.name,
    detail: w.problem ? `⚠ ${w.problem}` : w.description || `${Object.keys(w.steps).length} steps`,
    group:  w.scope === "project" ? "Project" : "Global",
  }));

const runItems = (ctx: CommandContext): Suggestion[] =>
  ctx.manager.workflows.list().map((r) => ({ value: r.id, detail: `${r.workflow} · ${r.status}`, group: "Runs" }));

const SUBS: Suggestion[] = [
  { value: "run", detail: "start a workflow" },
  { value: "new", detail: "design one from a description" },
  { value: "edit", detail: "change one by describing the change" },
  { value: "show", detail: "show the graph and the file" },
  { value: "runs", detail: "runs, newest first" },
  { value: "status", detail: "the state of one run" },
  { value: "approve", detail: "pass a gate" },
  { value: "reject", detail: "refuse a gate (the run fails)" },
  { value: "cancel", detail: "stop a run" },
  { value: "resume", detail: "continue a stopped or failed run" },
  { value: "rm", detail: "delete a workflow" },
];

export const workflowCommand: Command = {
  name:    "workflow",
  aliases: ["workflows", "wf"],
  group:   "Collaboration",
  usage:
    "/workflow [run <name> [input] | new | edit <name> | show <name> | runs | status <run> | approve|reject|cancel|resume <run> | rm <name>]",
  description: "Multi-step workflows: design one in chat, run it, approve its gates (.multifox/workflows/*.yaml)",
  complete(ctx, i, _partial, prev) {
    if (i === 0) {
      return SUBS;
    }

    const sub = prev[0];

    if (i === 1 && ["run", "edit", "show", "rm"].includes(sub ?? "")) {
      return workflowItems(ctx);
    }

    if (i === 1 && ["status", "approve", "reject", "cancel", "resume"].includes(sub ?? "")) {
      return runItems(ctx);
    }

    return [];
  },
  pick(ctx): PickerSpec {
    const problems = workflowProblems(ctx.manager.paths);

    return {
      title: "Workflows",
      empty: "No workflows yet. Type /workflow new to design one.",
      items: [
        ...workflowItems(ctx),
        { value: "\0new", label: "+ new workflow", detail: "describe it and the model designs it", group: "Actions" },
        {
          value:  "\0runs",
          label:  `runs (${ctx.manager.workflows.list().length})${ctx.manager.workflows.waiting().length ? ` · ${ctx.manager.workflows.waiting().length} need you` : ""}`,
          detail: "past and current runs",
          group:  "Actions",
        },
        ...(problems.length
          ? [
              {
                value:  "\0problems",
                label:  `⚠ ${problems.length} file problem${problems.length > 1 ? "s" : ""}`,
                detail: problems[0]!.slice(0, 80),
                group:  "Actions",
              },
            ]
          : []),
      ],
      onSelect(item) {
        if (item.value === "\0new") {
          return ctx.ui.startWizard(workflowWizard(ctx));
        }

        if (item.value === "\0runs") {
          return ctx.ui.pick(runsPicker(ctx));
        }

        if (item.value === "\0problems") {
          return ctx.ui.setView({ kind: "text", title: "Workflow files with problems", text: problems.join("\n") });
        }

        ctx.ui.startWizard(workflowMenu(ctx, item.value));
      },
    };
  },
  async run(args, ctx) {
    const [sub, name] = args.positional;
    const engine      = ctx.manager.workflows;

    const need = (what: string, v: string | undefined): string => {
      if (!v) {
        throw new Error(`Usage: /workflow ${sub} <${what}>`);
      }

      return v;
    };

    const run = (ref: string | undefined) => {
      const r = ref ? engine.get(ref) : (engine.waiting()[0]?.run ?? engine.list()[0]);

      if (!r) {
        throw new Error(ref ? `No run '${ref}'` : "No workflow runs yet");
      }

      return r;
    };

    switch (sub) {
      case "run":
      case "start": {
        const wf = getWorkflow(ctx.manager.paths, need("name", name));

        if (!wf) {
          throw new Error(`No workflow named '${name}'`);
        }

        const names                         = Object.keys(wf.inputs);
        const parsed                        = parseArgs(args.rest, names);
        const given: Record<string, string> = {};

        for (const k of names) {
          if (typeof parsed.flags[k] === "string") {
            given[k] = parsed.flags[k] as string;
          }
        }

        const free  = stripFlags(textAfter(args.rest, 2), names);
        const first = names.find((k) => !given[k]);

        if (free && first) {
          given[first] = free;
        }

        return startRun(ctx, wf.name, given);
      }
      case "new":
      case "add":
        return ctx.ui.startWizard(workflowWizard(ctx, name));
      case "edit":
        return editWorkflow(ctx, need("name", name));
      case "show":
        return showWorkflow(ctx, need("name", name));
      case "rm":
      case "remove": {
        const wf = getWorkflow(ctx.manager.paths, need("name", name));
        const ok = removeWorkflow(ctx.manager.paths, name!, args.flags.global ? "global" : (wf?.scope ?? "project"));

        ctx.reload();

        return ctx.ui.notify(ok ? `Removed workflow ${name}` : `Workflow ${name} not found`, ok ? "ok" : "warn");
      }
      case "runs":
        return ctx.ui.pick(runsPicker(ctx));
      case "status": {
        const r = run(name);

        showRun(ctx, r);

        const menu = runMenu(ctx, r);

        if (menu) {
          ctx.ui.startWizard(menu);
        }

        return;
      }
      case "approve":
        engine.approve(run(name).id, args.positional[2]);

        return ctx.ui.notify("Approved", "ok");
      case "reject":
        engine.reject(run(name).id, args.positional[2]);

        return ctx.ui.notify("Rejected; the run will fail at that gate", "warn");
      case "cancel":
        await engine.cancel(run(name).id);

        return ctx.ui.notify("Cancelled", "warn");
      case "resume": {
        const r = engine.resume(run(name).id);

        return ctx.ui.notify(`Resumed ${r.id}`, "ok");
      }
      case undefined:
        return ctx.ui.pick(await workflowCommand.pick!(ctx));
      default:
        throw new Error(`Unknown subcommand '${sub}'. ${workflowCommand.usage}`);
    }
  },
};
