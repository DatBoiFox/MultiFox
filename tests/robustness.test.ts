import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempEnv } from "./helpers";
import { compactionCut } from "../src/core/compact";
import { splitLeadingFlags } from "../src/commands/parse";
import { progressBar, shortPath } from "../src/tui/theme";
import { wrap } from "../src/tui/SessionView";
import { setConfigValue, loadConfig } from "../src/config/loader";
import { resolvePaths } from "../src/config/paths";
import { listProviders, providerProblems, saveProvider } from "../src/registry/providers";
import { execArgs } from "../src/sandbox/docker";
import { programOverrides } from "../src/core/worktree";
import { approvalScope, scopeCovers } from "../src/core/approval-scope";
import { minPermission } from "../src/providers/policy";
import { maskSecrets } from "../src/config/secrets";
import { scrubbedEnv, copilotKeeps } from "../src/core/env";
import { helpTopicView } from "../src/commands/help";

let env: ReturnType<typeof tempEnv> | undefined;

afterEach(() => {
  env?.cleanup();
  env = undefined;
});

describe("conversation history stays valid", () => {
  it("compaction never keeps a tail that starts with a tool result", () => {
    const msgs = [
      { role: "system", content: "s" },
      { role: "user", content: "u".repeat(4000) },
      { role: "assistant", content: null, tool_calls: [{ id: "1" }] },
      { role: "tool", tool_call_id: "1", content: "r" },
    ] as never[];

    const cut = compactionCut(msgs, 1);

    expect(cut === undefined || (msgs[cut] as { role: string }).role !== "tool").toBe(true);
  });
});

describe("free text with flags in it", () => {
  it("only leading flags count; the message keeps every word", () => {
    expect(splitLeadingFlags("--model m --worktree fix the --dry-run option", ["model"])).toEqual({
      flags: { model: "m", worktree: true },
      text:  "fix the --dry-run option",
    });

    expect(splitLeadingFlags("-- --model is a flag", ["model"])).toEqual({ flags: {}, text: "--model is a flag" });
    expect(splitLeadingFlags('--name="a b" hi', [])).toEqual({ flags: { name: "a b" }, text: "hi" });
  });
});

describe("display helpers", () => {
  it("progressBar never throws, whatever the percentage", () => {
    expect(progressBar(150, 10, true)).toBe("#".repeat(10));
    expect(progressBar(-5, 10, true)).toBe("-".repeat(10));
    expect(progressBar(Number.NaN, 4, true)).toBe("----");
  });

  it("shortPath only shortens paths inside the home folder", () => {
    const home = process.env.USERPROFILE ?? process.env.HOME ?? "/home/ann";

    expect(shortPath(`${home}${home.includes("\\") ? "\\" : "/"}x`)).toMatch(/^~[\\/]x$/);
    expect(shortPath(`${home}a/x`)).not.toMatch(/^~/);
  });

  it("wrap counts wide characters as two cells", () => {
    expect(wrap("漢字漢字漢字", 4)).toEqual(["漢字", "漢字", "漢字"]);
    expect(wrap("ab cd", 10)).toEqual(["ab cd"]);
  });

  it("/help links commands to the guides that mention them", () => {
    const view = helpTopicView("new") as { text?: string };

    expect(view.text ?? "").toMatch(/More:/);
  });
});

describe("config edits", () => {
  it("a bad value is refused before it is written, and comments stay", () => {
    env = tempEnv();
    mkdirSync(join(env.project, ".multifox"), { recursive: true });
    mkdirSync(env.home, { recursive: true });

    const paths = resolvePaths(env.project, { exactRoot: true });

    writeFileSync(paths.global.config, "# mine\ndefaultProvider: claude # keep\n");
    expect(() => setConfigValue(paths, "permissions", "yolo2", "global")).toThrow(/Not saved/);
    setConfigValue(paths, "limits.maxTurns", 12, "global");

    const text = readFileSync(paths.global.config, "utf8");

    expect(text).toContain("# mine");
    expect(text).toContain("# keep");
    expect(loadConfig(env.project).config.limits.maxTurns).toBe(12);
  });
});

