import { describe, it, expect, afterEach } from "vitest";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempEnv, fakeOpenAI, fakeProvider } from "./helpers";
import { loadConfig } from "../src/config/loader";
import { AgentManager, type PendingPermission } from "../src/core/agent-manager";
import { findDeletes } from "../src/core/delete-check";
import { deleteReport, deleteSummary, listAffected, type DeleteList } from "../src/core/delete-list";
import { deletesIn } from "../src/providers/access";
import { headlessDenial } from "../src/core/headless";
import { localToolHost } from "../src/sandbox/tool-host";
import { deleteLines, deleteRoom, transcriptRows } from "../src/tui/SessionView";

let env: ReturnType<typeof tempEnv> | undefined;
let manager: AgentManager | undefined;
let server: Awaited<ReturnType<typeof fakeOpenAI>> | undefined;

afterEach(async () => {
  await manager?.shutdown();
  await server?.close();
  env?.cleanup();
  manager = undefined;
  server  = undefined;
  env     = undefined;
});

/** A project with `build`, and a sibling `other` (never added) holding `dist` with three files. */
function layout() {
  env = tempEnv();

  const other = join(env.project, "..", "other");
  const dist  = join(other, "dist");

  for (const d of [join(env.project, ".multifox"), join(env.project, "build"), join(dist, "sub"), env.home]) {
    mkdirSync(d, { recursive: true });
  }

  writeFileSync(join(dist, "a.js"), "aaaa");
  writeFileSync(join(dist, "b.js"), "bb");
  writeFileSync(join(dist, "sub", "c.js"), "c");
  writeFileSync(join(env.project, "build", "x.o"), "x");

  return { project: env.project, other, dist };
}

const list  = (cmd: string, cwd: string, opts = {}) => listAffected(findDeletes(cmd), cwd, localToolHost, opts);
const names = (l: DeleteList) => l.files.map((f) => f.replace(/\\/g, "/").split("/").filter(Boolean).pop()).sort();

describe("Listing what a delete removes", () => {
  it("walks a folder deleted recursively and counts its bytes", async () => {
    const l   = layout();
    const out = await list(`rm -rf ${l.dist}`, l.project);

    expect(names(out)).toEqual(["a.js", "b.js", "c.js", "dist"]);
    expect(out.total).toBe(4);
    expect(out.bytes).toBe(7);
    expect(out.atLeast).toBe(false);
    expect(deleteSummary(out)).toBe("4 files and folders (7 B)");
  });

  it("lists only the folder itself when the delete is not recursive", async () => {
    const l = layout();

    expect(names(await list(`rmdir ${l.dist}`, l.project))).toEqual(["dist"]);
    expect(names(await list(`rm ${join(l.dist, "a.js")}`, l.project))).toEqual(["a.js"]);
  });

  it("expands globs, relative to the folder a cd moved to", async () => {
    const l = layout();

    expect(names(await list("rm ../other/dist/*.js", l.project))).toEqual(["a.js", "b.js"]);
    expect(names(await list("cd ../other/dist && rm -f *.js", l.project))).toEqual(["a.js", "b.js"]);
  });

  it("reports missing targets, unknown paths and git clean", async () => {
    const l = layout();

    expect((await list("rm -rf ../other/nothing-here", l.project)).missing).toHaveLength(1);
    expect((await list("rm -rf $TARGET", l.project)).unknown[0]).toMatch(/only known when the command runs/);
    expect((await list("git -C ../other clean -fdx", l.project)).notes[0]).toMatch(/untracked/);
  });

  it("stops counting at the limit and keeps only `cap` paths", async () => {
    const l   = layout();
    const out = await list(`rm -rf ${l.dist}`, l.project, { cap: 2, countLimit: 2 });

    expect(out.files).toHaveLength(2);
    expect(out.atLeast).toBe(true);
    expect(deleteSummary(out)).toMatch(/^at least /);
  });

  it("writes the whole list for the transcript, and a short one for the approval box", async () => {
    const l      = layout();
    const out    = await list(`rm -rf ${l.dist}`, l.project);
    const report = deleteReport("bash", out, l.project);

    expect(report).toMatch(/^bash would delete 4 files and folders/);
    expect(report).toContain("a.js");

    const many: DeleteList = { ...out, files: Array(20).fill("/x/f"), total: 20 };
    const box              = deleteLines({ id: "p", toolName: "bash", input: {}, deletes: many }, l.project).map((x) => x.text);

    expect(box).toHaveLength(1 + 8 + 1);
    expect(box.at(-1)).toContain("… and 12 more (full list in the transcript above)");
  });

  it("keeps the approval buttons on screen in a short view", () => {
    const many: DeleteList = {
      files:   Array(50).fill("/x/f"),
      total:   50,
      atLeast: false,
      bytes:   0,
      missing: [],
      unknown: [],
      notes:   [],
    };

    const pending = { id: "p", toolName: "bash", input: { command: "rm -rf /x" }, outside: "/x", deletes: many };

    // 18 rows: two header lines, three transcript rows, the box with only the paths that fit.
    expect(deleteRoom(pending, 80, 18, "/p")).toBe(5);
    expect(transcriptRows(18, pending, 80, "/p")).toBe(3);

    // A tall view shows at most 8 paths.
    expect(deleteRoom(pending, 80, 60, "/p")).toBe(8);

    // Never fewer than one path, even when nothing fits.
    expect(deleteRoom(pending, 80, 6, "/p")).toBe(1);
  });

  it("knows Copilot's delete requests", () => {
    const req = {
      kind:     "write",
      fileName: "/x/a.ts",
      fileEdits: [
        { before: { path: "/x/a.ts", content: "old" } },
        { before: { path: "/x/b.ts", content: "" }, after: { path: "/x/b.ts", content: "new" } },
      ],
    };

    expect(deletesIn("write", req, {})).toEqual([{ verb: "delete", targets: ["/x/a.ts"], recursive: false }]);
    expect(deletesIn("bash", { command: "rm -rf build" }, {})[0]!.targets).toEqual(["build"]);
    expect(deletesIn("Read", { file_path: "rm" }, {})).toEqual([]);
  });
});

