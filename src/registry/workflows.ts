import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import { z } from "zod";
import type { MultiFoxPaths } from "../config/paths";
import { preservingTrust, projectTrusted } from "../config/trust";
import { PermissionModeSchema, SHORT_NAME_HINT, SHORT_NAME_RE } from "../config/schema";
import { checkItemName, existsSync, readText, writeText } from "./fs-utils";
import { parseYamlMapping, securityKeyNote, zodIssues } from "./frontmatter";
import type { Scope } from "./agents";
import { renderWithEnv, shellKind, type Rendered } from "../core/shell-args";

const STEP_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const MAX_LOOP   = 10;

const AgentRefSchema = z.object({
  agent:  z.string().min(1),
  mode:   z.string().regex(SHORT_NAME_RE).optional(),
  prompt: z.string().optional(),
});

const StepSchema = z
  .object({
    /** Run a defined agent on `prompt`. */
    agent:  z.string().min(1).optional(),
    mode:   z.string().regex(SHORT_NAME_RE).optional(),
    prompt: z.string().optional(),

    /** Fan-out: several agents at once; the step finishes when all have. Results are merged. */
    parallel: z.array(AgentRefSchema).min(1).max(8).optional(),

    /** A shell command in the project root. */
    run: z.string().min(1).optional(),

    /** Pause until the user approves. */
    gate: z.literal("human").optional(),

    /** Text shown at the gate. */
    message: z.string().optional(),
    needs:   z.array(z.string()).default([]),

    /** Skip the step unless this holds, e.g. "{{ steps.review.findings.count > 0 }}". */
    if: z.string().optional(),

    /** After this step finishes, go back to `back_to` and run from there again, at most `max` times. */
    loop: z.object({ back_to: z.string(), max: z.number().int().min(1).max(MAX_LOOP) }).optional(),
  })
  .strict();

export type StepDef = z.infer<typeof StepSchema>;

export const WorkflowSchema = z.object({
  name:        z.string().regex(SHORT_NAME_RE, SHORT_NAME_HINT),
  description: z.string().default(""),

  /** Input name -> type (informational) or { description }. A run needs a value for every input. */
  inputs: z.record(z.string(), z.unknown()).default({}),

  /** Permission level for the agents the workflow starts (never above what the agent definition says). */
  permissions: PermissionModeSchema.optional(),
  steps:       z.record(z.string(), StepSchema),
});

export type WorkflowDef = z.infer<typeof WorkflowSchema>;

export interface ScopedWorkflow extends WorkflowDef {
  scope: Scope;
  file: string;

  /** Why the file could not be used (the entry is then listed but not runnable). */
  problem?: string;

  /** A part of the file that was ignored while the workflow runs (a `security:` key). */
  warning?: string;
}

export type StepKind = "agent" | "parallel" | "run" | "gate";

export function stepKind(step: StepDef): StepKind | undefined {
  const kinds = [
    step.agent ? "agent" : "",
    step.parallel ? "parallel" : "",
    step.run ? "run" : "",
    step.gate ? "gate" : "",
  ].filter(Boolean);

  return kinds.length === 1 ? (kinds[0] as StepKind) : undefined;
}

/** Steps that must finish before `id` can (transitively), not including `id`. */
export function ancestors(def: WorkflowDef, id: string): Set<string> {
  const out = new Set<string>();

  const walk = (s: string) => {
    for (const n of def.steps[s]?.needs ?? []) {
      if (!out.has(n)) {
        out.add(n);
        walk(n);
      }
    }
  };

  walk(id);

  return out;
}

/** Depth of each step: 0 for steps with no needs, else one more than the deepest need. */
function levels(def: WorkflowDef): Record<string, number> {
  const memo: Record<string, number> = {};

  const depth = (id: string, seen: Set<string>): number => {
    if (memo[id] !== undefined) {
      return memo[id]!;
    }

    if (seen.has(id)) {
      return 0;
    }

    seen.add(id);

    const needs = def.steps[id]?.needs ?? [];

    return (memo[id] = needs.length ? Math.max(...needs.map((n) => depth(n, seen) + 1)) : 0);
  };

  for (const id of Object.keys(def.steps)) {
    depth(id, new Set());
  }

  return memo;
}

