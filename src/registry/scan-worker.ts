import { parentPort } from "node:worker_threads";
import { readTask, type ReadResult, type ReadTask } from "./item-scan";

/**
 * The scan worker: reads and checks the items of the capability registry it is sent, so a scan
 * never holds up the main thread (typing, the TUI). scan-runner.ts starts it.
 */

export interface ScanRequest {
  id: number;
  tasks: ReadTask[];
}

export type ScanReply = { id: number; results: ReadResult[] } | { id: number; error: string };

parentPort?.on("message", ({ id, tasks }: ScanRequest) => {
  let reply: ScanReply;

  try {
    reply = { id, results: tasks.map(readTask) };
  } catch (e) {
    // The main thread reads them itself, so the error shows up the way it would without a worker.
    reply = { id, error: e instanceof Error ? e.message : String(e) };
  }

  parentPort!.postMessage(reply);
});
