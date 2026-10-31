/** Cheap topic-shift detection: how much a new prompt overlaps with what the conversation was about. */

const STOP = new Set(
  "the and for are but not you your with this that have has was were will would can could should from into about what when where which who how why please just then than them they their there here some any all out our its it's don't dont let make need want like also more get got use using does did done yes yeah okay sure thanks thank now still too very".split(
    " ",
  ),
);

export function topicWords(text: string): Set<string> {
  const words = text.toLowerCase().match(/[a-z0-9_./-]{3,}/g) ?? [];

  return new Set(words.filter((w) => !STOP.has(w)));
}

/** Share of the smaller word set found in the other (0..1). */
export function overlap(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) {
    return 0;
  }

  let hit = 0;

  for (const w of a) {
    if (b.has(w)) {
      hit++;
    }
  }

  return hit / Math.min(a.size, b.size);
}

export interface TopicInput {
  prompt: string;

  /** Recent user prompts and the last assistant reply, oldest first. */
  recent: string[];

  /** Earlier user turns in this conversation. */
  userTurns: number;

  /** Size of the conversation so far in tokens (0 when unknown). */
  contextTokens: number;
}

/** Below this overlap, a prompt reads as a new topic. */
export const TOPIC_SHIFT_BELOW = 0.08;

const MIN_TURNS          = 3;
const MIN_CONTEXT_TOKENS = 6_000;
const MIN_WORDS          = 5;

/** True when the prompt looks unrelated to a conversation that is big enough for a fresh start to pay off. */
export function looksLikeNewTopic(input: TopicInput): boolean {
  if (input.userTurns < MIN_TURNS || input.contextTokens < MIN_CONTEXT_TOKENS) {
    return false;
  }

  const words = topicWords(input.prompt);

  if (words.size < MIN_WORDS) {
    return false;
  }

  return overlap(words, topicWords(input.recent.join("\n"))) < TOPIC_SHIFT_BELOW;
}
