import { EventEmitter } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, renameSync } from "node:fs";
import { z } from "zod";
import { join } from "node:path";
import type { MultiFoxPaths } from "../config/paths";
import { projectKey, projectTrustedNow } from "../config/trust";
import { localToolHost, type ToolHost } from "../sandbox/tool-host";
import type { BashSettings } from "../core/env";
import { readJson, readText, writeJson, existsSync, ensureDir } from "../registry/fs-utils";
import {
  ancestors,
  evalCondition,
  getWorkflow,
  render,
  renderGraph,
  renderShell,
  stepKind,
  validateWorkflow,
  type EvalContext,
  type StepDef,
  type StepOutput,
  type StepStatus,
  type WorkflowDef,
  WorkflowSchema,
  WORKFLOW_NAME_RE,
} from "../registry/workflows";

export type RunStatus = "running" | "waiting" | "done" | "failed" | "cancelled";

export interface StepRun {
  status: StepStatus;
  output?: StepOutput;

  /** Names of the agents that ran the step (the last iteration's). */
  agents: string[];

  /** How many times the step has started (grows with loops). */
  iterations: number;
  started?: number;
  finished?: number;
  error?: string;
}

export interface WorkflowRun {
  id: string;
  workflow: string;

  /** The definition as it was when the run started, so edits to the file do not change a run. */
  def: WorkflowDef;
  inputs: Record<string, string>;
  status: RunStatus;
  steps: Record<string, StepRun>;
  loops: Record<string, number>;

  /** What happened, oldest first. */
  log: string[];
  created: number;
  updated: number;
  error?: string;
}

/** What the engine needs from the outside, so it can be tested without real agents. */
export interface WorkflowHost {
  paths: MultiFoxPaths;

  /** Run a defined agent on a prompt and return its final reply and the agent's name. */
  runAgent(req: {
    agent: string;
    mode?: string;
    prompt: string;
    label: string;
    permissions?: WorkflowDef["permissions"];
    group: string;
  }): Promise<{ text: string; agent: string }>;

  /** Stop agents that belong to a cancelled run. */
  stopAgents?(names: string[]): Promise<void>;
  hasAgent(name: string): boolean;
  hasMode(name: string): boolean;
  notify(message: string): void;
  cwd: string;

  /** The bash config: which environment variables shell steps get. */
  bash?: Pick<BashSettings, "passSecrets" | "env">;

  /**
   * Where `run:` steps run: on this machine, or inside the sandbox when sandbox mode is on. Rejects
   * when the step must not run (`sandbox.required` without a sandbox). Absent means on this machine.
   */
  toolHost?(): Promise<ToolHost>;
}

const StepOutputSchema = z.object({
  status:    z.enum(["ok", "failed"]),
  summary:   z.string(),
  findings:  z.array(z.unknown()),
  artifacts: z.array(z.string()),
});

const StepRunSchema = z.object({
  status:     z.enum(["pending", "running", "done", "failed", "skipped", "waiting"]),
  output:     StepOutputSchema.optional(),
  agents:     z.array(z.string()),
  iterations: z.number().int().min(0),
  started:    z.number().optional(),
  finished:   z.number().optional(),
  error:      z.string().optional(),
});

/** A saved run, checked before use: run files sit in a folder agents can write. */
const RunSchema = z
  .object({
    id:       z.string().regex(/^[A-Za-z0-9_-]{1,60}$/),
    workflow: z.string().regex(WORKFLOW_NAME_RE),
    def:      WorkflowSchema,
    inputs:   z.record(z.string(), z.string()),
    status:   z.enum(["running", "waiting", "done", "failed", "cancelled"]),
    steps:    z.record(z.string(), StepRunSchema),
    loops:    z.record(z.string(), z.number().int().min(0)),
    log:      z.array(z.string()),
    created:  z.number(),
    updated:  z.number(),
    error:    z.string().optional(),
  })
  .refine(
    (r) => r.def.name === r.workflow && Object.keys(r.def.steps).every((id) => id in r.steps),
    "steps do not match the definition",
  );

