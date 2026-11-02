/**
 * Make untrusted text (model output, tool results, file contents shown for review) safe to
 * print to a terminal. Terminals act on escape sequences inside text: OSC 52 writes the
 * clipboard, OSC 8 makes deceptive links, OSC 0/2 change the window title, cursor movement and
 * `\r` can overwrite what is already on screen (hiding lines from a review). Bidi overrides
 * ("Trojan Source") can make text read differently from what it is.
 *
 * Everything is removed except `\n`, `\t` and, when `keepSgr` is set, plain SGR colour codes
 * (`ESC [ <digits ; :> m`).
 */
const SEQUENCES = new RegExp(
  [
    "(\\x1b\\[[0-9;:]*m)", // SGR colours (group 1; kept on request)
    "(?:\\x1b\\]|\\x9d)[^\\x07\\x9c\\x1b]*(?:\\x07|\\x9c|\\x1b\\\\)?", // OSC ... BEL/ST
    "(?:\\x1b[PX^_]|[\\x90\\x98\\x9e\\x9f])[^\\x9c\\x1b]*(?:\\x9c|\\x1b\\\\)?", // DCS/SOS/PM/APC ... ST
    "(?:\\x1b\\[|\\x9b)[0-?]*[ -/]*[@-~]?", // other CSI (cursor moves, erase, modes)
    "\\x1b[ -/]*[0-~]?", // any other escape, or a lone ESC
    "[\\x00-\\x08\\x0b-\\x1a\\x1c-\\x1f\\x7f-\\x9f]", // remaining C0 (incl. \r), DEL and C1 controls
    "[\\u202a-\\u202e\\u2066-\\u2069]", // bidi embeddings, overrides and isolates
  ].join("|"),
  "g",
);

export interface SanitizeOptions {
  /** Keep SGR colour codes (default true; off for text shown for review). */
  keepSgr?: boolean;
}

export function sanitizeTerminal(text: string, opts: SanitizeOptions = {}): string {
  const keepSgr = opts.keepSgr ?? true;

  return text.replace(SEQUENCES, (_m, sgr: string | undefined) => (keepSgr && sgr ? sgr : ""));
}
