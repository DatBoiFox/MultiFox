import { describe, it, expect } from "vitest";
import { ThinkTagSplitter } from "../src/providers/think-tags";

/** Feed chunks and merge neighbouring parts of the same kind. */
function run(chunks: string[]) {
  const s = new ThinkTagSplitter();
  const parts = [...chunks.flatMap((c) => s.push(c)), ...s.flush()];
  const out: Array<{ kind: string; text: string }> = [];

  for (const p of parts) {
    const last = out.at(-1);

    if (last?.kind === p.kind) {
      last.text += p.text;
    } else {
      out.push({ ...p });
    }
  }

  return out;
}

describe("Inline <think> tags", () => {
  it("splits thinking from the answer", () => {
    expect(run(["<think>Try 7.</think>Prime."])).toEqual([
      { kind: "thinking", text: "Try 7." },
      { kind: "text", text: "Prime." },
    ]);
  });

  it("handles tags split across chunks", () => {
    expect(run(["<th", "ink>Try", " 7.</th", "ink", ">Pri", "me."])).toEqual([
      { kind: "thinking", text: "Try 7." },
      { kind: "text", text: "Prime." },
    ]);
  });

  it("leaves text without tags alone, including a trailing '<'", () => {
    expect(run(["a < b and ", "c <"])).toEqual([{ kind: "text", text: "a < b and c <" }]);
  });
});
