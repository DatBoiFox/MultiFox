import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { readTask, type ReadResult, type ReadTask } from "./item-scan";
import type { ScanReply, ScanRequest } from "./scan-worker";

/**
 * Runs the reads of a capability scan in a worker thread (scan-worker.ts), so a scan never holds up
 * typing or the TUI. One worker serves the session: it keeps the process alive only while it has
 * work, and stops after a minute without any. When it can't start or stops working, the items are
 * read on the main thread instead: a missing worker never stops a scan.
 *
 * `MULTIFOX_SCAN_WORKER=0` reads on the main thread (the tests set it).
 */

const IDLE_MS = 60_000;

let worker: Worker | undefined;

/** The worker failed: the rest of the session reads on the main thread. */
let broken = false;
let seq    = 0;
let idle: NodeJS.Timeout | undefined;
const waiting = new Map<number, { resolve: (r: ReadResult[]) => void; reject: (e: Error) => void }>();

/** Read and check every task, in a worker when one can run, in the same order as `tasks`. */
export async function readTasks(tasks: ReadTask[]): Promise<ReadResult[]> {
  if (!tasks.length) {
    return [];
  }

  if (process.env.MULTIFOX_SCAN_WORKER !== "0" && !broken) {
    try {
      return await readInWorker(tasks);
    } catch {
      // read here instead
    }
  }

  return tasks.map(readTask);
}

/** The worker's file. From source (`npm run dev`, tests) it is the .ts file, loaded through tsx. */
function workerOptions(): { url: URL; execArgv?: string[] } {
  if (!import.meta.url.endsWith(".ts")) {
    // Built: dist/scan-worker.js, next to the bundle.
    return { url: new URL("./scan-worker.js", import.meta.url) };
  }

  const url = new URL("./scan-worker.ts", import.meta.url);

  // Started by tsx: the worker inherits its loader.
  if (process.execArgv.some((a) => a.includes("tsx"))) {
    return { url };
  }

  const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

  return { url, execArgv: ["--import", tsx] };
}

function start(): Worker {
  if (worker) {
    return worker;
  }

  const { url, execArgv } = workerOptions();
  const w                 = new Worker(url, execArgv ? { execArgv } : {});

  w.unref();

  const fail = (e: Error) => {
    if (worker === w) {
      worker = undefined;
    }

    for (const p of waiting.values()) {
      p.reject(e);
    }

    waiting.clear();
  };

  w.on("message", (reply: ScanReply) => {
    const p = waiting.get(reply.id);

    waiting.delete(reply.id);

    if ("error" in reply) {
      p?.reject(new Error(reply.error));
    } else {
      p?.resolve(reply.results);
    }

    rest(w);
  });

  w.on("error", (e) => {
    broken = true;
    fail(e);
  });

  w.on("exit", () => fail(new Error("the scan worker stopped")));
  worker = w;

  return w;
}

/** Nothing waiting: let the process exit without it, and stop it after a while. */
function rest(w: Worker): void {
  if (waiting.size) {
    return;
  }

  w.unref();
  clearTimeout(idle);
  idle = setTimeout(() => void stopScanWorker(), IDLE_MS);
  idle.unref();
}

/** Read the tasks in the worker. Rejects when the worker can't do it (the caller reads them itself). */
export function readInWorker(tasks: ReadTask[]): Promise<ReadResult[]> {
  let w: Worker;

  try {
    w = start();
  } catch (e) {
    broken = true;

    return Promise.reject(e instanceof Error ? e : new Error(String(e)));
  }

  const id = ++seq;

  clearTimeout(idle);

  // A scan under way keeps the process alive, so a headless run never ends in the middle of it.
  w.ref();

  return new Promise<ReadResult[]>((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    w.postMessage({ id, tasks } satisfies ScanRequest);
  });
}

/** Whether a worker is running (idle or busy). */
export function scanWorkerRunning(): boolean {
  return worker !== undefined;
}

/** Stop the worker (idle, or the tests); the next scan starts a new one. */
export async function stopScanWorker(): Promise<void> {
  clearTimeout(idle);

  const w = worker;

  worker = undefined;

  await w?.terminate();
}
