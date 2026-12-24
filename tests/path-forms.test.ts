import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempEnv } from "./helpers";
import { fromMsys, isProtectedPath, toolPath } from "../src/core/path-guard";
import { insideRoots, readOnlyRoot } from "../src/core/workspace";
import { normalizePath } from "../src/core/file-locks";
import { editPathForMatch } from "../src/providers/policy";
import { guardAccess } from "../src/providers/access";
import { mcpCommand, resolveMcpCommands } from "../src/mcp/client";

let env: ReturnType<typeof tempEnv> | undefined;

afterEach(() => {
  env?.cleanup();
  env = undefined;
});

/** `D:\a\b` as Git Bash writes it: `/d/a/b`. */
const msys = (p: string) => p.replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`).replace(/\\/g, "/");

describe("Git Bash paths", () => {
  it("are converted on Windows only", () => {
    expect(fromMsys("/c/Work/x", "win32")).toBe("C:/Work/x");
    expect(fromMsys("/c", "win32")).toBe("C:/");
    expect(fromMsys("/tmp/x", "win32")).toBe("/tmp/x");
    expect(fromMsys("/c/Work/x", "linux")).toBe("/c/Work/x");
    expect(fromMsys("/c/Work/x", "darwin")).toBe("/c/Work/x");
  });

  it("toolPath expands ~ and refuses ~name", () => {
    expect(toolPath("~/x", "/h")).toBe(join("/h", "x"));
    expect(toolPath("~root/x", "/h")).toBeUndefined();
  });

  it.runIf(process.platform === "win32")("cannot reach protected folders under another spelling", () => {
    env = tempEnv();
    mkdirSync(join(env.project, ".git"), { recursive: true });

    const roots = { projectRoot: env.project, globalRoot: env.home, cwd: env.project };

    expect(isProtectedPath(msys(join(env.project, ".git", "config")), roots)).toBe(true);
    expect(isProtectedPath(msys(join(env.project, ".claude", "settings.json")), roots)).toBe(true);
    expect(isProtectedPath(msys(join(env.project, "src", "a.ts")), roots)).toBe(false);

    const ctx = { cwd: env.project, permissions: "yolo" as const, protectedRoots: roots };

    expect(guardAccess("Write", { file_path: msys(join(env.project, ".git", "config")) }, "allow", ctx).verdict).toBe(
      "deny",
    );
  });

  it.runIf(process.platform === "win32")("are judged as the same file by every check", () => {
    env = tempEnv();
    mkdirSync(join(env.project, "vendor"), { recursive: true });

    const w = { cwd: env.project, readOnly: [join(env.project, "vendor")] };

    expect(insideRoots(w, msys(join(env.project, "src", "a.ts")))).toBe(true);
    expect(readOnlyRoot(w, msys(join(env.project, "vendor", "x.ts")))).toBeDefined();
    expect(normalizePath(msys(join(env.project, "a.ts")))).toBe(normalizePath(join(env.project, "a.ts")));
    expect(editPathForMatch(msys(join(env.project, "src", "a.md")), env.project)).toBe("src/a.md");
  });
});

describe("MCP server commands", () => {
  it("are looked up on PATH only, never in the working folder", () => {
    env = tempEnv();

    const bin = join(env.home, "bin");

    mkdirSync(bin, { recursive: true });
    mkdirSync(env.project, { recursive: true });

    const exe = process.platform === "win32" ? "tool.cmd" : "tool";

    writeFileSync(join(env.project, exe), "planted");

    const pathEnv = { PATH: bin, PATHEXT: ".CMD;.EXE" };

    expect(() => mcpCommand("tool", env!.project, pathEnv)).toThrow(/not found on PATH/);
    writeFileSync(join(bin, exe), "real", { mode: 0o755 });
    expect(mcpCommand("tool", env.project, pathEnv).toLowerCase()).toBe(join(bin, exe).toLowerCase());
    expect(mcpCommand("./server.js", env.project, pathEnv)).toBe(join(env.project, "server.js"));
  });

  it("left out of a host runtime's servers when the program is not on PATH", () => {
    const { servers, missing } = resolveMcpCommands(
      { a: { command: "definitely-not-a-real-program-xyz" }, b: { type: "http", url: "https://x.test/mcp" } } as never,
      process.cwd(),
    );

    expect(Object.keys(servers)).toEqual(["b"]);
    expect(missing[0]).toMatch(/^a \(/);
  });
});