/** Problems that make a workflow unrunnable; empty when it is fine. */
export function validateWorkflow(def: WorkflowDef): string[] {
  const errors: string[] = [];
  const ids              = Object.keys(def.steps);

  if (!ids.length) {
    errors.push("it has no steps");
  }

  for (const [id, step] of Object.entries(def.steps)) {
    if (!STEP_ID_RE.test(id)) {
      errors.push(`step '${id}': ids start with a letter and use letters, digits, - and _ (max 40)`);
    }

    if (!stepKind(step)) {
      errors.push(`step '${id}': give exactly one of agent, parallel, run or gate`);
    }

    if (step.prompt && !step.agent) {
      errors.push(`step '${id}': prompt only goes with agent`);
    }

    if (step.mode && !step.agent) {
      errors.push(`step '${id}': mode only goes with agent (put it on each parallel entry instead)`);
    }

    for (const n of step.needs) {
      if (n === id) {
        errors.push(`step '${id}': needs itself`);
      } else if (!def.steps[n]) {
        errors.push(`step '${id}': needs unknown step '${n}'`);
      }
    }

    if (step.loop) {
      const back = step.loop.back_to;

      if (!def.steps[back]) {
        errors.push(`step '${id}': loop.back_to names unknown step '${back}'`);
      } else if (back !== id && !ancestors(def, id).has(back)) {
        errors.push(`step '${id}': loop.back_to '${back}' must be this step or one it depends on`);
      }
    }
  }

  // Cycles in needs (loops are declared with loop.back_to, never with needs).
  for (const id of ids) {
    if (ancestors(def, id).has(id)) {
      errors.push(`step '${id}': needs form a cycle; use loop.back_to to repeat steps`);
    }
  }

  return [...new Set(errors)];
}

export function parseWorkflow(
  text: string,
  fallbackName: string,
): { def?: WorkflowDef; error?: string; note?: string } {
  const raw = parseYamlMapping(text, "a workflow file is a YAML mapping with name, inputs and steps", false);

  if (raw.error) {
    return { error: raw.error };
  }

  const parsed = WorkflowSchema.safeParse({ name: fallbackName, ...raw.data });

  if (!parsed.success) {
    return { error: zodIssues(parsed.error.issues, "workflow") };
  }

  const errors = validateWorkflow(parsed.data);
  const note   = securityKeyNote(raw.data, `${fallbackName}.yaml`);

  if (errors.length) {
    return { def: parsed.data, error: errors.join("; "), ...(note ? { note } : {}) };
  }

  return { def: parsed.data, ...(note ? { note } : {}) };
}

function dirFor(paths: MultiFoxPaths, scope: Scope): string {
  return scope === "global" ? paths.global.workflows : paths.project.workflows;
}

function loadDir(dir: string, scope: Scope): ScopedWorkflow[] {
  if (!existsSync(dir)) {
    return [];
  }

  const out: ScopedWorkflow[] = [];

  for (const file of readdirSync(dir).sort()) {
    if (!/\.ya?ml$/.test(file)) {
      continue;
    }

    const base = file.replace(/\.ya?ml$/, "");
    const text = readText(join(dir, file));

    if (text === undefined) {
      continue;
    }

    const { def, error, note } = parseWorkflow(text, base);

    if (def) {
      out.push({
        ...def,
        scope,
        file: join(dir, file),
        ...(error ? { problem: `${file}: ${error}` } : {}),
        ...(note ? { warning: note } : {}),
      });
    } else {
      out.push({
        name:        base.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40) || "workflow",
        description: "",
        inputs:      {},
        steps:       {},
        scope,
        file:    join(dir, file),
        problem: `${file}: ${error}`,
      });
    }
  }

  return out;
}

/** global <- project (project wins by name). Broken files are listed with `problem` set. A project's workflows only run once the project is trusted. */
export function listWorkflows(paths: MultiFoxPaths): ScopedWorkflow[] {
  const byName = new Map<string, ScopedWorkflow>();

  for (const w of loadDir(paths.global.workflows, "global")) {
    byName.set(w.name, w);
  }

  const trusted = projectTrusted(paths);

  for (const w of loadDir(paths.project.workflows, "project")) {
    byName.set(
      w.name,
      trusted || w.problem
        ? w
        : { ...w, problem: `${w.name}: the project is not trusted yet (run /trust), so this workflow will not run` },
    );
  }

  return [...byName.values()];
}

export function getWorkflow(paths: MultiFoxPaths, name: string): ScopedWorkflow | undefined {
  return listWorkflows(paths).find((w) => w.name === name);
}

export function workflowProblems(paths: MultiFoxPaths): string[] {
  return listWorkflows(paths).flatMap((w) => [w.problem, w.warning].filter((x): x is string => Boolean(x)));
}

