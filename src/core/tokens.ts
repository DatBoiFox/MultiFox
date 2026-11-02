/** Helpers for keeping the context window small: output trimming and the context meter. */

export type ContextLevel = "ok" | "warn" | "high";

/** Share of the window in use at which the meter turns yellow and red. */
export const CONTEXT_WARN = 0.6;
export const CONTEXT_HIGH = 0.8;

/** Compact automatically above this share (providers that run MultiFox's own loop). */
export const COMPACT_AT = 0.75;

/** Clear old tool output above this share of the window, well before compaction is needed. */
export const PRUNE_AT = 0.5;

export function contextLevel(used: number, window?: number): ContextLevel | undefined {
  if (!window || window <= 0 || used <= 0) {
    return undefined;
  }

  const share = used / window;

  return share >= CONTEXT_HIGH ? "high" : share >= CONTEXT_WARN ? "warn" : "ok";
}

export function contextPercent(used: number, window?: number): number | undefined {
  if (!window || window <= 0) {
    return undefined;
  }

  return Math.min(999, Math.round((used / window) * 100));
}

/** Rough token count (4 characters each); only used when a provider reports none. */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

export interface TrimOptions {
  /** Longest output to keep, in characters. */
  max?: number;

  /** A line repeated this often in a row is folded into one line plus a count. */
  minRepeat?: number;
}

// ANSI colour/cursor sequences cost tokens and mean nothing to a model.
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "g");

/**
 * Shrink shell or log output before it enters the context: strip colour codes, fold runs of
 * identical lines and progress-bar rewrites, drop blank runs, then keep the head and the tail
 * (errors and results are usually at the end) when it is still too long.
 */
export function trimOutput(text: string, opts: TrimOptions = {}): string {
  const max       = opts.max ?? 12_000;
  const minRepeat = opts.minRepeat ?? 3;
  const cr        = String.fromCharCode(13);

  const lines = text
    .replace(ANSI, "")
    .split("\n")
    .map((l) => {
      // A carriage return rewrites the line (progress bars): keep what was last drawn.
      const clean = l.endsWith(cr) ? l.slice(0, -1) : l;
      const at    = clean.lastIndexOf(cr);

      return (at >= 0 ? clean.slice(at + 1) : clean).trimEnd();
    });

  const out: string[] = [];
  let i               = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    let j      = i + 1;

    while (j < lines.length && lines[j] === line) {
      j++;
    }

    const run = j - i;

    if (!line.trim()) {
      if (out.at(-1) !== "") {
        out.push("");
      }
    } else if (run >= minRepeat) {
      out.push(`${line}  [repeated ${run}x]`);
    } else {
      for (let k = 0; k < run; k++) {
        out.push(line);
      }
    }

    i = j;
  }

  const folded = out.join("\n").trim();

  if (folded.length <= max) {
    return folded;
  }

  const head = Math.floor(max * 0.35);
  const tail = max - head;
  const cut  = folded.length - head - tail;

  return `${folded.slice(0, head)}\n… [${cut} chars omitted; ask for a narrower command or a specific range] …\n${folded.slice(-tail)}`;
}
