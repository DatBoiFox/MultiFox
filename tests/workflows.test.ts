import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempEnv } from "./helpers";
import { resolvePaths } from "../src/config/paths";
import { trustProject } from "../src/config/trust";
import { WorkflowEngine, parseOutput, type WorkflowHost, type WorkflowRun } from "../src/core/workflow-engine";
import {
  evalCondition,
  getWorkflow,
  listWorkflows,
  parseWorkflow,
  render,
  renderGraph,
  saveWorkflow,
  shellSafe,
} from "../src/registry/workflows";
import { draftWorkflow, shellLines } from "../src/commands/workflows";

let env: ReturnType<typeof tempEnv> | undefined;

afterEach(() => {
  env?.cleanup();
  env = undefined;
});

const json = (o: unknown) => `done\n\`\`\`json\n${JSON.stringify(o)}\n\`\`\``;

const PIPELINE = `
name: pipeline
inputs: { task: string }
steps:
  implement:
    agent: coder
    prompt: "do {{inputs.task}}"
  review:
    needs: [implement]
    parallel:
      - { agent: sec }
      - { agent: quality }
  fix:
    needs: [review]
    if: "{{ steps.review.findings.count > 0 }}"
    agent: coder
    loop: { back_to: review, max: 3 }
  approve:
    needs: [fix]
    gate: human
  ship:
    needs: [approve]
    run: "echo shipped {{inputs.task}}"
`;

function setup(
  reply: (req: { agent: string; prompt: string; label: string }) => string,
  files: Record<string, string> = { "pipeline.yaml": PIPELINE },
) {
  env = tempEnv();
  mkdirSync(join(env.project, ".multifox", "workflows"), { recursive: true });

  for (const [f, text] of Object.entries(files)) {
    writeFileSync(join(env.project, ".multifox", "workflows", f), text);
  }

  const paths = resolvePaths(env.project, { exactRoot: true });

  trustProject(paths);

  const calls: Array<{ agent: string; prompt: string; label: string }> = [];
  const notes: string[] = [];

  const host: WorkflowHost = {
    paths,
    cwd:      env.project,
    notify:   (m) => notes.push(m),
    hasAgent: () => true,
    hasMode:  () => true,
    async runAgent(req) {
      calls.push(req);
      await new Promise((r) => setTimeout(r, 5));

      return { text: reply(req), agent: req.agent };
    },
    async stopAgents() {},
  };

  return { engine: new WorkflowEngine(host), paths, calls, notes };
}

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;

  while (!cond() && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 10));
  }

  if (!cond()) {
    throw new Error("timed out");
  }
};

const finished = (run: WorkflowRun) =>
  until(() => run.status === "done" || run.status === "failed" || run.status === "cancelled");

describe("workflow definitions", () => {
  it("parses and validates", () => {
    expect(parseWorkflow(PIPELINE, "x").error).toBeUndefined();

    expect(parseWorkflow("steps:\n  a: { agent: x, needs: [b] }\n  b: { agent: y, needs: [a] }\n", "x").error).toMatch(
      /cycle/,
    );

    expect(parseWorkflow("steps:\n  a: { agent: x, needs: [nope] }\n", "x").error).toMatch(/unknown step 'nope'/);
    expect(parseWorkflow("steps:\n  a: { agent: x, run: ls }\n", "x").error).toMatch(/exactly one/);

    expect(
      parseWorkflow("steps:\n  a: { agent: x }\n  b: { agent: y, loop: { back_to: a, max: 2 } }\n", "x").error,
    ).toMatch(/must be this step or one it depends on/);

    expect(parseWorkflow("steps:\n  a: { agent: x, loop: { back_to: a, max: 99 } }\n", "x").error).toMatch(/max/);
  });

  it("saves, lists and ignores untrusted project workflows", () => {
    env = tempEnv();

    const paths   = resolvePaths(env.project, { exactRoot: true });
    const { def } = parseWorkflow(PIPELINE, "pipeline");

    saveWorkflow(paths, def!, "project");
    expect(getWorkflow(paths, "pipeline")?.problem).toBeUndefined();
    writeFileSync(join(paths.project.workflows, "pipeline.yaml"), PIPELINE + "\n# edited outside\n");
    paths.trusted = undefined; // loadConfig refreshes this on a reload
    expect(getWorkflow(paths, "pipeline")?.problem).toMatch(/not trusted/);
    expect(listWorkflows(paths)).toHaveLength(1);
  });

  it("evaluates conditions and templates", () => {
    const ctx = { inputs: { task: "x" }, steps: { review: { findings: [1, 2], summary: "s", status: "done" } } };

    expect(evalCondition("{{ steps.review.findings.count > 0 }}", ctx)).toBe(true);
    expect(evalCondition("steps.review.findings.count == 2", ctx)).toBe(true);
    expect(evalCondition("steps.review.findings.count < 2", ctx)).toBe(false);
    expect(evalCondition("steps.nope.findings.count > 0", ctx)).toBe(false);
    expect(evalCondition("!steps.nope.x", ctx)).toBe(true);
    expect(render("{{inputs.task}}-{{steps.review.summary}}-{{steps.zzz.q}}", ctx)).toBe("x-s-");
    expect(shellSafe("a'; rm -rf $HOME `x`")).toBe("a rm -rf HOME x");
  });

  it("draws the graph", () => {
    const { def } = parseWorkflow(PIPELINE, "pipeline");
    const g       = renderGraph(def!, { implement: { status: "done" }, review: { status: "running", iterations: 2 } });

    expect(g).toContain("✔ implement");
    expect(g).toContain("● review");
    expect(g).toContain("(run 2)");
    expect(g).toContain("↺ back to review, max 3×");
  });

  it("reads structured results", () => {
    const o = parseOutput(json({ status: "ok", summary: "fine", findings: [{ message: "a" }], artifacts: ["f.ts"] }));

    expect(o).toMatchObject({ status: "ok", summary: "fine", artifacts: ["f.ts"] });
    expect(o.findings).toHaveLength(1);
    expect(parseOutput("just words").summary).toBe("just words");
    expect(parseOutput(json({ status: "failed", summary: "no" })).status).toBe("failed");
  });
});

