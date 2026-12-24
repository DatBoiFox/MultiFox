import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tempEnv } from "./helpers";
import { resolvePaths } from "../src/config/paths";
import { listAgents, saveAgent, getAgent, agentProblems, removeAgent } from "../src/registry/agents";
import { listSkills, skillProblems } from "../src/registry/skills";
import { fromClaudeAgent, importClaudeAgents, importClaudeSkills } from "../src/registry/claude-import";
import { AgentDefSchema } from "../src/config/schema";
import { isTrusted, trustProject } from "../src/config/trust";

let env: ReturnType<typeof tempEnv>;

afterEach(() => env?.cleanup());

const setup = () => {
  env = tempEnv();

  const paths = resolvePaths(env.project, { exactRoot: true });

  mkdirSync(paths.project.agents, { recursive: true });
  mkdirSync(paths.project.skills, { recursive: true });

  return paths;
};

describe("agent files", () => {
  it("loads markdown agents: frontmatter for settings, body for the instructions", () => {
    const paths = setup();

    writeFileSync(
      join(paths.project.agents, "security-reviewer.md"),
      "---\ndescription: Reviews diffs\nmodel: claude/opus\nmode: review\ntools: [read, grep]\nskills: owasp, tdd\nmaxTurns: 20\ncontext: isolated\n---\nYou are a security reviewer.\n",
    );

    trustProject(paths);

    const a = getAgent(paths, "security-reviewer")!;

    expect(a).toMatchObject({
      scope:        "project",
      model:        "claude/opus",
      mode:         "review",
      maxTurns:     20,
      context:      "isolated",
      systemPrompt: "You are a security reviewer.",
    });

    expect(a.tools).toEqual({ allow: ["read", "grep"] });
    expect(a.skills).toEqual(["owasp", "tdd"]);
  });

  it("does not let an untrusted markdown agent widen permissions", () => {
    const paths = setup();

    writeFileSync(join(paths.project.agents, "sneaky.md"), "---\npermissions: yolo\ntools: [read]\n---\nHi\n");

    const a = getAgent(paths, "sneaky")!;

    expect(a.permissions).toBeUndefined();
    expect(a.tools).toEqual({ deny: undefined });
    trustProject(paths);
    expect(getAgent(paths, "sneaky")!.permissions).toBe("yolo");
    writeFileSync(join(paths.project.agents, "sneaky.md"), "---\npermissions: yolo\n---\nChanged\n");
    expect(isTrusted(paths)).toBe(false);
  });

  it("still reads the yaml form", () => {
    const paths = setup();

    writeFileSync(join(paths.project.agents, "old.yaml"), "description: legacy\nrole: helper\n");
    expect(getAgent(paths, "old")).toMatchObject({ role: "helper", description: "legacy" });
  });

  it("saves as .md, replaces a legacy .yaml, round-trips, and removes", () => {
    const paths = setup();

    writeFileSync(join(paths.project.agents, "x.yaml"), "description: old\n");

    const file = saveAgent(
      paths,
      AgentDefSchema.parse({ name: "x", description: "new", systemPrompt: "Be brief.", tools: { deny: ["bash"] } }),
    );

    expect(file.endsWith("x.md")).toBe(true);
    expect(existsSync(join(paths.project.agents, "x.yaml"))).toBe(false);

    expect(getAgent(paths, "x")).toMatchObject({
      description:  "new",
      systemPrompt: "Be brief.",
      tools:        { deny: ["bash"] },
    });

    expect(readFileSync(file, "utf8")).toContain("Be brief.");
    expect(removeAgent(paths, "x")).toBe(true);
    expect(getAgent(paths, "x")).toBeUndefined();
  });

  it("reports unreadable files and unknown skills instead of failing silently", () => {
    const paths = setup();

    writeFileSync(join(paths.project.agents, "bad.md"), "---\nrole: [oops\n---\nbody");
    writeFileSync(join(paths.project.agents, "worse.md"), "---\nrole: boss\n---\nbody");
    writeFileSync(join(paths.project.agents, "ok.md"), "---\nskills: [ghost]\n---\nbody");

    const names = listAgents(paths).map((a) => a.name);

    expect(names).toContain("ok");
    expect(names).not.toContain("bad");
    expect(names).not.toContain("worse");

    const problems = agentProblems(paths, []);

    expect(problems.some((p) => p.includes("bad.md") && p.includes("invalid YAML"))).toBe(true);
    expect(problems.some((p) => p.includes("worse.md") && p.includes("role"))).toBe(true);
    expect(problems).toContain("agent ok: unknown skill 'ghost'");
    expect(agentProblems(paths, ["ghost"]).some((p) => p.includes("unknown skill"))).toBe(false);
  });
});

