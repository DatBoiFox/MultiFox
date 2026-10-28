import { describe, it, expect } from "vitest";
import { PassThrough } from "node:stream";
import { parseMouse, createMouseStdin, anchorAltScreen, type MouseEvent } from "../src/tui/mouse";
import { frameOrigin } from "../src/tui/Clickable";

describe("parseMouse", () => {
  it("extracts SGR presses and releases as 0-based cells", () => {
    const { events, rest, carry } = parseMouse("\x1b[<0;10;5M\x1b[<0;10;5m");

    expect(rest).toBe("");
    expect(carry).toBe("");

    expect(events).toEqual([
      { kind: "down", button: "left", x: 9, y: 4 },
      { kind: "up", button: "left", x: 9, y: 4 },
    ]);
  });

  it("reports middle/right buttons and wheel direction", () => {
    const { events } = parseMouse("\x1b[<1;1;1M\x1b[<2;1;1M\x1b[<64;3;4M\x1b[<65;3;4M");

    expect(events.map((e) => e.button)).toEqual(["middle", "right", "none", "none"]);

    expect(events.slice(2).map((e) => [e.kind, e.dir])).toEqual([
      ["wheel", "up"],
      ["wheel", "down"],
    ]);
  });

  it("leaves typed text and other key sequences alone", () => {
    const { events, rest } = parseMouse("hi\x1b[<0;2;2Mthere\x1b[A\x1b[200~paste\x1b[201~");

    expect(events).toHaveLength(1);
    expect(rest).toBe("hithere\x1b[A\x1b[200~paste\x1b[201~");
  });

  it("reports pointer motion as move events", () => {
    expect(parseMouse("\x1b[<35;6;5M\x1b[<32;5;5M").events).toEqual([
      { kind: "move", button: "none", x: 5, y: 4 },
      { kind: "move", button: "none", x: 4, y: 4 },
    ]);
  });

  it("holds back a report split across chunks but not a lone Esc", () => {
    const first = parseMouse("ab\x1b[<0;1");

    expect(first).toEqual({ events: [], rest: "ab", carry: "\x1b[<0;1" });

    const second = parseMouse(first.carry + "2;3M");

    expect(second.events).toEqual([{ kind: "down", button: "left", x: 11, y: 2 }]);
    expect(parseMouse("x\x1b")).toEqual({ events: [], rest: "x\x1b", carry: "" });
  });
});

describe("createMouseStdin", () => {
  it("passes keys through and emits mouse events", async () => {
    const real = Object.assign(new PassThrough(), {
      isTTY:      true,
      setRawMode: () => real,
    }) as unknown as NodeJS.ReadStream;

    const { stdin, events }  = createMouseStdin(real);
    const seen: MouseEvent[] = [];

    events.on("mouse", (e: MouseEvent) => seen.push(e));

    let text = "";

    stdin.on("data", (d: string) => (text += d));
    (real as unknown as PassThrough).write("a\x1b[<0;4;2M");
    (real as unknown as PassThrough).write("\x1b[<");
    (real as unknown as PassThrough).write("64;1;1Mb");
    await new Promise((r) => setTimeout(r, 10));
    expect(text).toBe("ab");
    expect(seen.map((e) => e.kind)).toEqual(["down", "wheel"]);
    expect(stdin.isTTY).toBe(true);
    expect(typeof stdin.setRawMode).toBe("function");
  });
});

describe("anchorAltScreen", () => {
  it("homes the cursor right after entering the alternate screen and passes other writes through", () => {
    let written = "";

    const fake = Object.assign(new PassThrough(), {
      columns: 80,
      rows:    24,
      isTTY:   true,
    }) as unknown as NodeJS.WriteStream;

    (fake as unknown as PassThrough).on("data", (d: Buffer) => (written += d.toString()));

    const out = anchorAltScreen(fake);

    out.write("\x1b[?1049h\x1b[?25l");
    out.write("frame");
    expect(written).toBe("\x1b[?1049h\x1b[H\x1b[?25lframe");
    expect(out.rows).toBe(24);
    expect(out.isTTY).toBe(true);
  });
});

describe("frameOrigin", () => {
  it("pins alternate-screen frames to the top unless they overflow", () => {
    expect(frameOrigin(29, 30, true)).toBe(0);
    expect(frameOrigin(30, 30, true)).toBe(0);
    expect(frameOrigin(33, 30, true)).toBe(-3);
  });

  it("puts main-screen frames at the bottom, above Ink's trailing newline", () => {
    expect(frameOrigin(20, 30, false)).toBe(9);
    expect(frameOrigin(30, 30, false)).toBe(0);
  });
});
