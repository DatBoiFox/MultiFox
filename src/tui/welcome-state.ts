import { existsSync } from "node:fs";
import { join } from "node:path";
import { writeJson } from "../registry/fs-utils";

// A file of its own: ~/.multifox/state.json belongs to the model catalog, which writes it whole.
const file = (globalRoot: string) => join(globalRoot, "state", "welcome.json");

export const welcomeSeen = (globalRoot: string): boolean => existsSync(file(globalRoot));

/** Remember that the welcome page was shown. A home folder that cannot be written only means it shows again. */
export function markWelcomeSeen(globalRoot: string): void {
  try {
    writeJson(file(globalRoot), { seen: new Date().toISOString() });
  } catch {
    // best effort
  }
}
