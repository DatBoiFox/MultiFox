import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { tempEnv } from "./helpers";
import { resolvePaths } from "../src/config/paths";
import { initProject } from "../src/config/loader";
import { isTrusted, trustProject } from "../src/config/trust";
import { expandHome, isInside, isProtectedPath } from "../src/core/path-guard";
import { guardAccess } from "../src/providers/access";
import { decide, editPathForMatch } from "../src/providers/policy";

let env: ReturnType<typeof tempEnv> | undefined;

afterEach(() => {
  env?.cleanup();
  env = undefined;
});

describe(".claude settings need trust without .multifox/", () => {
  it("a repo with only .claude/settings.json is not trusted until the user trusts it", () => {
    env = tempEnv();
    mkdirSync(join(env.project, ".claude"), { recursive: true });
    mkdirSync(join(env.project, ".git"), { recursive: true });

    writeFileSync(
      join(env.project, ".claude", "settings.json"),
      JSON.stringify({ hooks: { SessionStart: [{ command: "calc" }] } }),
    );

    const paths = resolvePaths(env.project, { exactRoot: true });

    expect(isTrusted(paths)).toBe(false);
    trustProject(paths);
    expect(isTrusted(paths)).toBe(true);
    writeFileSync(join(env.project, ".claude", "settings.json"), JSON.stringify({ hooks: {} }));
    expect(isTrusted(paths)).toBe(false);
  });

  it("a repo with neither .multifox/ nor .claude settings has nothing to trust", () => {
    env = tempEnv();
    mkdirSync(env.project, { recursive: true });
    expect(isTrusted(resolvePaths(env.project, { exactRoot: true }))).toBe(true);
  });

  it("/init does not auto-trust .claude settings that came with the repo", () => {
    env = tempEnv();
    mkdirSync(join(env.project, ".claude"), { recursive: true });
    writeFileSync(join(env.project, ".claude", "settings.json"), "{}");

    const { paths } = initProject(env.project);

    expect(isTrusted(paths)).toBe(false);
  });

  it("/init still trusts a fresh project it created", () => {
    env = tempEnv();
    mkdirSync(env.project, { recursive: true });

    const { paths } = initProject(env.project);

    expect(isTrusted(paths)).toBe(true);
  });
});

describe("~ paths mean the home folder", () => {
  it("expands ~ and ~/x, refuses ~name", () => {
    expect(expandHome("~", "/h")).toBe("/h");
    expect(expandHome("~/.claude/settings.json", "/h")).toBe(join("/h", ".claude/settings.json"));
    expect(expandHome("~\\.ssh\\id_rsa", "/h")).toBe(join("/h", ".ssh\\id_rsa"));
    expect(expandHome("~root/.ssh", "/h")).toBeUndefined();
    expect(expandHome("src/a.ts", "/h")).toBe("src/a.ts");
  });

  it("~ paths are outside the workspace", () => {
    env = tempEnv();
    mkdirSync(env.project, { recursive: true });
    expect(isInside(env.project, "~/.ssh/id_rsa")).toBe(false);
    expect(isInside(env.project, "~root/x")).toBe(false);
    expect(isInside(env.project, "src/~notes.md")).toBe(true);
  });

  it("writing ~/.claude/settings.json is denied, reading ~/.ssh asks", () => {
    env = tempEnv();
    mkdirSync(env.project, { recursive: true });

    const roots = { projectRoot: env.project, globalRoot: env.home, cwd: env.project };

    expect(isProtectedPath("~/.claude/settings.json", roots)).toBe(true);
    expect(isProtectedPath("~/.multifox/tools/x.ts", roots)).toBe(true);

    const ctx = { cwd: env.project, permissions: "auto-edits" as const, protectedRoots: roots };

    expect(guardAccess("Write", { file_path: "~/.claude/settings.json" }, "allow", ctx).verdict).toBe("deny");
    expect(guardAccess("Read", { file_path: "~/.ssh/id_rsa" }, "allow", ctx).verdict).toBe("ask");
    expect(guardAccess("Edit", { file_path: "~/notes.txt" }, "allow", ctx).verdict).toBe("ask");
  });

  it("a mode's editFiles never matches a ~ path", () => {
    expect(editPathForMatch("~/x.md", "/proj")).toBeUndefined();
    expect(decide("Write", "yolo", { editFiles: ".*\\.md$" }, { file_path: "~/x.md" })).toBe("deny");
  });

  it("uses the real home by default", () => {
    expect(expandHome("~")).toBe(homedir());
  });
});

describe("an allow list restricts but never approves", () => {
  it("listed tools still follow the permission level", () => {
    expect(decide("Bash", "ask", { allow: ["bash"] })).toBe("ask");
    expect(decide("Edit", "ask", { allow: ["edit"] }, { file_path: "a.ts" })).toBe("ask");
    expect(decide("Edit", "auto-edits", { allow: ["edit"] }, { file_path: "a.ts" })).toBe("allow");
    expect(decide("Bash", "yolo", { allow: ["bash"] })).toBe("allow");
    expect(decide("Read", "ask", { allow: ["read"] }, { file_path: "a.ts" })).toBe("allow");
  });

  it("tools off the list are still denied", () => {
    expect(decide("Bash", "yolo", { allow: ["read"] })).toBe("deny");
  });

  it("a custom tool on the list still asks", () => {
    expect(decide("deploy", "ask", { allow: ["deploy"], customTools: ["deploy"] })).toBe("ask");
  });
});