/** JSON with sorted keys, so two definitions compare by content. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : v,
  );
}

const SUMMARY_CHARS          = 1500;
const SHELL_TIMEOUT_MS       = 10 * 60_000;
const FINISHED: StepStatus[] = ["done", "skipped"];

export const OUTPUT_INSTRUCTIONS = [
  "When you are finished, end your reply with one fenced json block and nothing after it:",
  '```json\n{"status":"ok","summary":"what you did or found, in a few sentences","findings":[{"severity":"high|medium|low","file":"path","message":"problem still to fix"}],"artifacts":["paths you created or changed"]}\n```',
  'Use status "failed" only if you could not do the task. `findings` lists problems that still need fixing (an empty list when there are none).',
].join("\n");

/** Read the structured result from an agent's reply; replies without one become a plain "ok" summary. */
export function parseOutput(reply: string): StepOutput {
  const clip   = (s: string) => (s.length > SUMMARY_CHARS ? `${s.slice(0, SUMMARY_CHARS)}…` : s);
  const fences = [...reply.matchAll(/```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/g)];

  for (const f of fences.reverse()) {
    try {
      const j = JSON.parse(f[1]!) as Record<string, unknown>;

      if (j && typeof j === "object" && !Array.isArray(j) && ("summary" in j || "status" in j || "findings" in j)) {
        const before = reply.slice(0, f.index).trim();

        return {
          status:    j.status === "failed" ? "failed" : "ok",
          summary:   clip(typeof j.summary === "string" && j.summary ? j.summary : before),
          findings:  Array.isArray(j.findings) ? j.findings : [],
          artifacts: Array.isArray(j.artifacts) ? j.artifacts.map(String) : [],
        };
      }
    } catch {
      // not the result block; try the previous fence
    }
  }

  return { status: "ok", summary: clip(reply.trim()), findings: [], artifacts: [] };
}

function merge(parts: StepOutput[]): StepOutput {
  return {
    status: parts.some((p) => p.status === "failed") ? "failed" : "ok",
    summary: parts
      .map((p) => p.summary)
      .filter(Boolean)
      .join("\n---\n")
      .slice(0, SUMMARY_CHARS * 2),
    findings:  parts.flatMap((p) => p.findings),
    artifacts: [...new Set(parts.flatMap((p) => p.artifacts))],
  };
}

async function runShell(
  host: ToolHost,
  command: string,
  cwd: string,
  shell: string,
  bash: WorkflowHost["bash"],
  extra: Record<string, string>,
  signal?: AbortSignal,
): Promise<StepOutput> {
  const r      = await host.shell({ command, cwd, shell, timeoutMs: SHELL_TIMEOUT_MS, bash, extra, signal });
  const out    = r.output.trim();
  const tail   = out.length > SUMMARY_CHARS ? `…${out.slice(-SUMMARY_CHARS)}` : out;
  const failed = r.code !== 0 || r.timedOut || !!r.error;
  const why    = r.error ? `failed to start: ${r.error}` : r.timedOut ? "timed out" : `exit ${r.code ?? "killed"}`;

  return {
    status:    failed ? "failed" : "ok",
    summary:   failed ? `${why}${tail ? `\n${tail}` : ""}` : tail || "(no output)",
    findings:  [],
    artifacts: [],
  };
}

/**
 * Runs workflows: a scheduler over the steps of a definition. A step starts when everything it needs has
 * finished; independent steps run side by side. Each agent step ends with a structured result that the
 * next steps read (`steps.review.findings.count`) and receive as a short summary instead of a transcript.
 * Run state is written to .multifox/state/runs/<id>.json after every change, so a run can be resumed.
 * A saved run only ever replays the current, trusted definition of its workflow (see resume()).
 */
export class WorkflowEngine extends EventEmitter {
  private runs = new Map<string, WorkflowRun>();
  private active = new Set<string>();

  /** One per run: cancelling it ends the run's shell steps. */
  private aborts = new Map<string, AbortController>();

  private abortFor(id: string): AbortController {
    let a = this.aborts.get(id);

    if (!a || a.signal.aborted) {
      a = new AbortController();
      this.aborts.set(id, a);
    }

    return a;
  }

  /** Saved runs whose file is not the one MultiFox wrote last (see sealed). */
  private tampered = new Set<string>();
  private gates = new Map<string, (ok: boolean) => void>();
  private persist: boolean;

  constructor(
    private host: WorkflowHost,
    opts: { persist?: boolean } = {},
  ) {
    super();
    this.persist = opts.persist !== false;
  }

  private dir = () => this.host.paths.project.runs;
  private migrated = false;

  /** Runs used to live in .multifox/runs/; move them once, and only from a trusted project. */
  private migrate(): void {
    if (this.migrated) {
      return;
    }

    const legacy = this.host.paths.project.legacyRuns;

    if (!existsSync(legacy)) {
      return;
    }

    if (!projectTrustedNow(this.host.paths)) {
      return;
    }

    this.migrated = true;

    try {
      ensureDir(this.dir());

      for (const f of readdirSync(legacy)) {
        if (f.endsWith(".json") && !existsSync(join(this.dir(), f))) {
          renameSync(join(legacy, f), join(this.dir(), f));
        }
      }
    } catch {
      // best effort: runs left behind are only history
    }
  }

  /** Runs in memory plus the ones saved from earlier sessions, newest first. */
  list(): WorkflowRun[] {
    if (this.persist) {
      this.migrate();
    }

    if (this.persist && existsSync(this.dir())) {
      for (const f of readdirSync(this.dir())) {
        const id = f.replace(/\.json$/, "");

        if (!f.endsWith(".json") || this.runs.has(id)) {
          continue;
        }

        try {
          const text   = readText(join(this.dir(), f)) ?? "";
          const parsed = RunSchema.safeParse(JSON.parse(text));
          const run    = parsed.success ? (parsed.data as WorkflowRun) : undefined;

          if (run && run.id === id) {
            if (!this.sealed(run.id, text)) {
              this.tampered.add(run.id);
            }

            // Nothing is running it in this session.
            if (run.status === "running" || run.status === "waiting") {
              run.status = "failed";
              run.error  = "interrupted when the session ended";
            }

            this.runs.set(run.id, run);
          }
        } catch {
          // a damaged run file is skipped
        }
      }
    }

    return [...this.runs.values()].sort((a, b) => b.created - a.created);
  }

  get(ref: string): WorkflowRun | undefined {
    const all = this.list();

    return (
      all.find((r) => r.id === ref) ?? all.find((r) => r.id.startsWith(ref)) ?? all.find((r) => r.workflow === ref)
    );
  }

  /** Runs waiting for the user at a gate. */
  waiting(): Array<{ run: WorkflowRun; step: string }> {
    return this.list().flatMap((run) =>
      this.active.has(run.id)
        ? Object.entries(run.steps)
            .filter(([, s]) => s.status === "waiting")
            .map(([step]) => ({ run, step }))
        : [],
    );
  }

  isActive(id: string): boolean {
    return this.active.has(id);
  }

  /** Check a workflow can start now; returns what is wrong, if anything. */
  preflight(def: WorkflowDef, inputs: Record<string, string>): string[] {
    const errors = validateWorkflow(def);

    for (const name of Object.keys(def.inputs)) {
      if (!inputs[name]?.trim()) {
        errors.push(`missing input '${name}'`);
      }
    }

    const agents = new Set<string>();

    for (const step of Object.values(def.steps)) {
      if (step.agent) {
        agents.add(step.agent);
      }

      for (const p of step.parallel ?? []) {
        agents.add(p.agent);
      }

      for (const m of [step.mode, ...(step.parallel ?? []).map((p) => p.mode)]) {
        if (m && !this.host.hasMode(m)) {
          errors.push(`unknown mode '${m}'`);
        }
      }
    }

    for (const a of agents) {
      if (!this.host.hasAgent(a)) {
        errors.push(`unknown agent '${a}'`);
      }
    }

    return [...new Set(errors)];
  }

  /** Start a run of a saved workflow. Resolves once it has started, not when it ends. */
  start(name: string, inputs: Record<string, string> = {}): WorkflowRun {
    projectTrustedNow(this.host.paths); // files may have changed since the session started

    const found = getWorkflow(this.host.paths, name);

    if (!found) {
      throw new Error(`No workflow named '${name}'`);
    }

    if (found.problem) {
      throw new Error(found.problem);
    }

    if (found.scope === "project" && !projectTrustedNow(this.host.paths)) {
      throw new Error("This project is not trusted yet. Review .multifox/ and run /trust first.");
    }

    const { scope: _s, file: _f, problem: _p, ...def } = found;

    return this.startDef(def, inputs);
  }

  startDef(def: WorkflowDef, inputs: Record<string, string> = {}): WorkflowRun {
    const errors = this.preflight(def, inputs);

    if (errors.length) {
      throw new Error(`Cannot run ${def.name}: ${errors.join("; ")}`);
    }

    const now = Date.now();

    const run: WorkflowRun = {
      id:       `${def.name}-${randomUUID().slice(0, 6)}`,
      workflow: def.name,
      def,
      inputs,
      status: "running",
      steps: Object.fromEntries(
        Object.keys(def.steps).map((id) => [id, { status: "pending", agents: [], iterations: 0 } as StepRun]),
      ),
      loops:   {},
      log:     [],
      created: now,
      updated: now,
    };

    this.runs.set(run.id, run);
    this.note(run, `started ${def.name}`);
    void this.drive(run);

    return run;
  }

  /** Continue a run that stopped (crash, restart) or retry a failed one from the failed steps. */
  resume(ref: string): WorkflowRun {
    const run = this.get(ref);

    if (!run) {
      throw new Error(`No run '${ref}'`);
    }

    if (this.active.has(run.id)) {
      throw new Error(`${run.id} is already running`);
    }

    if (run.status === "done" || run.status === "cancelled") {
      throw new Error(`${run.id} is ${run.status}; start a new run instead`);
    }

    // Agents can write the run files: a gate marked done there was never approved by the user.
    if (this.tampered.has(run.id)) {
      throw new Error(
        `${run.id} was changed outside MultiFox since it was saved, so its approvals cannot be trusted; start a new run`,
      );
    }

    this.checkReplayable(run);

    for (const s of Object.values(run.steps)) {
      if (s.status === "running" || s.status === "failed" || s.status === "waiting") {
        s.status = "pending";
        s.error  = undefined;
      }
    }

    run.status = "running";
    run.error  = undefined;
    this.note(run, "resumed");
    void this.drive(run);

    return run;
  }

  /**
   * A run replays its saved definition, including `run:` shell steps, and run files can be
   * written by anyone who can write the project. So a run only resumes when its definition is
   * exactly the current one of a workflow the user can run now (trusted, for project workflows).
   */
  private checkReplayable(run: WorkflowRun): void {
    projectTrustedNow(this.host.paths);

    const found = getWorkflow(this.host.paths, run.workflow);

    if (!found) {
      throw new Error(`Workflow '${run.workflow}' no longer exists; ${run.id} cannot be resumed`);
    }

    if (found.problem) {
      throw new Error(found.problem);
    }

    const { scope: _s, file: _f, problem: _p, ...def } = found;

    if (canonical(def) !== canonical(run.def)) {
      throw new Error(`Workflow '${run.workflow}' changed since ${run.id} started; start a new run`);
    }
  }

  approve(ref: string, step?: string): void {
    this.answer(ref, step, true);
  }

  reject(ref: string, step?: string): void {
    this.answer(ref, step, false);
  }

  private answer(ref: string, step: string | undefined, ok: boolean): void {
    const run = this.get(ref);

    if (!run) {
      throw new Error(`No run '${ref}'`);
    }

    const waiting = Object.entries(run.steps)
      .filter(([, s]) => s.status === "waiting")
      .map(([id]) => id);

    const id = step ?? waiting[0];

    if (!id || !waiting.includes(id)) {
      throw new Error(`${run.id} has no gate waiting${step ? ` at '${step}'` : ""}`);
    }

    const gate = this.gates.get(`${run.id}:${id}`);

    if (!gate) {
      throw new Error(`${run.id} is not running in this session; /workflow resume ${run.id} first`);
    }

    gate(ok);
  }

  async cancel(ref: string): Promise<void> {
    const run = this.get(ref);

    if (!run) {
      throw new Error(`No run '${ref}'`);
    }

    if (run.status !== "running" && run.status !== "waiting") {
      throw new Error(`${run.id} is already ${run.status}`);
    }

    run.status = "cancelled";
    this.note(run, "cancelled");

    // Running `run:` steps end now, with what they started.
    this.aborts.get(run.id)?.abort();
    this.aborts.delete(run.id);

    for (const [key, gate] of this.gates) {
      if (key.startsWith(`${run.id}:`)) {
        gate(false);
      }
    }

    const agents = Object.values(run.steps)
      .filter((s) => s.status === "running")
      .flatMap((s) => s.agents);

    await this.host.stopAgents?.(agents);

    for (const s of Object.values(run.steps)) {
      if (s.status === "running" || s.status === "waiting") {
        s.status = "pending";
      }
    }

    this.save(run);
  }

  /** The step graph with each step's state, for the TUI and /workflow status. */
  describe(run: WorkflowRun): string {
    const graph = renderGraph(
      run.def,
      Object.fromEntries(
        Object.entries(run.steps).map(([id, s]) => [id, { status: s.status, iterations: s.iterations }]),
      ),
    );

    const inputs = Object.entries(run.inputs).map(([k, v]) => `  ${k}: ${v.length > 100 ? `${v.slice(0, 100)}…` : v}`);

    const results = Object.entries(run.steps)
      .filter(([, s]) => s.output || s.error)
      .map(
        ([id, s]) =>
          `${id} (${s.agents.join(", ") || s.status}): ${s.error ?? s.output!.summary.split("\n")[0]!.slice(0, 160)}${s.output?.findings.length ? `  [${s.output.findings.length} findings]` : ""}`,
      );

    return [
      `${run.id} · ${run.status}${run.error ? ` · ${run.error}` : ""}`,
      ...(inputs.length ? ["", "Inputs:", ...inputs] : []),
      "",
      graph,
      ...(results.length ? ["", "Results:", ...results.map((r) => `  ${r}`)] : []),
      ...(run.log.length ? ["", "Log:", ...run.log.slice(-12).map((l) => `  ${l}`)] : []),
    ].join("\n");
  }

  // ── scheduling ──────────────────────────────────────────────────────────

  private note(run: WorkflowRun, message: string): void {
    run.log.push(`${new Date().toTimeString().slice(0, 8)} ${message}`);

    if (run.log.length > 200) {
      run.log.shift();
    }

    this.save(run);
  }

  private save(run: WorkflowRun): void {
    run.updated = Date.now();

    const waiting = Object.values(run.steps).some((s) => s.status === "waiting");

    if (run.status === "running" || run.status === "waiting") {
      run.status = waiting ? "waiting" : "running";
    }

    if (this.persist) {
      try {
        const file = join(this.dir(), `${run.id}.json`);

        writeJson(file, run);
        this.seal(run.id, readText(file) ?? "");
        this.tampered.delete(run.id);
      } catch {
        // a run that cannot be saved still runs; it just cannot be resumed
      }
    }

    this.emit("change", run);
  }

  /**
   * Run files sit in the project, where agents can write; the hash of what MultiFox saved is kept
   * in the MultiFox home, outside the repo (like the project notes' seal).
   */
  private sealFile = () => join(this.host.paths.global.root, "state", "run-seals.json");

  private sealKey = (id: string) => `${projectKey(this.host.paths)}|${id}`;

  private seal(id: string, text: string): void {
    const all = readJson<Record<string, string>>(this.sealFile()) ?? {};

    writeJson(this.sealFile(), { ...all, [this.sealKey(id)]: createHash("sha256").update(text).digest("hex") });
  }

  private sealed(id: string, text: string): boolean {
    const all = readJson<Record<string, string>>(this.sealFile()) ?? {};

    return all[this.sealKey(id)] === createHash("sha256").update(text).digest("hex");
  }

  private ctx(run: WorkflowRun): EvalContext {
    return {
      inputs: run.inputs,
      steps: Object.fromEntries(
        Object.entries(run.steps).map(([id, s]) => [id, { status: s.status, ...(s.output ?? {}) }]),
      ),
    };
  }

  private async drive(run: WorkflowRun): Promise<void> {
    if (this.active.has(run.id)) {
      return;
    }

    this.active.add(run.id);

    const inflight = new Map<string, Promise<void>>();

    try {
      for (;;) {
        if (run.status === "running" || run.status === "waiting") {
          for (const [id, s] of Object.entries(run.steps)) {
            if (s.status !== "pending" || inflight.has(id)) {
              continue;
            }

            const needs = run.def.steps[id]!.needs;

            if (!needs.every((n) => FINISHED.includes(run.steps[n]!.status))) {
              continue;
            }

            s.status = "running";

            inflight.set(
              id,
              this.exec(run, id).finally(() => inflight.delete(id)),
            );
          }

          this.save(run);
        }

        if (!inflight.size) {
          break;
        }

        // After a failure no new steps start, but the ones already running finish.
        await Promise.race(inflight.values());
      }
    } catch (e) {
      run.status = "failed";
      run.error  = (e as Error).message;
    } finally {
      this.active.delete(run.id);
      this.aborts.delete(run.id);
    }

    const failed = Object.entries(run.steps).filter(([, s]) => s.status === "failed");

    if (run.status === "running" || run.status === "waiting") {
      run.status = failed.length ? "failed" : "done";
    }

    if (run.status === "failed" && !run.error) {
      run.error = `step ${failed.map(([id]) => id).join(", ") || "?"} failed`;
    }

    this.note(
      run,
      run.status === "done"
        ? "finished"
        : run.status === "failed"
          ? `failed: ${run.error ?? "a step failed"}`
          : run.status,
    );

    this.host.notify(
      run.status === "done"
        ? `Workflow ${run.id} finished`
        : `Workflow ${run.id} ${run.status}${run.error ? `: ${run.error}` : ""}`,
    );

    this.emit("done", run);
  }

  private async exec(run: WorkflowRun, id: string): Promise<void> {
    const step = run.def.steps[id]!;
    const s    = run.steps[id]!;

    try {
      if (step.if && !evalCondition(step.if, this.ctx(run))) {
        s.status = "skipped";
        s.output = undefined;
        this.note(run, `${id}: skipped (condition not met)`);

        return;
      }

      s.iterations += 1;
      s.started  = Date.now();
      s.finished = undefined;
      s.error    = undefined;
      this.note(run, `${id}: started${s.iterations > 1 ? ` (run ${s.iterations})` : ""}`);

      const output = stepKind(step) === "gate" ? await this.gate(run, id, step) : await this.work(run, id, step);

      if (run.status === "cancelled") {
        return;
      }

      s.output   = output;
      s.finished = Date.now();

      if (output.status === "failed") {
        s.status   = "failed";
        s.error    = output.summary.split("\n")[0]!.slice(0, 200) || "failed";
        run.status = "failed";
        this.note(run, `${id}: failed - ${s.error}`);

        return;
      }

      s.status = "done";
      this.note(run, `${id}: done`);
      this.loopBack(run, id, step);
    } catch (e) {
      if (run.status === "cancelled") {
        return;
      }

      s.status   = "failed";
      s.error    = (e as Error).message;
      s.finished = Date.now();
      run.status = "failed";
      this.note(run, `${id}: failed - ${s.error}`);
    }
  }

  /** Reset the steps from `back_to` through `id` so they run again, up to loop.max times. */
  private loopBack(run: WorkflowRun, id: string, step: StepDef): void {
    if (!step.loop) {
      return;
    }

    const used = run.loops[id] ?? 0;

    if (used >= step.loop.max) {
      this.note(run, `${id}: loop limit (${step.loop.max}) reached, moving on`);

      return;
    }

    run.loops[id] = used + 1;

    const from = step.loop.back_to;

    const between = new Set([
      id,
      ...[...ancestors(run.def, id)].filter((a) => a === from || ancestors(run.def, a).has(from)),
    ]);

    for (const b of between) {
      run.steps[b]!.status = "pending";
      run.steps[b]!.output = undefined;
    }

    this.note(run, `${id}: loop ${used + 1}/${step.loop.max}, back to ${from}`);
  }

  private async gate(run: WorkflowRun, id: string, step: StepDef): Promise<StepOutput> {
    const s = run.steps[id]!;

    s.status = "waiting";

    const message = step.message ? render(step.message, this.ctx(run)) : "";

    this.note(run, `${id}: waiting for approval${message ? ` - ${message}` : ""}`);

    this.host.notify(
      `Workflow ${run.id} needs you at '${id}'${message ? `: ${message}` : ""}. /workflow approve ${run.id}`,
    );

    const ok = await new Promise<boolean>((resolve) => this.gates.set(`${run.id}:${id}`, resolve));

    this.gates.delete(`${run.id}:${id}`);
    s.status = "running";

    return ok
      ? { status: "ok", summary: "approved", findings: [], artifacts: [] }
      : {
          status:    "failed",
          summary:   run.status === "cancelled" ? "cancelled" : "rejected",
          findings:  [],
          artifacts: [],
        };
  }

  private async work(run: WorkflowRun, id: string, step: StepDef): Promise<StepOutput> {
    const ctx = this.ctx(run);
    const s   = run.steps[id]!;

    if (step.run) {
      let line: { command: string; env: Record<string, string> };
      let host: ToolHost;

      // Taken first: the run can be cancelled while the sandbox starts.
      const { signal } = this.abortFor(run.id);

      try {
        host = this.host.toolHost ? await this.host.toolHost() : localToolHost;
      } catch (e) {
        return { status: "failed", summary: (e as Error).message, findings: [], artifacts: [] };
      }

      if (signal.aborted) {
        return { status: "failed", summary: "cancelled", findings: [], artifacts: [] };
      }

      const shell = host.shellFor(undefined, "step");

      try {
        line = renderShell(step.run, ctx, shell);
      } catch (e) {
        return { status: "failed", summary: (e as Error).message, findings: [], artifacts: [] };
      }

      return runShell(host, line.command, this.host.cwd, shell, this.host.bash, line.env, signal);
    }

    const before = step.needs.map((n) => [n, run.steps[n]!.output] as const).filter(([, o]) => o && o.summary);

    const context = before.length
      ? `Results of the earlier steps:\n${before.map(([n, o]) => `- ${n}: ${o!.summary}${o!.findings.length ? `\n  findings: ${JSON.stringify(o!.findings).slice(0, 1200)}` : ""}`).join("\n")}`
      : "";

    const inputs = Object.entries(run.inputs)
      .map(([k, v]) => `${k}: ${v}`)
      .join("\n");

    const build = (own: string | undefined) =>
      [
        `You are one step ('${id}') of the workflow '${run.workflow}'.`,
        inputs ? `Workflow inputs:\n${inputs}` : "",
        context,
        own ? render(own, ctx) : "Do your usual job on the work described above.",
        "",
        OUTPUT_INSTRUCTIONS,
      ]
        .filter((p) => p !== "")
        .join("\n\n");

    const group           = `wf:${run.workflow}`;
    const calls           = step.parallel ?? [{ agent: step.agent!, mode: step.mode, prompt: step.prompt }];
    const names: string[] = [];

    const results = await Promise.all(
      calls.map(async (c, i) => {
        const r = await this.host.runAgent({
          agent:       c.agent,
          mode:        c.mode,
          prompt:      build(c.prompt ?? step.prompt),
          label:       `${run.workflow}/${id}${calls.length > 1 ? `#${i + 1}` : ""}`,
          permissions: run.def.permissions,
          group,
        });

        names.push(r.agent);
        s.agents = [...names];
        this.save(run);

        return parseOutput(r.text);
      }),
    );

    return results.length === 1 ? results[0]! : merge(results);
  }
}
