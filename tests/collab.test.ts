import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { simpleGit } from "simple-git";
import { tempEnv } from "./helpers";
import { MessageBus } from "../src/core/event-bus";
import { TaskBoard } from "../src/core/task-board";
import { AgentManager } from "../src/core/agent-manager";
import { createCollabTools } from "../src/core/collab-tools";
import { loadConfig } from "../src/config/loader";
import { FileLocks } from "../src/core/file-locks";
import { createWorktree, mergeWorktree, worktreeDiff } from "../src/core/worktree";
import { decide } from "../src/providers/policy";

let env: ReturnType<typeof tempEnv> | undefined;

afterEach(() => {
  env?.cleanup();
  env = undefined;
});

describe("message bus", () => {
  it("delivers direct and broadcast messages to inboxes", () => {
    const bus = new MessageBus();

    for (const id of ["a", "b", "c"]) {
      bus.register(id);
    }

    const delivered: string[] = [];

    bus.on("deliver", (id: string) => delivered.push(id));
    bus.send("a", "b", "hi b");
    bus.send("a", "*", "hi all");
    expect(delivered).toEqual(["b", "b", "c"]);
    expect(bus.drain("b").map((m) => m.text)).toEqual(["hi b", "hi all"]);
    expect(bus.drain("b")).toEqual([]);
    expect(bus.drain("a")).toEqual([]);
  });
});

describe("task board", () => {
  it("create/claim/progress/complete and persistence", () => {
    env = tempEnv();
    mkdirSync(env.project, { recursive: true });

    const board = new TaskBoard(env.project);
    const t     = board.create("Write tests");

    board.claim(t.id, "agent1");
    expect(() => board.claim(t.id, "agent2")).toThrow(/claimed/);
    board.progress(t.id, 40);
    board.complete(t.id, "ok");

    const reloaded = new TaskBoard(env.project);

    expect(reloaded.get(t.id)).toMatchObject({ status: "done", progress: 100, owner: "agent1", result: "ok" });
    expect(reloaded.create("next").id).toBe("T2");
  });

  it("releases tasks of a departed owner", () => {
    const board = new TaskBoard();
    const t     = board.create("x", { owner: "a" });

    board.releaseOwner("a");
    expect(board.get(t.id)).toMatchObject({ status: "open", owner: undefined });
  });

  it("report_progress refuses a task another agent claimed, but not an unclaimed one", async () => {
    env = tempEnv();
    mkdirSync(join(env.project, ".multifox"), { recursive: true });

    const { config, paths } = loadConfig(env.project, { defaultProvider: "mock" });
    const manager           = new AgentManager(config, paths, env.project, { persist: false });

    try {
      const a        = await manager.spawn({ name: "a" });
      const b        = await manager.spawn({ name: "b" });
      const progress = (r: typeof a) => createCollabTools(manager, r).find((t) => t.name === "report_progress")!;
      const mine     = manager.board.create("mine", { owner: a.id });
      const open     = manager.board.create("open");

      await expect(progress(b).handler({ percent: 50, task_id: mine.id })).rejects.toThrow(/owned by someone else/);
      expect(manager.board.get(mine.id)!.progress).toBe(0);

      expect(await progress(a).handler({ percent: 50, task_id: mine.id })).toBe("Progress recorded.");
      expect(manager.board.get(mine.id)!.progress).toBe(50);

      expect(await progress(b).handler({ percent: 30, task_id: open.id })).toBe("Progress recorded.");
      expect(manager.board.get(open.id)!.progress).toBe(30);
    } finally {
      await manager.shutdown();
    }
  });
});

describe("file locks", () => {
  it("blocks other owners and expires", async () => {
    const locks = new FileLocks(undefined, 50);

    expect(locks.acquire("src/a.ts", "a", "/repo").ok).toBe(true);
    expect(locks.acquire("/repo/src/a.ts", "b")).toEqual({ ok: false, holder: "a" });
    expect(locks.canWrite("src/a.ts", "b", "/repo").ok).toBe(false);
    expect(locks.canWrite("src/a.ts", "a", "/repo").ok).toBe(true);
    await new Promise((r) => setTimeout(r, 80));
    expect(locks.canWrite("src/a.ts", "b", "/repo").ok).toBe(true);
  });
});

describe("tool policy", () => {
  it("applies deny > allow > mode", () => {
    expect(decide("Read", "ask", {})).toBe("allow");
    expect(decide("Bash", "ask", {})).toBe("ask");
    expect(decide("Edit", "auto-edits", {})).toBe("allow");
    expect(decide("Bash", "yolo", {})).toBe("allow");
    expect(decide("Bash", "yolo", { deny: ["bash"] })).toBe("deny");
    expect(decide("write_file", "yolo", { allow: ["read"] })).toBe("deny");
    expect(decide("send_message", "ask", {})).toBe("allow");
    expect(decide("mcp__multifox__report_progress", "ask", {})).toBe("allow");
  });
});

describe("git worktrees", () => {
  it("creates an isolated branch per agent and merges it back", async () => {
    env = tempEnv();
    mkdirSync(env.project, { recursive: true });

    const git = simpleGit(env.project);

    await git.init();
    await git.addConfig("user.email", "fox@example.com");
    await git.addConfig("user.name", "Fox");
    writeFileSync(join(env.project, "README.md"), "hello\n");
    await git.add(".");
    await git.commit("init");

    const wt = await createWorktree(env.project, join(env.project, ".multifox", "worktrees"), "coder", "abc");

    expect(existsSync(join(wt.path, "README.md"))).toBe(true);
    writeFileSync(join(wt.path, "feature.txt"), "fox feature\n");
    expect(await worktreeDiff(wt)).toContain("feature.txt");
    await mergeWorktree(env.project, wt, "add feature");

    // core.autocrlf may rewrite line endings on Windows checkouts
    expect(readFileSync(join(env.project, "feature.txt"), "utf8").replace(/\r\n/g, "\n")).toBe("fox feature\n");
  });
});
