import YAML from "yaml";
import { stripUnsafeKeys } from "./fs-utils";

export interface Frontmatter {
  data: Record<string, unknown>;
  body: string;
  error?: string;
}

/**
 * Parse YAML that must hold a mapping. An empty document counts as `{}` unless `allowEmpty` is false.
 * Never throws: bad YAML or another shape comes back as `error`.
 */
export function parseYamlMapping(
  text: string,
  notMapping = "file must be a mapping",
  allowEmpty = true,
): { data?: Record<string, unknown>; error?: string } {
  let raw: unknown;

  try {
    raw = stripUnsafeKeys(YAML.parse(text));
  } catch (e) {
    return { error: `invalid YAML: ${(e as Error).message.split("\n")[0]}` };
  }

  if (raw == null && allowEmpty) {
    return { data: {} };
  }

  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { error: notMapping };
  }

  return { data: raw as Record<string, unknown> };
}

/** Split a markdown file into YAML frontmatter (between --- fences) and body. Never throws. */
export function splitFrontmatter(text: string): Frontmatter {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);

  if (!m) {
    return { data: {}, body: text.trim() };
  }

  const body = m[2]!.trim();
  const fm   = parseYamlMapping(m[1]!, "frontmatter must be a mapping");

  return fm.error ? { data: {}, body, error: fm.error } : { data: fm.data!, body };
}

/** Zod issues as one line: `path: message; ...`, with `root` standing in for an empty path. */
/**
 * Said when an agent, mode or workflow file sets `security:`: security settings apply only from
 * the user's global config, so the key is ignored (the rest of the file is used).
 */
export function securityKeyNote(raw: unknown, file: string): string | undefined {
  return raw && typeof raw === "object" && "security" in raw
    ? `${file}: \`security\` is ignored; security settings apply only from ~/.multifox/config.yaml`
    : undefined;
}

export function zodIssues(issues: Array<{ path: PropertyKey[]; message: string }>, root = "value"): string {
  return issues.map((i) => `${i.path.map(String).join(".") || root}: ${i.message}`).join("; ");
}