describe("workflow engine", () => {
  it("runs steps in order, fans out, loops fixes up to the limit and waits at the gate", async () => {
    let reviews = 0;

    const { engine, calls } = setup((r) => {
      if (r.label.includes("/review")) {
        reviews += 1;

        // only the very first review finds something
        return json({
          status:   "ok",
          summary:  `review ${reviews}`,
          findings: reviews === 1 ? [{ message: "bug" }] : [],
        });
      }

      return json({ status: "ok", summary: `${r.agent} done`, findings: [] });
    });

    const run = engine.start("pipeline", { task: "add login" });

    await until(() => run.status === "waiting");

    // implement once, review x2 per round, fix once per round that found something
    expect(calls.filter((c) => c.label.endsWith("/implement"))).toHaveLength(1);
    expect(calls.filter((c) => c.label.includes("/review"))).toHaveLength(4);
    expect(calls.filter((c) => c.label.endsWith("/fix"))).toHaveLength(1);
    expect(run.steps.fix!.status).toBe("skipped");
    expect(run.loops.fix).toBe(1);
    expect(run.steps.approve!.status).toBe("waiting");
    expect(run.steps.ship!.status).toBe("pending");

    // the next step sees a summary of the earlier one, not a transcript
    expect(calls[0]!.prompt).toContain("do add login");
    expect(calls.find((c) => c.label.endsWith("/fix"))!.prompt).toContain("review 1");
    engine.approve(run.id);
    await finished(run);
    expect(run.status).toBe("done");

    // The value reaches the shell as data (an env var on sh; quoted inline on cmd.exe, which echoes the quotes).
    expect(run.steps.ship!.output!.summary).toMatch(/shipped "?add login"?/);
  });

  it("stops looping at max and moves on", async () => {
    const { engine, calls } = setup(
      (r) => json({ status: "ok", summary: "x", findings: r.label.includes("/review") ? [{ message: "always" }] : [] }),
      {
        "p.yaml":
          "steps:\n  review: { agent: a }\n  fix: { needs: [review], agent: b, if: '{{ steps.review.findings.count > 0 }}', loop: { back_to: review, max: 2 } }\n",
      },
    );

    const run = engine.start("p", {});

    await finished(run);
    expect(run.status).toBe("done");
    expect(calls.filter((c) => c.label.endsWith("/fix"))).toHaveLength(3);
    expect(run.loops.fix).toBe(2);
    expect(run.log.join("\n")).toContain("loop limit (2) reached");
  });

  it("fails the run when a step fails and can resume it", async () => {
    let broken = true;

    const { engine, paths } = setup(
      (r) =>
        r.label.endsWith("/b") && broken
          ? json({ status: "failed", summary: "boom" })
          : json({ status: "ok", summary: "fine" }),
      { "p.yaml": "steps:\n  a: { agent: x }\n  b: { needs: [a], agent: y }\n  c: { needs: [b], agent: z }\n" },
    );

    const run = engine.start("p", {});

    await finished(run);
    expect(run.status).toBe("failed");
    expect(run.steps.a!.status).toBe("done");
    expect(run.steps.b!.status).toBe("failed");
    expect(run.steps.c!.status).toBe("pending");
    broken = false;
    engine.resume(run.id);
    await until(() => run.status === "done");
    expect(run.steps.a!.iterations).toBe(1);

    // a second engine (a new session) finds the saved run
    const again = new WorkflowEngine({
      paths,
      cwd: "",
      notify() {},
      hasAgent: () => true,
      hasMode:  () => true,
      runAgent: async () => ({ text: "", agent: "" }),
    });

    expect(again.list().map((r) => r.id)).toContain(run.id);
  });

  it("rejecting a gate fails the run, cancel stops it", async () => {
    const { engine } = setup(() => json({ status: "ok", summary: "ok" }), {
      "g.yaml":
        "steps:\n  a: { agent: x }\n  ok: { needs: [a], gate: human, message: 'ship {{steps.a.summary}}?' }\n  z: { needs: [ok], agent: y }\n",
    });

    const run = engine.start("g", {});

    await until(() => run.status === "waiting");
    expect(engine.waiting()).toHaveLength(1);
    engine.reject(run.id);
    await finished(run);
    expect(run.status).toBe("failed");
    expect(run.steps.z!.status).toBe("pending");

    const second = engine.start("g", {});

    await until(() => second.status === "waiting");
    await engine.cancel(second.id);
    await until(() => !engine.isActive(second.id));
    expect(second.status).toBe("cancelled");
  });

  it("refuses to start with missing inputs or unknown agents", () => {
    const { engine } = setup(() => "", {
      "i.yaml": "inputs: { task: string }\nsteps:\n  a: { agent: x, prompt: '{{inputs.task}}' }\n",
    });

    expect(() => engine.start("i", {})).toThrow(/missing input 'task'/);
    expect(() => engine.start("nope", {})).toThrow(/No workflow/);
  });
});

