import { describe, it, expect, beforeAll } from "vitest";
import { EventEmitter } from "node:events";

// Hover is only visible as a background colour, so render with colours on.
process.env.FORCE_COLOR = "3";

const HOVER_BG = "48;2;74;45;18"; // theme.hover #4a2d12

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("Hover", () => {
  let mods: {
    render: typeof import("ink-testing-library").render;
    ink: typeof import("ink");
    C: typeof import("../src/tui/Clickable");
  };

  beforeAll(async () => {
    mods = {
      render: (await import("ink-testing-library")).render,
      ink:    await import("ink"),
      C:      await import("../src/tui/Clickable"),
    };
  });

  it("highlights the clickable under the pointer, not plain text or handler-less boxes", async () => {
    const { render, ink, C } = mods;
    const events             = new EventEmitter();

    const { lastFrame } = render(
      <C.MouseProvider events={events}>
        <ink.Text>header</ink.Text>
        <C.Clickable onClick={() => undefined}>
          <ink.Text>[button]</ink.Text>
        </C.Clickable>
        <C.Clickable>
          <ink.Text>[inert]</ink.Text>
        </C.Clickable>
      </C.MouseProvider>,
    );

    await wait(30);

    const move = async (x: number, y: number) => {
      events.emit("mouse", { kind: "move", button: "none", x, y });
      await wait(30);
    };

    const lit = (text: string) =>
      lastFrame()!
        .split("\n")
        .find((l) => l.includes(text))!
        .includes(HOVER_BG);

    expect(lit("[button]")).toBe(false);
    await move(2, 1);
    expect(lit("[button]")).toBe(true);
    await move(2, 2);
    expect(lit("[button]")).toBe(false);
    expect(lit("[inert]")).toBe(false);
    await move(2, 0);
    expect(lit("header")).toBe(false);
  });
});
