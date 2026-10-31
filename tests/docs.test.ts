import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { generateReference } from "../src/docs/reference";
import { answerDocs, docTopics, docsRoot, searchDocs, splitSections } from "../src/docs/search";
import { helpTopics, helpTopicView } from "../src/commands/help";
import { commands } from "../src/commands";
import { listSkills } from "../src/registry/skills";
import { resolvePaths } from "../src/config/paths";
import { createCollabTools } from "../src/core/collab-tools";

const norm = (s: string) => s.replace(/\r/g, "");

describe("generated reference", () => {
  it("is up to date (run `npm run docs`)", () => {
    const root = docsRoot()!;

    for (const [file, text] of Object.entries(generateReference())) {
      const path = join(root, "reference", file);

      expect(existsSync(path), `${file} missing`).toBe(true);
      expect(norm(readFileSync(path, "utf8")), `${file} is stale`).toBe(norm(text));
    }
  });

  it("documents every command and the real defaults", () => {
    const ref = generateReference();

    for (const c of commands) {
      expect(ref["commands.md"]).toContain(`### /${c.name}`);
    }

    expect(ref["config.md"]).toContain("`rail.autoArchiveMinutes` | number | `30`");
    expect(ref["tools.md"]).toContain("`multifox_docs`");
    expect(ref["tools.md"]).toContain("`read_file`");
  });
});

describe("docs search", () => {
  it("splits at headings and keeps code fences whole", () => {
    const s = splitSections("x.md", "# A\nintro\n## B\n```\n# not a heading\n```\ntext");

    expect(s.map((x) => x.title)).toEqual(["A", "A > B"]);
    expect(s[1]!.text).toContain("# not a heading");
  });

  it("answers how to run a security review after coding with the recipe", () => {
    const hits = searchDocs("how do I make a workflow that runs security review after coding?");

    expect(hits[0]!.file).toBe("guides/recipes.md");
    expect(answerDocs("how do I make a workflow that runs security review after coding?")).toContain("delegate_task");
  });

  it("finds modes, commands and config", () => {
    expect(searchDocs("switch mode with shift tab")[0]!.file).toBe("guides/modes.md");
    expect(searchDocs("autoArchiveMinutes")[0]!.file).toBe("reference/config.md");
    expect(searchDocs("zzzz qqqq")).toEqual([]);
  });

  it("every guide link points at a file that exists", () => {
    const root = docsRoot()!;

    for (const { file } of docTopics().filter((d) => d.file.startsWith("guides/"))) {
      const text = readFileSync(join(root, file), "utf8");

      for (const m of text.matchAll(/\]\((?!http)([^)#]+)(#[^)]*)?\)/g)) {
        expect(existsSync(join(root, file, "..", m[1]!)), `${file} -> ${m[1]}`).toBe(true);
      }
    }
  });
});

describe("agent self-knowledge", () => {
  it("the multifox_docs tool searches the docs", async () => {
    const tool = createCollabTools(undefined as never, { spec: { role: "solo" } } as never).find(
      (t) => t.name === "multifox_docs",
    )!;

    expect(await tool.handler({ query: "custom mode editFiles" })).toContain("editFiles");
  });

  it("multifox-guide is built in and a user skill can replace it", () => {
    const paths = resolvePaths(process.cwd());
    const guide = listSkills(paths).find((s) => s.name === "multifox-guide");

    expect(guide?.scope).toBe("builtin");
    expect(guide?.body).toContain("multifox_docs");
    expect(guide?.body).toContain("Modes");
  });
});

describe("/help topics", () => {
  it("completes commands and guides", () => {
    const values = helpTopics().map((t) => t.value);

    expect(values).toEqual(expect.arrayContaining(["modes", "recipes", "model", "commands", "config"]));
  });

  it("shows a command, a guide or search hits", () => {
    const cmd = helpTopicView("/mode");

    expect(cmd).toMatchObject({ kind: "text", title: "/mode" });

    const guide = helpTopicView("modes");

    expect(guide.kind === "text" && guide.text).toContain("Shift+Tab");

    const free = helpTopicView("security review after coding");

    expect(free.kind === "text" && free.text).toContain("recipes.md");
  });
});