describe("drafting", () => {
  it("accepts a valid draft, drops permissions and flags unknown agents", async () => {
    env = tempEnv();

    const paths = resolvePaths(env.project, { exactRoot: true });

    const draft = await draftWorkflow(
      async () => "```yaml\npermissions: yolo\nsteps:\n  a: { agent: ghost }\n  b: { needs: [a], run: ls }\n```",
      paths,
      "d",
      "do things",
    );

    expect(draft.def.name).toBe("d");
    expect(draft.def.permissions).toBeUndefined();
    expect(draft.notes.join("\n")).toMatch(/do not exist yet: ghost/);
    expect(draft.notes.join("\n")).toMatch(/shell commands/);

    await expect(draftWorkflow(async () => "steps:\n  a: { needs: [a] }", paths, "d", "x")).rejects.toThrow(
      /not a valid workflow/,
    );
  });
});

describe("with real agents", () => {
  it("runs a workflow through the manager on the mock provider", async () => {
    process.env.MULTIFOX_MOCK_SPEED = "5";
    env = tempEnv();

    const dir = join(env.project, ".multifox");

    mkdirSync(join(dir, "workflows"), { recursive: true });
    mkdirSync(join(dir, "agents"), { recursive: true });
    writeFileSync(join(dir, "agents", "worker.md"), "---\nprovider: mock\n---\nYou work.\n");

    writeFileSync(
      join(dir, "workflows", "w.yaml"),
      "inputs: { task: string }\nsteps:\n  one: { agent: worker, prompt: '{{inputs.task}}' }\n  two: { needs: [one], parallel: [{ agent: worker }, { agent: worker }] }\n",
    );

    const { loadConfig }    = await import("../src/config/loader");
    const { AgentManager }  = await import("../src/core/agent-manager");
    const { config, paths } = loadConfig(env.project, {});

    trustProject(paths);

    const manager = new AgentManager(config, paths, env.project);

    try {
      const run = manager.workflows.start("w", { task: "hello there" });

      await until(() => run.status === "done" || run.status === "failed", 15000);
      expect(run.error).toBeUndefined();
      expect(run.status).toBe("done");
      expect(run.steps.two!.agents).toHaveLength(2);
      expect(run.steps.one!.output!.summary).toContain("hello there");
      expect(manager.list().every((a) => a.group === "wf:w")).toBe(true);
    } finally {
      await manager.shutdown();
    }
  });
});

describe("workflow shell safety", () => {
  it("does not pass API keys and tokens to run steps", async () => {
    process.env.FAKE_API_KEY = "sk-should-not-leak";

    try {
      const cmd        = process.platform === "win32" ? "echo [%FAKE_API_KEY%]" : 'echo "[$FAKE_API_KEY]"';
      const { engine } = setup(() => "", { "leak.yaml": `name: leak\nsteps:\n  s:\n    run: '${cmd}'\n` });
      const run        = engine.start("leak", {});

      await finished(run);
      expect(run.status).toBe("done");
      expect(run.steps.s!.output!.summary).not.toContain("sk-should-not-leak");
    } finally {
      delete process.env.FAKE_API_KEY;
    }
  });

  it("lists shell commands in full for the confirm screen", () => {
    const long  = "echo " + "x".repeat(120);
    const def   = parseWorkflow(`name: l\nsteps:\n  a: { run: "${long}" }\n  b: { agent: x }\n`, "l").def!;
    const lines = shellLines(def).join("\n");

    expect(lines).toContain(long);
    expect(lines).toContain("a:");
    expect(shellLines(parseWorkflow("name: n\nsteps:\n  b: { agent: x }\n", "n").def!)).toEqual([]);
  });
});
