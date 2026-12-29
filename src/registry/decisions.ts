import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readJsonFile } from "./item-scan";

/**
 * The user's own decisions about items in /capabilities: which are turned off (everywhere, or in
 * one project) and the verdicts the user gave after a review (safe, warning only, blocked).
 *
 * Kept in `item-decisions.json` in the user's MultiFox folder, which agents can't write (the path
 * guard denies it) and a project can't ship. Only the TUI changes it: there is no tool, MCP tool or
 * CLI command for it.
 */

/** A verdict the user gave: `safe` (reviewed, no flag), `warn` (loads with its warnings), `block`. */
export type VerdictLevel = "safe" | "warn" | "block";

/** A verdict holds for the exact version reviewed: `hash` is the item's hash at the time. */
export interface Verdict {
  level: VerdictLevel;
  hash: string;
  at: number;
}

/** Where an item is turned off. */
export type OffWhere = "everywhere" | "project";

export interface Decisions {
  version: 2;

  /** Turned off everywhere: global and built-in items, by id. */
  off: Record<string, { at: number }>;

  /** Turned off in one project (by project key): global items there, and the project's own items. */
  projects: Record<string, { off: Record<string, { at: number }> }>;

  /** By decision key (see `decisionKey`). */
  verdicts: Record<string, Verdict>;
}

const FILE = "item-decisions.json";

/** Before version 2: only the versions the user allowed (now `warn` verdicts). */
const OLD_FILE = "allowed-items.json";

const LEVELS = new Set<VerdictLevel>(["safe", "warn", "block"]);

export function emptyDecisions(): Decisions {
  return { version: 2, off: {}, projects: {}, verdicts: {} };
}

export function decisionsFile(stateDir: string): string {
  return join(stateDir, FILE);
}

/**
 * The key of an item's verdict: its id, and for a project item the project too. A project item's id
 * (`owner:kind:project:name`) is the same in every project, so without it a verdict given in one
 * project would count in another.
 */
export function decisionKey(e: { id: string; scope: string }, projectKey: string): string {
  return e.scope === "project" ? `${projectKey}|${e.id}` : e.id;
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Only well-formed `{ at }` entries. */
function offMap(v: unknown): Record<string, { at: number }> {
  const out: Record<string, { at: number }> = {};

  for (const [id, x] of Object.entries(isRecord(v) ? v : {})) {
    if (isRecord(x) && typeof x.at === "number") {
      out[id] = { at: x.at };
    }
  }

  return out;
}

function clean(raw: Record<string, unknown>): Decisions {
  const d = emptyDecisions();

  d.off = offMap(raw.off);

  for (const [key, p] of Object.entries(isRecord(raw.projects) ? raw.projects : {})) {
    const off = offMap(isRecord(p) ? p.off : undefined);

    if (Object.keys(off).length) {
      d.projects[key] = { off };
    }
  }

  for (const [key, v] of Object.entries(isRecord(raw.verdicts) ? raw.verdicts : {})) {
    if (isRecord(v) && LEVELS.has(v.level as VerdictLevel) && typeof v.hash === "string" && typeof v.at === "number") {
      d.verdicts[key] = { level: v.level as VerdictLevel, hash: v.hash, at: v.at };
    }
  }

  return d;
}

/**
 * The decisions in `stateDir`. When there is no decisions file yet, the allows of the old
 * `allowed-items.json` become `warn` verdicts (an allow let a flagged item load with its warnings). A project item's old allow is left out: it did not
 * say which project it was given in.
 */
export function loadDecisions(stateDir: string): Decisions {
  const raw = readJsonFile(decisionsFile(stateDir));

  if (isRecord(raw) && raw.version === 2) {
    return clean(raw);
  }

  const old = readJsonFile(join(stateDir, OLD_FILE));
  const d   = emptyDecisions();

  if (isRecord(old) && old.version === 1 && isRecord(old.items)) {
    for (const [id, v] of Object.entries(old.items)) {
      if (isRecord(v) && typeof v.hash === "string" && id.split(":")[2] !== "project") {
        d.verdicts[id] = { level: "warn", hash: v.hash, at: typeof v.at === "number" ? v.at : Date.now() };
      }
    }
  }

  return d;
}

export function saveDecisions(stateDir: string, d: Decisions): void {
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(decisionsFile(stateDir), JSON.stringify(d, null, 2));
  } catch {
    // a read-only home: the decision holds for this session only
  }
}

/** Where an item is turned off, or undefined when it is on. */
export function offIn(d: Decisions, id: string, projectKey: string): OffWhere | undefined {
  return d.off[id] ? "everywhere" : d.projects[projectKey]?.off[id] ? "project" : undefined;
}

/** Turn an item on, or off everywhere or in this project. A project's own item is only ever off "in this project". */
export function setOffIn(
  d: Decisions,
  e: { id: string; scope: string },
  where: OffWhere | "on",
  projectKey: string,
  now = Date.now(),
): void {
  const project = (d.projects[projectKey] ??= { off: {} });

  delete d.off[e.id];
  delete project.off[e.id];

  if (where === "everywhere" && e.scope !== "project") {
    d.off[e.id] = { at: now };
  } else if (where !== "on") {
    project.off[e.id] = { at: now };
  }

  if (!Object.keys(project.off).length) {
    delete d.projects[projectKey];
  }
}
