import type { TranscriptEntry } from "./types";

export interface TurnRef {
  /** 1-based number of the user prompt in the visible transcript. */
  turn: number;

  /** Position of that prompt in the transcript array. */
  index: number;
  text: string;
  ts: number;
}

/** The user's prompts in the transcript, oldest first. Messages from other agents are not turns. */
export function turnsOf(entries: readonly TranscriptEntry[]): TurnRef[] {
  const out: TurnRef[] = [];

  entries.forEach((e, index) => {
    if (e.kind === "user") {
      out.push({ turn: out.length + 1, index, text: e.text, ts: e.ts });
    }
  });

  return out;
}

/**
 * Find the turn a rewind or branch should stop before. No number means the latest turn.
 * Throws a message for the user when there is no such turn.
 */
export function pickTurn(entries: readonly TranscriptEntry[], turn?: number): TurnRef {
  const turns = turnsOf(entries);

  if (!turns.length) {
    throw new Error("There is no conversation to go back in yet");
  }

  if (turn === undefined) {
    return turns[turns.length - 1]!;
  }

  const found = turns.find((t) => t.turn === turn);

  if (!found) {
    throw new Error(`There is no turn ${turn}. This conversation has turns 1-${turns.length}`);
  }

  return found;
}

/** Parse a turn number argument ("3"); undefined when there is none. */
export function parseTurn(arg: string | undefined): number | undefined {
  if (arg === undefined) {
    return undefined;
  }

  if (!/^\d{1,6}$/.test(arg) || Number(arg) < 1) {
    throw new Error(`'${arg}' is not a turn number. Use /rewind to pick one from a list`);
  }

  return Number(arg);
}

/** One line of a prompt for lists and notices. */
export const preview = (text: string, max = 70): string => {
  const one = text.replace(/\s+/g, " ").trim();

  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};