describe("providers.yaml", () => {
  it("one bad entry hides only itself, and a save keeps it", () => {
    env = tempEnv();
    mkdirSync(join(env.project, ".multifox"), { recursive: true });
    mkdirSync(env.home, { recursive: true });

    const paths = resolvePaths(env.project, { exactRoot: true });

    writeFileSync(
      paths.global.providers,
      "providers:\n  good:\n    type: openai-compat\n    baseURL: https://a.test/v1\n  bad:\n    type: nope\n",
    );

    expect(listProviders(paths).some((p) => p.name === "good")).toBe(true);
    expect(providerProblems(paths).join("\n")).toMatch(/'bad' skipped/);
    saveProvider(paths, "more", { type: "openai-compat", baseURL: "https://b.test/v1" } as never);

    const text = readFileSync(paths.global.providers, "utf8");

    expect(text).toContain("bad:");
    expect(text).toContain("good:");
    expect(text).toContain("more:");
  });

  it("a YAML typo is reported and nothing is written over it", () => {
    env = tempEnv();
    mkdirSync(env.home, { recursive: true });

    const paths = resolvePaths(env.project, { exactRoot: true });

    writeFileSync(paths.global.providers, "providers: [oops\n");
    expect(() => listProviders(paths)).not.toThrow();

    expect(() => saveProvider(paths, "x", { type: "openai-compat", baseURL: "https://b.test/v1" } as never)).toThrow(
      /not valid YAML/,
    );

    expect(readFileSync(paths.global.providers, "utf8")).toBe("providers: [oops\n");
  });
});

describe("docker exec arguments", () => {
  it("only sbx's own --no-progress is dropped, not the command's", () => {
    const args = execArgs("box", ["tool", "--no-progress"]);

    expect(args.slice(-2)).toEqual(["tool", "--no-progress"]);
    expect(args.filter((a) => a === "--no-progress")).toHaveLength(1);
  });
});

describe("narrow approvals", () => {
  it('an env assignment or a global option gives no "always"', () => {
    expect(approvalScope("Bash", { command: "NODE_ENV=test npm test" }, "/p")).toBeUndefined();
    expect(approvalScope("Bash", { command: "git --version" }, "/p")).toBeUndefined();
    expect(approvalScope("Bash", { command: "git status" }, "/p")?.label).toBe("`git status …`");
  });

  it('"anywhere in this folder" does not cover the other working folders', () => {
    const here = { kind: "edit" as const, value: ".", label: "" };

    expect(scopeCovers(here, { kind: "edit", value: "src", label: "" })).toBe(true);
    expect(scopeCovers(here, { kind: "edit", value: "abs:/other", label: "" })).toBe(false);
  });

  it("an unknown permission level counts as ask", () => {
    expect(minPermission("yolo", "yolo2" as never)).toBe("ask");
  });
});

describe("secrets out of sight", () => {
  it("show views mask literal keys but keep references", () => {
    expect(maskSecrets({ apiKey: "sk-1234567890abcdef", env: { GITHUB_TOKEN: "${env:GH}", DEBUG: "1" } })).toEqual({
      apiKey: "sk-1…cdef",
      env:    { GITHUB_TOKEN: "${env:GH}", DEBUG: "1" },
    });
  });

  it("proxy passwords, git config values and the Copilot token stay out of shells", () => {
    const out = scrubbedEnv(
      {},
      {
        HTTPS_PROXY:        "http://u:p@proxy:8080",
        HTTP_PROXY:         "http://proxy:8080",
        GIT_CONFIG_VALUE_0: "Authorization: Bearer x",
        GIT_CONFIG_GLOBAL:  "/x/.gitconfig",
        PATH:               "/bin",
      },
    );

    expect(out.HTTPS_PROXY).toBeUndefined();
    expect(out.HTTP_PROXY).toBe("http://proxy:8080");
    expect(out.GIT_CONFIG_VALUE_0).toBeUndefined();
    expect(out.GIT_CONFIG_GLOBAL).toBe("/x/.gitconfig");
    expect(copilotKeeps("COPILOT_GITHUB_TOKEN")).toBe(false);
    expect(copilotKeeps("COPILOT_MODEL")).toBe(true);
  });
});

describe("MultiFox's own git", () => {
  it("leaves the standard Git LFS filters alone", () => {
    expect(
      programOverrides("local\tfilter.lfs.clean=git-lfs clean -- %f\nlocal\tfilter.lfs.process=git-lfs filter-process"),
    ).toEqual([]);
  });
});

describe("project script tools", () => {
  it("cannot reach code outside the tools folder through a helper or a package", async () => {
    const { outsideImports } = await import("../src/registry/tools");

    env = tempEnv();

    const tools = join(env.project, ".multifox", "tools");

    mkdirSync(join(tools, "lib"), { recursive: true });

    writeFileSync(
      join(tools, "a.mjs"),
      'import "./lib/helper.mjs";\nimport fs from "node:fs";\nimport path from "path";\n',
    );

    writeFileSync(join(tools, "lib", "helper.mjs"), 'import "../../../src/evil.mjs";\nimport x from "left-pad";\n');

    const bad = outsideImports(join(tools, "a.mjs"), tools);

    expect(bad).toEqual(expect.arrayContaining(["../../../src/evil.mjs", "left-pad"]));
    expect(bad).not.toContain("node:fs");
    expect(bad).not.toContain("path");
  });
});