export function workflowYaml(def: WorkflowDef): string {
  const { name, description, inputs, permissions, steps } = def;

  return YAML.stringify({
    name,
    ...(description ? { description } : {}),
    ...(Object.keys(inputs).length ? { inputs } : {}),
    ...(permissions ? { permissions } : {}),
    steps,
  });
}

/** Save a workflow after validating it. Returns the file written. */
export function saveWorkflow(paths: MultiFoxPaths, def: WorkflowDef, scope: Scope = "project"): string {
  const valid  = WorkflowSchema.parse(def);
  const errors = validateWorkflow(valid);

  if (errors.length) {
    throw new Error(`workflow ${valid.name} is not valid: ${errors.join("; ")}`);
  }

  const dir  = dirFor(paths, scope);
  const file = join(dir, `${valid.name}.yaml`);

  const write = () => {
    writeText(file, workflowYaml(valid));

    // A leftover .yml of the same name would shadow or be shadowed; keep one file.
    const alt = join(dir, `${valid.name}.yml`);

    if (existsSync(alt)) {
      rmSync(alt);
    }

    return file;
  };

  return scope === "project" ? preservingTrust(paths, write) : write();
}

export function removeWorkflow(paths: MultiFoxPaths, name: string, scope: Scope = "project"): boolean {
  checkItemName("workflow", name);

  const dir   = dirFor(paths, scope);
  const files = [join(dir, `${name}.yaml`), join(dir, `${name}.yml`)].filter((f) => existsSync(f));

  if (!files.length) {
    return false;
  }

  const rm = () => {
    for (const f of files) {
      rmSync(f);
    }

    return true;
  };

  return scope === "project" ? preservingTrust(paths, rm) : rm();
}

// ── Templates and conditions ─────────────────────────────────────────────

export const StepOutputSchema = z.object({
  status:    z.enum(["ok", "failed"]),
  summary:   z.string(),
  findings:  z.array(z.unknown()),
  artifacts: z.array(z.string()),
});

export type StepOutput = z.infer<typeof StepOutputSchema>;

export interface EvalContext {
  inputs: Record<string, string>;
  steps: Record<string, Record<string, unknown>>;
}

/** Look up `a.b.c`; arrays answer `count` and `length` with their size. */
function lookup(ctx: unknown, path: string): unknown {
  let cur: unknown = ctx;

  for (const seg of path.split(".")) {
    if (Array.isArray(cur) && (seg === "count" || seg === "length")) {
      cur = cur.length;
    } else if (typeof cur === "object" && cur !== null && seg in cur) {
      cur = (cur as Record<string, unknown>)[seg];
    } else {
      return undefined;
    }
  }

  return cur;
}

function literalOrPath(token: string, ctx: EvalContext): unknown {
  const t = token.trim();

  if (/^-?\d+(\.\d+)?$/.test(t)) {
    return Number(t);
  }

  const q = /^(["'])(.*)\1$/.exec(t);

  if (q) {
    return q[2];
  }

  if (t === "true") {
    return true;
  }

  if (t === "false") {
    return false;
  }

  if (t === "null") {
    return null;
  }

  return lookup(ctx, t);
}

const text = (v: unknown): string =>
  v === undefined || v === null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);

/** Evaluate `a.b > 3`, `x == "ok"`, `!path` or a bare path (truthy). Anything unresolved is falsy. */
export function evalCondition(expr: string, ctx: EvalContext): boolean {
  const inner = expr.replace(/^\s*\{\{([\s\S]*)\}\}\s*$/, "$1").trim();
  const m     = /^(.+?)\s*(==|!=|>=|<=|>|<)\s*(.+)$/.exec(inner);

  if (m) {
    const l = literalOrPath(m[1]!, ctx);
    const r = literalOrPath(m[3]!, ctx);

    switch (m[2]) {
      case "==":
        return text(l) === text(r);
      case "!=":
        return text(l) !== text(r);
      default: {
        const a = Number(l);
        const b = Number(r);

        if (Number.isNaN(a) || Number.isNaN(b)) {
          return false;
        }

        return m[2] === ">" ? a > b : m[2] === ">=" ? a >= b : m[2] === "<" ? a < b : a <= b;
      }
    }
  }

  const neg    = inner.startsWith("!");
  const v      = literalOrPath(neg ? inner.slice(1) : inner, ctx);
  const truthy = Array.isArray(v) ? v.length > 0 : Boolean(v) && v !== "false" && v !== "0";

  return neg ? !truthy : truthy;
}

/** Replace {{path}} with values (in step messages and prompts; never in shell commands). */
export function render(template: string, ctx: EvalContext): string {
  return template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_all, expr: string) => text(literalOrPath(expr, ctx)));
}

