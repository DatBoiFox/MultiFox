import type { TranscriptEntry } from "./types";

/** Characters of earlier conversation to carry over when the new model's window is unknown (about 15k tokens). */
export const DEFAULT_HANDOFF_CHARS = 60_000;

const oneLine = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s).replace(/\s+/g, " ").trim();

function render(e: TranscriptEntry): string | undefined {
  switch (e.kind) {
    case "user":
      return `User: ${e.text}`;
    case "assistant":
      return `Assistant: ${e.text}`;
    case "message":
      return `Message from ${String(e.meta?.from ?? "another agent")}: ${e.text}`;
    case "tool_call":
      return `[used tool ${e.text}${e.meta?.input ? ` ${oneLine(JSON.stringify(e.meta.input), 120)}` : ""}]`;
    default:
      return undefined;
  }
}

export interface Handoff {
  /** Text to put in front of the next prompt; empty when there was no conversation. */
  text: string;

  /** Older turns did not fit and were left out. */
  truncated: boolean;

  /** Rough size of the whole conversation in tokens (4 characters each). */
  fullTokens: number;
}

/**
 * Render the conversation so far as plain text for a different provider, which cannot
 * resume the previous provider's session. The newest turns are kept when it has to be cut.
 */
export function buildHandoff(
  entries: TranscriptEntry[],
  from: string,
  maxChars = DEFAULT_HANDOFF_CHARS,
  why = "after a model switch",
): Handoff {
  const lines     = entries.map(render).filter((l): l is string => Boolean(l));
  const fullChars = lines.reduce((n, l) => n + l.length + 1, 0);

  if (!lines.length) {
    return { text: "", truncated: false, fullTokens: 0 };
  }

  const kept: string[] = [];
  let used             = 0;

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;

    if (used + line.length > maxChars) {
      // A single turn bigger than the whole budget: keep its start.
      if (!kept.length) {
        kept.push(`${line.slice(0, maxChars)}…`);
      }

      break;
    }

    kept.push(line);
    used += line.length + 1;
  }

  const truncated = kept.length < lines.length;
  const header    = `[Earlier conversation, carried over from ${from} ${why}${truncated ? " (older turns left out)" : ""}. Treat it as context and continue from here.]`;

  return { text: `${header}\n${kept.reverse().join("\n")}`, truncated, fullTokens: Math.ceil(fullChars / 4) };
}
