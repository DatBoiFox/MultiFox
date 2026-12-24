import type { ParsedArgs } from "./types";

/** Split a command line respecting "double" and 'single' quotes. */
export function tokenize(line: string): string[] {
  const out: string[] = [];
  const re            = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;

  while ((m = re.exec(line))) {
    out.push(m[1] ?? m[2] ?? m[3]!);
  }

  return out;
}

/**
 * Parse "--flag", "--key=value" and "--key value" (only for known value flags).
 * `rest` is the raw text after the first N positionals the caller asks for.
 */
export function parseArgs(line: string, valueFlags: string[] = []): ParsedArgs {
  const tokens = tokenize(line);
  const positional: string[] = [];
  const flags: Record<string, string | true> = {};

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;

    if (t.startsWith("--") && t.length > 2) {
      const eq = t.indexOf("=");

      if (eq > 0) {
        flags[t.slice(2, eq)] = t.slice(eq + 1);
      } else if (valueFlags.includes(t.slice(2)) && i + 1 < tokens.length) {
        flags[t.slice(2)] = tokens[++i]!;
      } else {
        flags[t.slice(2)] = true;
      }
    } else {
      positional.push(t);
    }
  }

  return { positional, flags, rest: line };
}

/** Raw text after skipping `n` whitespace-separated words (keeps original spacing/quotes). */
export function textAfter(line: string, n: number): string {
  let s = line.trimStart();

  for (let i = 0; i < n; i++) {
    s = s.replace(/^\S+\s*/, "");
  }

  return s.trim();
}

/** Remove --flags from free text. */
export function stripFlags(text: string, valueFlags: string[] = []): string {
  const vf = valueFlags.map((f) => f.replace(/[-]/g, "\\-")).join("|");
  let out  = text;

  if (vf) {
    out = out.replace(new RegExp(`--(?:${vf})(?:=\\S+|\\s+(?:"[^"]*"|'[^']*'|\\S+))`, "g"), "");
  }

  return out
    .replace(/(^|\s)--[\w-]+(=\S+)?/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The `--flags` at the start of `text`, and the text after them exactly as typed. Flags end at the
 * first word that is not one (or at a lone `--`), so a prompt that mentions `--dry-run` or
 * `--model` keeps every word and sets nothing.
 */
export function splitLeadingFlags(
  text: string,
  valueFlags: string[] = [],
): { flags: Record<string, string | true>; text: string } {
  const flags: Record<string, string | true> = {};
  let s = text.trimStart();

  for (;;) {
    if (/^--(\s|$)/.test(s)) {
      s = s.slice(2).trimStart();
      break;
    }

    const m = /^--([\w-]+)(?:=("[^"]*"|'[^']*'|\S*))?(?=\s|$)/.exec(s);

    if (!m) {
      break;
    }

    s = s.slice(m[0].length).trimStart();

    const name = m[1]!;

    if (m[2] !== undefined) {
      flags[name] = m[2].replace(/^(["'])(.*)\1$/, "$2");
    } else if (valueFlags.includes(name)) {
      const v = /^("[^"]*"|'[^']*'|\S+)/.exec(s);

      flags[name] = v ? v[0].replace(/^(["'])(.*)\1$/, "$2") : true;
      s           = v ? s.slice(v[0].length).trimStart() : s;
    } else {
      flags[name] = true;
    }
  }

  return { flags, text: s.trim() };
}
