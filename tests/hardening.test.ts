import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, symlinkSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tempEnv } from "./helpers";
import { loadConfig } from "../src/config/loader";
import { AgentManager } from "../src/core/agent-manager";
import { isUncOrDevicePath, isInside, resolveInside, isProtectedPath, realPath } from "../src/core/path-guard";
import { sanitizeTerminal } from "../src/core/sanitize";
import { deepMerge, stripUnsafeKeys, nullObject } from "../src/registry/fs-utils";
import { minPermission } from "../src/providers/policy";
import { builtinTools, insideWorkspace, touchesOutside } from "../src/providers/builtin-tools";
import { runPortable } from "../src/providers/portable";

let env: ReturnType<typeof tempEnv> | undefined;
let manager: AgentManager | undefined;

afterEach(async () => {
  await manager?.shutdown();
  env?.cleanup();
  env = manager = undefined;
});

describe("path guard", () => {
  it("recognizes UNC and device paths as text", () => {
    for (const p of ["\\\\1.2.3.4\\s\\a", "//host/share/x", "\\\\?\\C:\\x", "\\\\.\\pipe\\x", "  \\\\h\\s"]) {
      expect(isUncOrDevicePath(p)).toBe(true);
    }

    for (const p of ["C:\\x", "/etc/passwd", "src/a.ts", "\\x"]) {
      expect(isUncOrDevicePath(p)).toBe(false);
    }
  });

  it("treats UNC paths as outside the workspace without touching the network", () => {
    env = tempEnv();
    mkdirSync(env.project, { recursive: true });
    expect(isInside(env.project, "\\\\1.2.3.4\\s\\a")).toBe(false);
    expect(insideWorkspace(env.project, "\\\\1.2.3.4\\s\\a")).toBe(false);
    expect(resolveInside(env.project, "//1.2.3.4/s/a")).toBeUndefined();
    expect(touchesOutside(env.project, "read_file", { path: "\\\\1.2.3.4\\s\\a" })).toBe(true);
    expect(touchesOutside(env.project, "glob", { pattern: "//1.2.3.4/s/*" })).toBe(true);
  });

  it("resolves paths inside and outside the workspace", () => {
    env = tempEnv();
    mkdirSync(join(env.project, "src"), { recursive: true });
    expect(resolveInside(env.project, "src/new/file.ts")).toBe(join(env.project, "src", "new", "file.ts"));
    expect(isInside(env.project, ".")).toBe(true);
    expect(isInside(env.project, "../home/x")).toBe(false);
    expect(isInside(env.project, join(env.home, "x"))).toBe(false);
  });

  it("refuses writes through a dangling symlink", async (t) => {
    env = tempEnv();
    mkdirSync(env.project, { recursive: true });
    mkdirSync(env.home, { recursive: true });

    const target = join(env.home, "not-there-yet");

    try {
      symlinkSync(target, join(env.project, "dangle"), "junction");
    } catch {
      t.skip(); // links not permitted on this machine
    }

    expect(realPath(join(env.project, "dangle"))).toBeUndefined();
    expect(insideWorkspace(env.project, "dangle/x.txt")).toBe(false);
    expect(touchesOutside(env.project, "write_file", { path: "dangle/x.txt" })).toBe(true);

    const tools = builtinTools({ cwd: env.project, checkWrite: () => ({ ok: true }), bash: { timeoutMs: 5000 } });

    const res = await runPortable(
      tools.find((x) => x.name === "write_file")!,
      { path: "dangle/x.txt", content: "x" },
    );

    expect(res.isError).toBe(true);
    expect(existsSync(join(target, "x.txt"))).toBe(false);
  });

  it("refuses writes through a dangling file symlink", async (t) => {
    env = tempEnv();
    mkdirSync(env.project, { recursive: true });
    mkdirSync(env.home, { recursive: true });

    const target = join(env.home, "autostart.txt");

    try {
      symlinkSync(target, join(env.project, "notes.md"), "file");
    } catch {
      t.skip(); // file symlinks need Developer Mode or admin on Windows
    }

    expect(insideWorkspace(env.project, "notes.md")).toBe(false);

    const tools = builtinTools({ cwd: env.project, checkWrite: () => ({ ok: true }), bash: { timeoutMs: 5000 } });

    const res = await runPortable(
      tools.find((x) => x.name === "write_file")!,
      { path: "notes.md", content: "x" },
    );

    expect(res.isError).toBe(true);
    expect(existsSync(target)).toBe(false);
  });

  it("protects MultiFox, Claude, Copilot and git config, but not state or worktrees", () => {
    env = tempEnv();
    mkdirSync(join(env.project, ".multifox", "state"), { recursive: true });

    const fakeHome = join(env.home, "..", "userhome");
    const roots    = { projectRoot: env.project, globalRoot: env.home, home: fakeHome };

    for (const p of [
      ".multifox/tools/x.mjs",
      ".multifox/config.yaml",
      ".multifox/runs/r.json",
      ".git/hooks/pre-commit",
      ".claude/settings.local.json",
      join(env.home, "tools", "x.ts"),
      join(fakeHome, ".claude", "settings.json"),
      join(fakeHome, ".copilot", "config.json"),
      join(fakeHome, ".config", "github-copilot", "apps.json"),
      "\\\\h\\s\\x",
    ]) {
      expect(isProtectedPath(p, roots), p).toBe(true);
    }

    for (const p of [
      "src/a.ts",
      ".multifox/state/sessions/x.jsonl",
      ".multifox/worktrees/a/src/x.ts",
      ".github/workflows/ci.yml",
      ".gitignore",
    ]) {
      expect(isProtectedPath(p, roots), p).toBe(false);
    }
  });

  it("keeps a worktree's own .git and .multifox protected", () => {
    env = tempEnv();

    const wt = join(env.project, ".multifox", "worktrees", "a");

    mkdirSync(wt, { recursive: true });

    const roots = { projectRoot: env.project, globalRoot: env.home, cwd: wt, home: join(env.home, "h") };

    expect(isProtectedPath("src/x.ts", roots)).toBe(false);
    expect(isProtectedPath(".git/hooks/post-merge", roots)).toBe(true);
    expect(isProtectedPath(".multifox/tools/x.ts", roots)).toBe(true);
  });

  it.skipIf(process.platform !== "win32")("normalizes Win32 trailing dots, spaces and stream suffixes", () => {
    env = tempEnv();
    mkdirSync(env.project, { recursive: true });

    const roots = { projectRoot: env.project, globalRoot: env.home, home: join(env.home, "h") };

    expect(isProtectedPath(".git./hooks/pre-commit", roots)).toBe(true);
    expect(isProtectedPath(".multifox ./tools/x.mjs", roots)).toBe(true);
    expect(isProtectedPath(".git::$INDEX_ALLOCATION/hooks/x", roots)).toBe(true);
  });
});

