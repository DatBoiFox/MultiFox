import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { simpleGit } from "simple-git";
import { tempEnv } from "./helpers";
import { MessageBus } from "../src/core/event-bus";
import { TaskBoard } from "../src/core/task-board";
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
    expect(bus.pending("a")).toBe(0);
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
