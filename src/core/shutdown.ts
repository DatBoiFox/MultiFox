/**
 * Cleanup on every way out of MultiFox: `/quit` and the end of `multifox run` call runShutdown
 * themselves; SIGINT, SIGTERM, SIGHUP (on Windows also the console window closing) and uncaught
 * errors run it here. The `exit` event cannot wait for anything, so it only runs the synchronous
 * fallbacks (e.g. a detached `sbx stop`) of cleanups that did not finish.
 */

type Cleanup = () => Promise<void> | void;

interface Entry {
  cleanup: Cleanup;
  fallback?: () => void;
  done: boolean;
}

const entries = new Set<Entry>();
let installed = false;
let running: Promise<void> | undefined;

/** Windows gives a closing console window only a few seconds. */
const HANGUP_MS  = 3000;
const DEFAULT_MS = 10_000;

/** Register a cleanup (and its sync fallback for the `exit` event). Returns an unregister function. */
export function onShutdown(cleanup: Cleanup, fallback?: () => void): () => void {
  install();

  const e: Entry = { cleanup, fallback, done: false };

  entries.add(e);

  return () => void entries.delete(e);
}

/** Run every cleanup once, at most `timeoutMs` long. */
export function runShutdown(timeoutMs = DEFAULT_MS): Promise<void> {
  running ??= (async () => {
    const all = Promise.allSettled(
      [...entries].map(async (e) => {
        await e.cleanup();

        e.done = true;
      }),
    );

    let timer: NodeJS.Timeout | undefined;

    await Promise.race([all, new Promise<void>((r) => (timer = setTimeout(r, timeoutMs)))]);

    clearTimeout(timer);
  })();

  return running;
}

function install(): void {
  if (installed) {
    return;
  }

  installed = true;

  const bye = (code: number, ms: number) => () => {
    void runShutdown(ms).finally(() => process.exit(code));
  };

  process.once("SIGINT", bye(130, DEFAULT_MS));
  process.once("SIGTERM", bye(143, DEFAULT_MS));
  process.once("SIGHUP", bye(129, HANGUP_MS));

  if (process.platform === "win32") {
    process.once("SIGBREAK", bye(131, HANGUP_MS));
  }

  process.once("uncaughtException", (err) => {
    process.stderr.write(`✖ ${err.stack ?? err.message}\n`);
    bye(1, DEFAULT_MS)();
  });

  process.on("exit", () => {
    for (const e of entries) {
      if (!e.done) {
        try {
          e.fallback?.();
        } catch {
          // exiting anyway
        }
      }
    }
  });
}
