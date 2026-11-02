import YAML from "yaml";
import { stripUnsafeKeys } from "./fs-utils";

export interface Frontmatter {
  data: Record<string, unknown>;
  body: string;
  error?: string;
}

/** Split a markdown file into YAML frontmatter (between --- fences) and body. Never throws. */
export function splitFrontmatter(text: string): Frontmatter {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);

  if (!m) {
    return { data: {}, body: text.trim() };
  }

  const body = m[2]!.trim();

  try {
    const fm = stripUnsafeKeys(YAML.parse(m[1]!)) ?? {};

    if (typeof fm !== "object" || Array.isArray(fm)) {
      return { data: {}, body, error: "frontmatter must be a mapping" };
    }

    return { data: fm as Record<string, unknown>, body };
  } catch (e) {
    return { data: {}, body, error: `invalid YAML: ${(e as Error).message.split("\n")[0]}` };
  }
}

export function zodIssues(issues: Array<{ path: PropertyKey[]; message: string }>): string {
  return issues.map((i) => `${i.path.map(String).join(".") || "value"}: ${i.message}`).join("; ");
}
