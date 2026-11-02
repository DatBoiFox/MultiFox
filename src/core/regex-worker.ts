import { Worker } from "node:worker_threads";

/**
 * Runs an agent-supplied regular expression in a worker thread with a time limit. A pattern with
 * catastrophic backtracking (e.g. `(a+)+$`) would otherwise freeze the whole harness: the event
 * loop, the TUI and every other agent. The worker is killed when one file takes too long.
 */
const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const re = new RegExp(workerData.pattern, workerData.flags);
parentPort.on("message", ({ id, text, max }) => {
  const lines = text.split(/\\r?\\n/);
  const hits = [];
  for (let i = 0; i < lines.length && hits.length < max; i++) if (re.test(lines[i])) hits.push(i);
  parentPort.postMessage({ id, hits });
});
`;

export const REGEX_TIMEOUT_MS = 2_000;

export class RegexTimeoutError extends Error {
  constructor(ms: number) {
    super(`The regex took longer than ${ms}ms on one file (it may backtrack catastrophically). Simplify the pattern.`);
  }
}

export interface LineMatcher {
  /** 0-based indexes of the matching lines of `text`, at most `max`. */
  match(text: string, max: number): Promise<number[]>;
  close(): Promise<void>;
}

/** A matcher for one search. Throws right away for an invalid pattern. Its worker runs until closed. */
export function regexMatcher(pattern: string, flags: string, timeoutMs = REGEX_TIMEOUT_MS): LineMatcher {
  new RegExp(pattern, flags); // syntax errors surface here, in the caller's thread

  const worker = new Worker(WORKER_SOURCE, { eval: true, workerData: { pattern, flags } });

  worker.unref();

  let seq = 0;
  let dead: Error | undefined;
  const waiting = new Map<number, { resolve: (hits: number[]) => void; reject: (e: Error) => void }>();

  worker.on("message", ({ id, hits }: { id: number; hits: number[] }) => {
    waiting.get(id)?.resolve(hits);
    waiting.delete(id);
  });

  const fail = (e: Error) => {
    dead ??= e;

    for (const w of waiting.values()) {
      w.reject(e);
    }

    waiting.clear();
  };

  worker.on("error", fail);
  worker.on("exit", () => fail(dead ?? new Error("regex worker stopped")));

  return {
    match(text, max) {
      if (dead) {
        return Promise.reject(dead);
      }

      const id = ++seq;

      return new Promise<number[]>((resolve, reject) => {
        const timer = setTimeout(() => {
          const e = new RegexTimeoutError(timeoutMs);

          dead = e;
          void worker.terminate();
          fail(e);
        }, timeoutMs);

        waiting.set(id, {
          resolve: (hits) => (clearTimeout(timer), resolve(hits)),
          reject:  (e) => (clearTimeout(timer), reject(e)),
        });

        worker.postMessage({ id, text, max });
      });
    },
    async close() {
      dead ??= new Error("closed");

      await worker.terminate();
    },
  };
}
