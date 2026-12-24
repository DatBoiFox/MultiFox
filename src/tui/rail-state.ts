import { join } from "node:path";
import { GROUP_MODES, type GroupBy } from "../commands/types";
import { readJson, selfIgnoringDir, writeJson } from "../registry/fs-utils";

/** Rail settings that outlive the session (agent ids don't, so folds stay out). */
export interface RailState {
  groupBy: GroupBy;
  showArchived: boolean;

  /** Ctrl+B choice; undefined follows the terminal width. */
  shown?: boolean;
}

const file = (stateDir: string) => join(stateDir, "rail.json");

export function loadRailState(stateDir: string): RailState {
  let raw: Partial<RailState> | undefined;

  try {
    raw = readJson<Partial<RailState>>(file(stateDir));
  } catch {
    // corrupt file: start over
  }

  return {
    groupBy:      GROUP_MODES.includes(raw?.groupBy as GroupBy) ? (raw!.groupBy as GroupBy) : "team",
    showArchived: raw?.showArchived === true,
    shown:        typeof raw?.shown === "boolean" ? raw.shown : undefined,
  };
}

export function saveRailState(stateDir: string, state: RailState): void {
  try {
    selfIgnoringDir(stateDir);
    writeJson(file(stateDir), state);
  } catch {
    // best effort
  }
}
