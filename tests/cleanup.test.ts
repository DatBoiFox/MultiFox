import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempEnv } from "./helpers";
import { loadConfig } from "../src/config/loader";
import { cleanupSaved } from "../src/core/cleanup";

let env: ReturnType<typeof tempEnv> | undefined;

afterEach(() => {
  env?.cleanup();
  env = undefined;
});

function setup() {
  env = tempEnv();
  mkdirSync(join(env.project, ".multifox"), { recursive: true });

  const { paths } = loadConfig(env.project, {});

  return { paths, p: paths.project };
}

/** A file last touched `days` ago. */
function old(file: string, days: number): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "x");

  const at = new Date(Date.now() - days * 24 * 60 * 60_000);

  utimesSync(file, at, at);

  return file;
}

describe("cleanup of saved extras", () => {
  it("deletes old recall data and helper answers, and keeps transcripts and other files", async () => {
    const { paths, p } = setup();

    const gone = [
      old(join(p.sessions, "a", "context", "c1.json"), 40),
      old(join(p.sessions, "a", "context", "c2.json"), 35),
      old(join(p.state, "results", "T1.md"), 40),
    ];

    const kept = [
      old(join(p.sessions, "a", "transcript.jsonl"), 40),
      old(join(p.sessions, "a", "meta.json"), 40),
      old(join(p.sessions, "a", "checkpoint.md"), 40),
      old(join(p.sessions, "b", "context", "notes.txt"), 40), // not MultiFox's
      old(join(p.state, "results", "T2.md"), 5),
      old(join(p.state, "results", "data.csv"), 40),
      old(join(p.state, "memory.md"), 40),
      old(join(p.runs, "r1.json"), 40),
    ];

    expect(await cleanupSaved(paths, 30)).toBe(3);
    expect(gone.filter(existsSync)).toEqual([]);
    expect(existsSync(join(p.sessions, "a", "context"))).toBe(false);
    expect(kept.filter((f) => !existsSync(f))).toEqual([]);
  });

  it("keeps the recall data of a session that was used lately", async () => {
    const { paths, p } = setup();
    const c1           = old(join(p.sessions, "a", "context", "c1.json"), 40);

    old(join(p.sessions, "a", "transcript.jsonl"), 2);
    expect(await cleanupSaved(paths, 30)).toBe(0);
    expect(existsSync(c1)).toBe(true);
  });

  it("0 keeps everything, and a project without saved files is fine", async () => {
    const { paths, p } = setup();

    expect(await cleanupSaved(paths, 30)).toBe(0);

    const file = old(join(p.state, "results", "T1.md"), 400);

    expect(await cleanupSaved(paths, 0)).toBe(0);
    expect(existsSync(file)).toBe(true);
  });

  it("never follows a link out of the project", async () => {
    for (const link of ["results", "sessions", "context", "state"]) {
      const { paths, p } = setup();
      const outside      = join(env!.home, "outside");

      const mine = [
        old(join(outside, "mine.md"), 400),
        old(join(outside, "c1.json"), 400),
        old(join(outside, "s", "context", "c1.json"), 400),
        old(join(outside, "results", "mine.md"), 400),
      ];

      const at = {
        results:  join(p.state, "results"),
        sessions: p.sessions,
        context:  join(p.sessions, "a", "context"),
        state:    p.state,
      }[link]!;

      mkdirSync(dirname(at), { recursive: true });
      symlinkSync(outside, at, "junction");
      expect(await cleanupSaved(paths, 30), link).toBe(0);
      expect(mine.filter((f) => !existsSync(f))).toEqual([]);
      env!.cleanup();
    }
  });

  it("an untrusted project cannot shorten how long files are kept", () => {
    const { paths, p } = setup();

    writeFileSync(p.config, "cleanup: { keepDays: 1 }\n");
    expect(loadConfig(paths.projectRoot, {}).config.cleanup.keepDays).toBe(30);
  });
});
