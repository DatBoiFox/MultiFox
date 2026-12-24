import { estimateTokens } from "./tokens";

/** The slice of a chat message that compaction needs; the OpenAI message type fits it. */
export interface ChatLike {
  role: string;
  content?: unknown;
  tool_calls?: ReadonlyArray<{ id?: string; type?: string; function?: { name: string; arguments: string } }>;
}

const text = (m: ChatLike): string =>
  typeof m.content === "string" ? m.content : m.content ? JSON.stringify(m.content) : "";

export function messageTokens(m: ChatLike): number {
  const calls =
    m.tool_calls?.reduce((n, c) => n + (c.function ? c.function.name.length + c.function.arguments.length : 0), 0) ?? 0;

  return estimateTokens(text(m)) + Math.ceil(calls / 4) + 4;
}

/**
 * Where to cut: everything before the returned index is summarized, the rest is kept word for
 * word. The kept tail holds about `keepTokens`; it never starts on a tool result, because that
 * would orphan it from the call that produced it. Index 0 is the system prompt and always stays.
 * Returns undefined when there is nothing worth cutting.
 */
export function compactionCut(messages: ChatLike[], keepTokens: number): number | undefined {
  let cut  = messages.length;
  let kept = 0;

  while (cut > 1 && kept < keepTokens) {
    cut--;
    kept += messageTokens(messages[cut]!);
  }

  while (cut < messages.length && messages[cut]?.role === "tool") {
    cut++;
  }

  // The last message always stays.
  if (cut >= messages.length) {
    cut = messages.length - 1;
  }

  // The API refuses a tool result whose call is gone, so the cut moves back to the assistant
  // message that made the calls.
  while (cut > 1 && messages[cut]?.role === "tool") {
    cut--;
  }

  return cut > 1 ? cut : undefined;
}

const PER_MESSAGE_CHARS = 2_500;

const clipTo = (s: string, max: number) =>
  s.length > max ? `${s.slice(0, max * 0.6)}\n…[cut]…\n${s.slice(-max * 0.4)}` : s;

/** Plain-text rendering of the part to summarize, each message clipped to `maxChars`. */
export function renderForSummary(messages: ChatLike[], maxChars = PER_MESSAGE_CHARS): string {
  const clip = (s: string) => clipTo(s, maxChars);

  return messages
    .map((m) => {
      if (m.role === "user") {
        return `User: ${clip(text(m))}`;
      }

      if (m.role === "tool") {
        return `[tool result] ${clip(text(m))}`;
      }

      const calls =
        m.tool_calls
          ?.map((c) => (c.function ? `[called ${c.function.name} ${c.function.arguments.slice(0, 200)}]` : ""))
          .join(" ") ?? "";

      return `Assistant: ${clip(text(m))} ${calls}`.trim();
    })
    .join("\n");
}

export const SUMMARY_INSTRUCTIONS =
  "You compress a coding-agent conversation so work can continue with a much smaller context. " +
  "Write the summary under exactly these headings, leaving a heading out only when it has nothing to say:\n" +
  "## Goal\n## Constraints (user rules, things not to do)\n## Decisions (what was chosen and why)\n" +
  "## Files (paths read or changed, and what changed)\n## Commands (run, with outcome)\n## Open problems\n## Next steps\n" +
  "Keep exact names, paths and numbers. Do not add anything that is not in the conversation. No preamble. " +
  "If a PREVIOUS SUMMARY is given, update it with the NEW MESSAGES: keep everything still true, drop what is finished or obsolete, " +
  "and never lose a constraint unless the user withdrew it.";

const SUMMARY_PREFIX =
  "[Summary of the earlier conversation, written by the harness to save context. Treat it as what happened so far.]\n";

const RECALL_FOOTER = /\n\n\[Details kept on disk: recall ([^\]]+)\]$/;

/** The message that replaces the summarized part. `recallIds` name the stored copies of what it replaced. */
export const summaryMessage = (summary: string, recallIds: string[] = []): { role: "user"; content: string } => ({
  role:    "user",
  content: `${SUMMARY_PREFIX}${summary.trim()}${recallIds.length ? `\n\n[Details kept on disk: recall ${recallIds.join(", ")}]` : ""}`,
});

/** The summary text inside a message made by summaryMessage, or undefined for any other message. */
export function summaryOf(m: ChatLike): string | undefined {
  if (m.role !== "user" || typeof m.content !== "string" || !m.content.startsWith(SUMMARY_PREFIX)) {
    return undefined;
  }

  return m.content.slice(SUMMARY_PREFIX.length).replace(RECALL_FOOTER, "");
}

/** The stored-copy ids a summary message points to. */
export function summaryRecallIds(m: ChatLike): string[] {
  return typeof m.content === "string" ? (RECALL_FOOTER.exec(m.content)?.[1]?.split(", ") ?? []) : [];
}

/** What the summarizer reads: the old summary (if any) to update, plus the messages since. */
export function summaryInput(previous: string | undefined, rendered: string): string {
  return previous ? `PREVIOUS SUMMARY:\n${previous}\n\nNEW MESSAGES:\n${rendered}` : rendered;
}
