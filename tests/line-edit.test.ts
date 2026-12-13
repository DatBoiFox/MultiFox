import { describe, it, expect } from "vitest";
import { editLine, wordLeft, wordRight, type LineState } from "../src/tui/PromptLine";
import { remapKeys } from "../src/tui/mouse";

const none = {
  leftArrow:  false,
  rightArrow: false,
  backspace:  false,
  delete:     false,
  home:       false,
  end:        false,
  ctrl:       false,
  meta:       false,
};

/** A line with the cursor at the "|" mark. */
const at = (s: string): LineState => ({ value: s.replace("|", ""), cursor: s.indexOf("|") });

const show = (state: LineState | undefined) =>
  state && state.value.slice(0, state.cursor) + "|" + state.value.slice(state.cursor);

const press = (line: string, key: Partial<typeof none>, input = "") =>
  show(editLine(at(line), input, { ...none, ...key }));

describe("word editing", () => {
  it("finds word boundaries around the cursor", () => {
    expect(wordLeft("foo bar  baz", 9)).toBe(4);
    expect(wordLeft("foo", 0)).toBe(0);
    expect(wordRight("foo bar  baz", 3)).toBe(7);
    expect(wordRight("foo", 3)).toBe(3);
  });

  it("deletes the word to the left with Alt/Ctrl+Backspace and Ctrl+W", () => {
    expect(press("hello big world|", { backspace: true, meta: true })).toBe("hello big |");
    expect(press("hello big |world", { backspace: true, ctrl: true })).toBe("hello |world");
    expect(press("hello big world|", { ctrl: true }, "w")).toBe("hello big |");
    expect(press("|hello", { backspace: true, meta: true })).toBe("|hello");
  });

  it("deletes the word to the right with Ctrl+Delete", () => {
    expect(press("hello| big world", { delete: true, ctrl: true })).toBe("hello| world");
    expect(press("hello big|", { delete: true, ctrl: true })).toBe("hello big|");
  });

  it("deletes one character forward with Delete and back with Backspace", () => {
    expect(press("ab|cd", { delete: true })).toBe("ab|d");
    expect(press("ab|cd", { backspace: true })).toBe("a|cd");
    expect(press("abcd|", { delete: true })).toBe("abcd|");
  });

  it("jumps by words with Ctrl+Left/Right", () => {
    expect(press("hello big wor|ld", { leftArrow: true, ctrl: true })).toBe("hello big |world");
    expect(press("hel|lo big world", { rightArrow: true, ctrl: true })).toBe("hello| big world");
    expect(press("hel|lo", { leftArrow: true })).toBe("he|llo");
  });

  it("turns Ctrl+Backspace (BS) into Alt+Backspace (ESC DEL)", () => {
    expect(remapKeys("\x08")).toBe("\x1b\x7f");
    expect(remapKeys("\x08\x08")).toBe("\x1b\x7f\x1b\x7f");
    expect(remapKeys("\x7f")).toBe("\x7f");
    expect(remapKeys("\x1b\x08")).toBe("\x1b\x08");
    expect(remapKeys("plain text")).toBe("plain text");
  });
});