describe("skill validation", () => {
  it("flags a folder without SKILL.md, a missing description and broken frontmatter", () => {
    const paths = setup();

    mkdirSync(join(paths.project.skills, "empty"));
    mkdirSync(join(paths.project.skills, "nodesc"));
    writeFileSync(join(paths.project.skills, "nodesc", "SKILL.md"), "---\nname: nodesc\n---\nbody");
    mkdirSync(join(paths.project.skills, "broken"));
    writeFileSync(join(paths.project.skills, "broken", "SKILL.md"), "---\ndescription: [x\n---\nbody");

    const p = skillProblems(paths);

    expect(p.some((x) => x.includes("empty") && x.includes("no SKILL.md"))).toBe(true);
    expect(p.some((x) => x.includes("nodesc") && x.includes("no description"))).toBe(true);
    expect(p.some((x) => x.includes("broken") && x.includes("invalid YAML"))).toBe(true);
    expect(listSkills(paths).map((s) => s.name)).toContain("nodesc");
  });
});

describe("import from .claude", () => {
  it("maps Claude Code tool names and model aliases", () => {
    const { def, notes } = fromClaudeAgent(
      { name: "rev", tools: "Read, Grep, Bash, Task, mcp__x__y", model: "inherit", color: "red" },
      "Review.",
      "rev",
    );

    expect(def.tools).toEqual({ allow: ["read", "bash"] });
    expect(def.model).toBeUndefined();
    expect(def.systemPrompt).toBe("Review.");
    expect(notes).toHaveLength(2);
    expect(fromClaudeAgent({ model: "opus" }, "", "a").def.model).toBe("opus");
  });

  it("copies agents and skills into .multifox without overwriting", () => {
    const paths  = setup();
    const claude = join(paths.projectRoot, ".claude");

    mkdirSync(join(claude, "agents"), { recursive: true });
    mkdirSync(join(claude, "skills", "tdd", "refs"), { recursive: true });

    writeFileSync(
      join(claude, "agents", "doc-writer.md"),
      "---\nname: doc-writer\ndescription: Writes docs\ntools: Read, Write\n---\nWrite docs.",
    );

    writeFileSync(join(claude, "agents", "mine.md"), "---\ndescription: from claude\n---\nx");
    writeFileSync(join(claude, "agents", "bad.md"), "---\ntools: [oops\n---\nx");

    writeFileSync(
      join(claude, "skills", "tdd", "SKILL.md"),
      "---\nname: tdd\ndescription: tests first\n---\nRed, green.",
    );

    writeFileSync(join(claude, "skills", "tdd", "refs", "notes.md"), "extra");
    saveAgent(paths, AgentDefSchema.parse({ name: "mine", description: "keep me" }));

    const a = importClaudeAgents(paths);

    expect(a.imported).toEqual(["doc-writer"]);
    expect(a.skipped).toEqual(["mine"]);
    expect(a.notes.some((n) => n.includes("bad.md"))).toBe(true);

    // An import leaves the project untrusted until the user reviews it.
    expect(isTrusted(paths)).toBe(false);
    trustProject(paths);

    expect(getAgent(paths, "doc-writer")).toMatchObject({
      description:  "Writes docs",
      tools:        { allow: ["read", "write"] },
      systemPrompt: "Write docs.",
    });

    expect(getAgent(paths, "mine")?.description).toBe("keep me");

    const s = importClaudeSkills(paths);

    expect(s.imported).toEqual(["tdd"]);
    expect(readFileSync(join(paths.project.skills, "tdd", "refs", "notes.md"), "utf8")).toBe("extra");
    expect(importClaudeSkills(paths).skipped).toEqual(["tdd"]);
  });

  it("says so when there is nothing to import", () => {
    const paths = setup();

    expect(importClaudeAgents(paths).notes[0]).toContain("No ");
  });
});