describe("Approving a delete outside the project", () => {
  /** An own-model agent in yolo whose first turn runs `command` in bash; later turns just answer. */
  async function agentRunning(command: string, more: { role?: "helper"; parentName?: string } = {}) {
    let turn = 0;

    server = await fakeOpenAI(() =>
      ++turn === 1 ? { toolCalls: [{ name: "bash", args: { command } }] } : { text: "done" },
    );

    const { config, paths } = loadConfig(env!.project, { permissions: "yolo" });

    manager = new AgentManager(config, paths, env!.project, { persist: false });
    fakeProvider(manager.paths, server.url, { defaultModel: "m" });

    const parent = more.role ? await manager.spawn({ provider: "fake", name: "lead" }) : undefined;

    return manager.spawn({
      provider: "fake",
      name:     "a",
      ...(parent ? { role: "helper", parentId: parent.id } : {}),
    });
  }

  /** `node -e` deletes the same way on every platform and shell. */
  const nodeRm = (dir: string) => `node -e "require('fs').rmSync('${dir.replace(/\\/g, "/")}', { recursive: true })"`;

  it("asks in yolo with the file list and no always, and keeps the files on no", async () => {
    const l = layout();
    const a = await agentRunning(nodeRm(l.dist));
    const asked: PendingPermission[] = [];

    manager!.on("permission", (p: PendingPermission) => {
      asked.push(p);
      manager!.resolvePermission(p.agentId, "no");
    });

    a.send("clean it");
    await a.waitForIdle();
    expect(asked).toHaveLength(1);
    expect(asked[0]!.scope).toBeUndefined();
    expect(asked[0]!.outside).toBeDefined();
    expect(names(asked[0]!.deletes!)).toEqual(["a.js", "b.js", "c.js", "dist"]);
    expect(existsSync(l.dist)).toBe(true);

    // The whole list is in the transcript too.
    expect(a.transcript.some((e) => e.kind === "system" && e.text.includes("would delete 4 files"))).toBe(true);
  });

  it("deletes once approved", async () => {
    const l = layout();
    const a = await agentRunning(nodeRm(l.dist));

    manager!.on("permission", (p: PendingPermission) => manager!.resolvePermission(p.agentId, "yes"));
    a.send("clean it");
    await a.waitForIdle();
    expect(existsSync(l.dist)).toBe(false);
  });

  it("asks a helper's delete too", async () => {
    const l = layout();
    const h = await agentRunning(nodeRm(l.dist), { role: "helper" });
    const asked: PendingPermission[] = [];

    manager!.on("permission", (p: PendingPermission) => {
      asked.push(p);
      manager!.resolvePermission(p.agentId, "no");
    });

    h.send("clean it");
    await h.waitForIdle();
    expect(asked.map((p) => p.agentId)).toEqual([h.id]);
    expect(asked[0]!.deletes?.total).toBe(4);
    expect(existsSync(l.dist)).toBe(true);
  });

  it("an always answer never covers the next delete", async () => {
    const l   = layout();
    let turn  = 0;
    const cmd = nodeRm(l.dist);

    server = await fakeOpenAI(() =>
      ++turn <= 2 ? { toolCalls: [{ name: "bash", args: { command: cmd } }] } : { text: "done" },
    );

    const { config, paths } = loadConfig(env!.project, { permissions: "yolo" });

    manager = new AgentManager(config, paths, env!.project, { persist: false });
    fakeProvider(manager.paths, server.url, { defaultModel: "m" });

    const a = await manager.spawn({ provider: "fake", name: "a" });
    const asked: PendingPermission[] = [];

    manager.on("permission", (p: PendingPermission) => {
      asked.push(p);
      manager!.resolvePermission(p.agentId, asked.length === 1 ? "always" : "no");
    });

    a.send("clean it twice");
    await a.waitForIdle();
    expect(asked).toHaveLength(2);
  });

  it("a headless run refuses it and says why", async () => {
    const l = layout();
    const a = await agentRunning(nodeRm(l.dist));
    const said: Array<ReturnType<typeof headlessDenial>> = [];

    // What `multifox run` does with every request.
    manager!.on("permission", (p: PendingPermission) => {
      said.push(headlessDenial(p, "a"));
      manager!.resolvePermission(p.agentId, "no");
    });

    a.send("clean it");
    await a.waitForIdle();
    expect(existsSync(l.dist)).toBe(true);

    expect(said[0]!.text).toMatch(
      /a delete outside the working folders \(4 files and folders .*\) needs approval in the TUI/,
    );

    expect(said[0]!.event).toMatchObject({
      type:    "permission_denied",
      reason:  "delete outside the working folders",
      deletes: 4,
    });

    expect(headlessDenial({ toolName: "bash" }, "a").text).toContain("use --yolo or --auto-edits");
  });

  it("runs deletes inside the project without asking in yolo", async () => {
    const l = layout();
    const a = await agentRunning(nodeRm(join(l.project, "build")));
    const asked: PendingPermission[] = [];

    manager!.on("permission", (p: PendingPermission) => asked.push(p));
    a.send("clean it");
    await a.waitForIdle();
    expect(asked).toEqual([]);
    expect(existsSync(join(l.project, "build"))).toBe(false);
  });
});