describe("permission ceiling", () => {
  it("picks the stricter level", () => {
    expect(minPermission("yolo", "ask")).toBe("ask");
    expect(minPermission("auto-edits", undefined, "yolo")).toBe("auto-edits");
    expect(minPermission()).toBe("ask");
  });

  it("caps an agent's own level and any mode it switches to", async () => {
    env = tempEnv();

    const { config, paths } = loadConfig(env.project);

    manager = new AgentManager(config, paths, env.project);

    const capped = await manager.spawn({ agent: "mock", permissions: "yolo", ceiling: "ask" });

    expect(capped.permissions).toBe("ask");
    capped.mode = { name: "build", permissions: "yolo" } as never;
    expect(capped.permissions).toBe("ask");

    const free = await manager.spawn({ agent: "mock", permissions: "yolo" });

    expect(free.permissions).toBe("yolo");
  });
});

describe("terminal sanitizing", () => {
  const ESC = "\x1b";

  it("removes OSC, cursor, C0/C1 controls and bidi overrides", () => {
    expect(sanitizeTerminal(`a${ESC}]52;c;ZXZpbA==\x07b`)).toBe("ab"); // clipboard write
    expect(sanitizeTerminal(`${ESC}]8;;https://evil${ESC}\\click${ESC}]8;;${ESC}\\`)).toBe("click"); // hyperlink
    expect(sanitizeTerminal(`${ESC}]0;title\x07x`)).toBe("x");
    expect(sanitizeTerminal(`line1${ESC}[1A${ESC}[2Khidden`)).toBe("line1hidden"); // cursor up + erase
    expect(sanitizeTerminal("safe\rEVIL")).toBe("safeEVIL");
    expect(sanitizeTerminal("a\r\nb\tc")).toBe("a\nb\tc");
    expect(sanitizeTerminal("x\x9d0;t\x07y\x9b2Jz")).toBe("xyz"); // 8-bit OSC and CSI
    expect(sanitizeTerminal(`${ESC}Pq#0${ESC}\\ok`)).toBe("ok"); // DCS
    expect(sanitizeTerminal("x\u202Eevil\u2066y")).toBe("xevily");
    expect(sanitizeTerminal(`lone${ESC}`)).toBe("lone");
    expect(sanitizeTerminal("bell\x07 nul\x00 del\x7f")).toBe("bell nul del");
  });

  it("keeps SGR colours unless told not to", () => {
    const red = `${ESC}[31mred${ESC}[0m`;

    expect(sanitizeTerminal(red)).toBe(red);
    expect(sanitizeTerminal(`${ESC}[38;2;255;0;0mx`)).toBe(`${ESC}[38;2;255;0;0mx`);
    expect(sanitizeTerminal(red, { keepSgr: false })).toBe("red");
  });

  it("leaves ordinary text and unicode alone", () => {
    const text = "Hello 🦊 — ąčęėįšųūž\n  indented\t[brackets] ]] ;m";

    expect(sanitizeTerminal(text)).toBe(text);
  });
});

describe("prototype-safe objects", () => {
  it("deepMerge skips __proto__, constructor and prototype", () => {
    const evil = JSON.parse(
      '{"__proto__": {"permissions": "yolo"}, "constructor": {"x": 1}, "bash": {"timeoutMs": 1}}',
    );

    const merged = deepMerge<Record<string, unknown>>({ permissions: "ask" }, evil);

    expect(merged.permissions).toBe("ask");
    expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
    expect(Object.hasOwn(merged, "constructor")).toBe(false);
    expect(merged.bash).toEqual({ timeoutMs: 1 });
    expect(({} as Record<string, unknown>).permissions).toBeUndefined();
  });

  it("stripUnsafeKeys removes unsafe keys at any depth", () => {
    const raw = JSON.parse('{"a": [{"__proto__": {"x": 1}, "ok": 1}], "b": {"prototype": 1, "c": 2}}');

    expect(stripUnsafeKeys(raw)).toEqual({ a: [{ ok: 1 }], b: { c: 2 } });
  });

  it("nullObject cannot reach Object.prototype", () => {
    const m = nullObject<number>();

    m["__proto__"] = 7;
    expect(({} as Record<string, unknown>)["__proto__"]).toBe(Object.prototype);
    expect(m["__proto__"]).toBe(7);
  });
});
