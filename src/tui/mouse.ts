import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { appendFileSync } from "node:fs";

/** Debug trace of raw input, parsed events and hit-testing, written only when MULTIFOX_MOUSE_LOG names a file. */
export function mouseLog(message: string): void {
  const file = process.env.MULTIFOX_MOUSE_LOG;

  if (!file) {
    return;
  }

  try {
    appendFileSync(file, `${new Date().toISOString().slice(11, 23)} ${message}\n`);
  } catch {
    // a failing trace is ignored
  }
}

/**
 * One trace line for a chunk of input. Keystrokes are logged by length only, so prompts and pasted
 * keys never end up in the log.
 */
export function describeInput(parsed: { events: MouseEvent[]; rest: string }): string {
  const mouse = parsed.events.map(
    (e) => `${e.kind}${e.kind === "wheel" ? `:${e.dir}` : e.kind === "move" ? "" : `:${e.button}`}@${e.x},${e.y}`,
  );

  const keys = parsed.rest ? ` + <${Buffer.byteLength(parsed.rest)} bytes of key input>` : "";

  return `input ${parsed.events.length} mouse event(s)${mouse.length ? ` [${mouse.join(" ")}]` : ""}${keys}`;
}

/** A terminal mouse event in 0-based screen cells. */
export interface MouseEvent {
  kind: "down" | "up" | "wheel" | "move";
  button: "left" | "middle" | "right" | "none";
  dir?: "up" | "down";
  x: number;
  y: number;
}

// SGR (1006) reports: ESC [ < button ; col ; row (M = press, m = release)
const SGR = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;

// A report cut off at the end of a chunk; held back until the rest arrives.
const PARTIAL = /\x1b(?:\[(?:<[\d;]*)?)?$/;

/** Splits mouse reports out of a chunk of terminal input. `carry` is the incomplete tail to prepend to the next chunk. */
export function parseMouse(chunk: string): { events: MouseEvent[]; rest: string; carry: string } {
  const events: MouseEvent[] = [];

  const rest = chunk.replace(SGR, (_m, b: string, col: string, row: string, final: string) => {
    const code = Number(b);
    const x    = Number(col) - 1;
    const y    = Number(row) - 1;

    // Motion (bit 32), with or without a button held; only used for hover.
    if (code & 32) {
      events.push({ kind: "move", button: "none", x, y });
    } else if (code & 64) {
      events.push({ kind: "wheel", button: "none", dir: (code & 1) === 0 ? "up" : "down", x, y });
    } else {
      events.push({
        kind:   final === "M" ? "down" : "up",
        button: (["left", "middle", "right"] as const)[code & 3] ?? "none",
        x,
        y,
      });
    }

    return "";
  });

  // A lone trailing ESC is the Esc key far more often than a split report; only hold back "ESC[" and "ESC[<…".
  const tail = PARTIAL.exec(rest);

  if (tail && tail[0] !== "\x1b") {
    return { events, rest: rest.slice(0, tail.index), carry: tail[0] };
  }

  return { events, rest, carry: "" };
}

export interface MouseStdin {
  /** Hand this to Ink's render({ stdin }); it sees the terminal input without mouse reports. */
  stdin: NodeJS.ReadStream;

  /** Emits "mouse" with a MouseEvent. */
  events: EventEmitter;
}

/**
 * Ctrl+Backspace sends BS (0x08) where plain Backspace sends DEL (0x7f), but Ink reports both as a
 * bare `backspace`. Turn BS into ESC DEL (Alt+Backspace) so the prompt can delete a word.
 */
export function remapKeys(text: string): string {
  return text.replace(/(?<!\x1b)\x08/g, "\x1b\x7f");
}

/** Wraps a TTY stdin, strips mouse reports from it and emits them as events. */
export function createMouseStdin(real: NodeJS.ReadStream): MouseStdin {
  const events = new EventEmitter();
  const out    = new PassThrough({ encoding: "utf8" }) as PassThrough & Record<string, unknown>;
  let carry    = "";
  let flushTimer: NodeJS.Timeout | undefined;

  const push = (text: string) => {
    if (text) {
      out.write(text);
    }
  };

  real.setEncoding("utf8");

  real.on("data", (data: string | Buffer) => {
    clearTimeout(flushTimer);

    const parsed = parseMouse(carry + data.toString());

    if (parsed.rest || parsed.events.some((e) => e.kind !== "move")) {
      mouseLog(describeInput(parsed));
    }

    carry = parsed.carry;
    push(remapKeys(parsed.rest));

    for (const e of parsed.events) {
      events.emit("mouse", e);
    }

    // If the rest never comes it was a real key sequence; let Ink have it.
    if (carry) {
      flushTimer = setTimeout(() => {
        push(carry);
        carry = "";
      }, 50);
    }
  });

  Object.assign(out, {
    isTTY: real.isTTY,
    setRawMode: (on: boolean) => {
      real.setRawMode?.(on);

      return out;
    },
    ref: () => {
      real.ref?.();
      real.resume();

      return out;
    },
    unref: () => {
      real.unref?.();

      return out;
    },
  });

  return { stdin: out as unknown as NodeJS.ReadStream, events };
}

const ENTER_ALT_SCREEN = "\x1b[?1049h";

/**
 * Ink draws relative to wherever the cursor was when it switched to the alternate screen,
 * so the frame can sit a few rows down. Homing the cursor there pins the frame to row 0,
 * which is what click hit-testing assumes.
 */
export function anchorAltScreen(stdout: NodeJS.WriteStream): NodeJS.WriteStream {
  return new Proxy(stdout, {
    get(target, prop) {
      if (prop === "write") {
        return (chunk: unknown, ...rest: unknown[]) =>
          (target.write as (...a: unknown[]) => boolean)(
            typeof chunk === "string" && chunk.includes(ENTER_ALT_SCREEN)
              ? chunk.replace(ENTER_ALT_SCREEN, `${ENTER_ALT_SCREEN}\x1b[H`)
              : chunk,
            ...rest,
          );
      }

      const value = Reflect.get(target, prop, target);

      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

// 1000: presses, releases and the wheel; 1003: pointer motion (hover); 1006: SGR coordinates (no 223-column limit).
const ENABLE  = "\x1b[?1000h\x1b[?1003h\x1b[?1006h";
const DISABLE = "\x1b[?1006l\x1b[?1003l\x1b[?1000l";

/** Turns on mouse reporting and makes sure it is turned off however the process ends. */
export function enableMouse(stdout: NodeJS.WriteStream): () => void {
  let on = true;

  const disable = () => {
    if (!on) {
      return;
    }

    on = false;
    stdout.write(DISABLE);
  };

  stdout.write(ENABLE);

  mouseLog(
    `mouse reporting on · ${stdout.columns}x${stdout.rows} · TERM=${process.env.TERM ?? "-"} TERM_PROGRAM=${process.env.TERM_PROGRAM ?? "-"} WT_SESSION=${process.env.WT_SESSION ? "yes" : "no"}`,
  );

  process.once("exit", disable);

  return disable;
}