/** Values placed in a shell command lose characters the shell would act on. */
export const shellSafe = (s: string): string =>
  s
    .replace(/[`$\\"';&|<>(){}\r\n]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** The shell `exec` runs a step's `run:` line with. */
const stepShell = (): string => (process.platform === "win32" ? "cmd.exe" : "/bin/sh");

/**
 * A `run:` line with its `{{...}}` values passed as environment variables (`MF_V1`, `MF_V2`, …), so
 * a value from a step's output or an input is never parsed as shell syntax. On cmd.exe, which
 * expands variables before parsing, values are stripped of shell characters and quoted instead.
 * A value that would be a whole argument and starts with `-` is refused, since the program would
 * read it as an option (`--upload-pack=…`).
 */
export function renderShell(template: string, ctx: EvalContext, shell = stepShell()): Rendered {
  const cmd = shellKind(shell) === "cmd";

  return renderWithEnv(
    template,
    /\{\{\s*([^{}]+?)\s*\}\}/g,
    shell,
    (m) => {
      const v = text(literalOrPath(m[1]!, ctx));

      return cmd ? shellSafe(v).replace(/[%!^]/g, " ") : v;
    },
    (_m, n) => `MF_V${n + 1}`,
    (value, wordStart) => {
      if (wordStart && value.startsWith("-")) {
        throw new Error(
          `A value placed in the command starts with '-' (${JSON.stringify(value.slice(0, 40))}) and would be read as an option. Put -- before it in the run: line, or make it part of a longer word.`,
        );
      }
    },
  );
}

// ── Pictures ─────────────────────────────────────────────────────────────

export const STEP_STATUSES = ["pending", "running", "done", "failed", "skipped", "waiting"] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];

const STATUS_ICON: Record<StepStatus, string> = {
  pending: "○",
  running: "●",
  done:    "✔",
  failed:  "✖",
  skipped: "⊘",
  waiting: "✋",
};

function describeStep(step: StepDef): string {
  const kind           = stepKind(step);
  const bits: string[] = [];

  if (kind === "agent") {
    bits.push(`${step.agent}${step.mode ? ` · ${step.mode}` : ""}`);
  } else if (kind === "parallel") {
    bits.push(`in parallel: ${step.parallel!.map((p) => p.agent + (p.mode ? ` · ${p.mode}` : "")).join(", ")}`);
  } else if (kind === "run") {
    bits.push(`$ ${step.run!.replace(/\s+/g, " ").slice(0, 60)}`);
  } else if (kind === "gate") {
    bits.push(`waits for you${step.message ? `: ${step.message}` : ""}`);
  }

  if (step.if) {
    bits.push(`if ${step.if.replace(/^\s*\{\{\s*|\s*\}\}\s*$/g, "")}`);
  }

  if (step.loop) {
    bits.push(`↺ back to ${step.loop.back_to}, max ${step.loop.max}×`);
  }

  return bits.join("  ");
}

/** ASCII picture of the step graph, one row per step grouped by depth; `status` adds live state. */
export function renderGraph(
  def: WorkflowDef,
  status?: Record<string, { status: StepStatus; iterations?: number }>,
): string {
  const lv              = levels(def);
  const ids             = Object.keys(def.steps);
  const depth           = Math.max(0, ...ids.map((i) => lv[i] ?? 0));
  const width           = Math.max(4, ...ids.map((i) => i.length));
  const lines: string[] = [];

  for (let d = 0; d <= depth; d++) {
    const row = ids.filter((i) => (lv[i] ?? 0) === d);

    if (!row.length) {
      continue;
    }

    if (d > 0) {
      lines.push("  │");
    }

    row.forEach((id, idx) => {
      const step  = def.steps[id]!;
      const st    = status?.[id];
      const lead  = row.length > 1 ? (idx === 0 ? "┌" : idx === row.length - 1 ? "└" : "├") : "●";
      const icon  = st ? STATUS_ICON[st.status] : " ";
      const after = step.needs.length ? `   ← ${step.needs.join(", ")}` : "";
      const runs  = st && (st.iterations ?? 0) > 1 ? ` (run ${st.iterations})` : "";

      lines.push(`  ${lead} ${icon} ${id.padEnd(width)}  ${describeStep(step)}${after}${runs}`);
    });
  }

  return lines.join("\n");
}
