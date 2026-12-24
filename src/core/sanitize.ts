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

/**
 * An SGR code without "conceal" (8), which hides the text that follows, and without background
 * colours (40-47, 48;…, 100-107), with which text could be drawn in its own colour: kept, they
 * would let model output hide lines in the transcript. Foreground colour arguments (`38;5;8`) are
 * left alone.
 */
function withoutConceal(sgr: string): string {
  const params        = sgr.slice(2, -1).split(/[;:]/);
  const out: string[] = [];

  for (let i = 0; i < params.length; i++) {
    const p = params[i]!;

    if (p === "38" || p === "48" || p === "58") {
      const n = params[i + 1] === "5" ? 2 : params[i + 1] === "2" ? 4 : 0;

      if (p !== "48") {
        out.push(...params.slice(i, i + 1 + n));
      }

      i += n;

      continue;
    }

    const code       = Number(p);
    const background = (code >= 40 && code <= 47) || (code >= 100 && code <= 107);

    if (p !== "8" && !background) {
      out.push(p);
    }
  }

  return out.length ? `\x1b[${out.join(";")}m` : "";
}

export function sanitizeTerminal(text: string, opts: SanitizeOptions = {}): string {
  const keepSgr = opts.keepSgr ?? true;

  return text.replace(SEQUENCES, (_m, sgr: string | undefined) => (keepSgr && sgr ? withoutConceal(sgr) : ""));
}

/** Clean a short, single-line label from an untrusted source: no escapes at all, no line breaks. */
export function cleanLabel(text: string): string {
  return sanitizeTerminal(text, { keepSgr: false }).replace(/[\n\t]+/g, " ");
}
