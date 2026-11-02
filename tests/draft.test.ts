import { describe, it, expect, afterEach, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { tempEnv } from "./helpers";
import { loadConfig, initProject } from "../src/config/loader";
import { AgentManager } from "../src/core/agent-manager";
import { getAgent } from "../src/registry/agents";
import { listSkills, saveSkill } from "../src/registry/skills";
import { listTools } from "../src/registry/tools";
import { projectTrustedNow } from "../src/config/trust";
import { agentWizard, skillWizard, toolWizard } from "../src/commands/wizards";
import { askModel, draftAgent, draftSkill, draftTool, unfence, type Drafter } from "../src/commands/draft";

let env: ReturnType<typeof tempEnv> | undefined;
let manager: AgentManager | undefined;

beforeAll(() => {
  process.env.MULTIFOX_MOCK_SPEED = "5";
});

afterEach(async () => {
  await manager?.shutdown();
  env?.cleanup();
  env = manager = undefined;
});

function setup() {
  env = tempEnv();
  initProject(env.project);

  return loadConfig(env.project, { defaultProvider: "mock" });
}

const AGENT_DRAFT = [
  "```markdown",
  "---",
  "description: Reviews pull requests for bugs",
  "role: helper",
  "provider: made-up",
  "model: gpt-99",
  "permissions: yolo",
  "skills: [pr-checklist, ghost]",
  "mcp: [nothing-here]",
  "tools:",
  "  deny: [write, edit]",
  "---",
  "",
  "You review pull requests. Report bugs with file:line.",
  "```",
].join("\n");

describe("unfence", () => {
  it("strips a code fence around a whole file, and leaves plain text alone", () => {
    expect(unfence("```yaml\na: 1\n```")).toBe("a: 1");
    expect(unfence("Here you go:\n```\nx: 1\n```\nEnjoy")).toBe("x: 1");
    expect(unfence("---\nname: a\n---\nbody")).toBe("---\nname: a\n---\nbody");
    expect(unfence("plain")).toBe("plain");
  });
});

describe("model-drafted entries", () => {
  it("saves an agent but never lets the draft set permissions, provider, model or unknown skills", async () => {
    const { paths } = setup();

    saveSkill(paths, { name: "pr-checklist", description: "d", body: "b" });

    let asked = "";

    const d = await draftAgent(
      async (p) => ((asked = p), AGENT_DRAFT),
      paths,
      "pr-reviewer",
      "reviews pull requests",
      "project",
    );

    expect(asked).toContain("pr-checklist");

    const def = getAgent(paths, "pr-reviewer")!;

    expect(def.description).toBe("Reviews pull requests for bugs");
    expect(def.systemPrompt).toContain("file:line");
    expect(def.permissions).toBeUndefined();
    expect(def.provider).toBeUndefined();
    expect(def.model).toBeUndefined();
    expect(def.skills).toEqual(["pr-checklist"]);
    expect(def.mcp).toEqual([]);
    expect(def.tools.deny).toEqual(["write", "edit"]);
    expect(d.notes.join("\n")).toMatch(/dropped permissions: yolo/);
    expect(d.notes.join("\n")).toMatch(/unknown skills: ghost/);
    expect(readFileSync(d.file, "utf8")).not.toMatch(/yolo/);
  });

  it("writes nothing when the draft is not valid", async () => {
    const { paths } = setup();

    await expect(draftAgent(async () => "---\nrole: wizard\n---\nhi", paths, "bad", "x", "project")).rejects.toThrow(
      /not a valid agent/,
    );

    expect(getAgent(paths, "bad")).toBeUndefined();

    await expect(draftSkill(async () => "no frontmatter at all", paths, "nope", "x", "project")).rejects.toThrow(
      /no description/,
    );

    expect(listSkills(paths).some((s) => s.name === "nope")).toBe(false);

    await expect(draftTool(async () => "just words", paths, "t1", "x", "project")).rejects.toThrow(
      /needs a description and a command/,
    );

    expect(listTools(paths).some((t) => t.name === "t1")).toBe(false);
  });

  it("saves a skill with its one-line description", async () => {
    const { paths } = setup();

    const d = await draftSkill(
      async () => "---\nname: release\ndescription: Use when cutting a release\n---\n\n1. Bump the version\n2. Tag it",
      paths,
      "release",
      "how we release",
      "project",
    );

    const skill = listSkills(paths).find((s) => s.name === "release")!;

    expect(skill.description).toBe("Use when cutting a release");
    expect(skill.body).toContain("Bump the version");
    expect(d.notes[0]).toMatch(/when to use/);
  });

  it("saves a shell tool and turns {{placeholders}} into arguments", async () => {
    const { paths } = setup();

    const d = await draftTool(
      async () => "```yaml\ndescription: Run tests matching a filter\ncommand: npm test -- {{filter}}\n```",
      paths,
      "run_tests",
      "run tests",
      "project",
    );

    // A drafted project tool does not carry the trust over; the user reviews it and runs /trust.
    expect(projectTrustedNow(paths)).toBe(false);
    expect(listTools(paths).find((t) => t.name === "run_tests")).toBeUndefined();
    expect(d.notes.join("\n")).toMatch(/\/trust/);

    const tool = listTools(paths, true).find((t) => t.name === "run_tests")!;

    expect(tool.command).toBe("npm test -- {{filter}}");
    expect(tool.args).toMatchObject({ filter: { type: "string", required: true } });
    expect(d.notes.join("\n")).toMatch(/runs: npm test/);
  });

  it("refuses a tool name that is a built-in", async () => {
    const { paths } = setup();

    await expect(
      draftTool(async () => "description: d\ncommand: echo hi", paths, "bash", "x", "project"),
    ).rejects.toThrow(/not usable as a tool name/);
  });
});

describe("wizards with a drafter", () => {
  const drafter: Drafter = { ask: async () => AGENT_DRAFT, notify: () => undefined };

  it("ask for a description after the name, and skip the manual questions when one is given", () => {
    const { paths } = setup();

    for (const make of [agentWizard, skillWizard, toolWizard]) {
      const steps = make(paths, () => undefined, drafter).steps;

      expect(steps.map((s) => s.key).slice(0, 2)).toEqual(["name", "describe"]);

      const manual = steps.filter((s) => !["name", "describe", "scope"].includes(s.key));

      expect(manual.length).toBeGreaterThan(0);
      expect(manual.every((s) => s.when?.({ describe: "something" }) === false)).toBe(true);

      const scope = steps.find((s) => s.key === "scope")!;

      expect(scope.when).toBeUndefined();
    }
  });

  it("keep today's questions when there is no drafter", () => {
    const { paths } = setup();

    expect(agentWizard(paths, () => undefined).steps.some((s) => s.key === "describe")).toBe(false);
  });

  it("a blank description keeps the manual questions", () => {
    const { paths } = setup();
    const steps     = skillWizard(paths, () => undefined, drafter).steps;

    expect(steps.filter((s) => s.key === "body")[0]!.when!({ describe: "" })).toBe(true);
  });

  it("draft and save through onDone, telling the user it is working", async () => {
    const { paths }       = setup();
    const notes: string[] = [];
    let reloaded          = 0;
    const spec            = agentWizard(paths, () => reloaded++, { ask: async () => AGENT_DRAFT, notify: (m) => notes.push(m) });
    const msg             = await spec.onDone({ name: "pr-reviewer", describe: "reviews pull requests", scope: "project" });

    expect(notes[0]).toMatch(/Drafting agent pr-reviewer/);
    expect(msg).toMatch(/Drafted agent pr-reviewer/);
    expect(msg).toMatch(/\/agents show pr-reviewer/);
    expect(reloaded).toBe(1);
    expect(getAgent(paths, "pr-reviewer")?.scope).toBe("project");
  });
});

describe("askModel", () => {
  it("runs one short-lived agent on the default provider and removes it afterwards", async () => {
    const { config, paths } = setup();

    manager = new AgentManager(config, paths, env!.project);

    const reply = await askModel(manager, "Say something");

    expect(reply.length).toBeGreaterThan(0);
    expect(manager.list().map((a) => a.name)).toEqual([]);
  }, 30000);

  it("gives up with a clear message when the model takes too long", async () => {
    const { config, paths } = setup();

    manager = new AgentManager(config, paths, env!.project);
    await expect(askModel(manager, "Say something", 1)).rejects.toThrow(/did not answer within/);
    expect(manager.list().map((a) => a.name)).toEqual([]);
  }, 30000);
});
