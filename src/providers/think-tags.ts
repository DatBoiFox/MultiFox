/**
 * Splits streamed text into answer and thinking for models that write their reasoning inline as
 * <think>…</think> (DeepSeek-R1, Qwen3 and others on Ollama, LM Studio, vLLM). Tags may be split
 * across chunks, so a possible partial tag at the end of a chunk is held back until the next one.
 */
export class ThinkTagSplitter {
  private inside = false;
  private held = "";

  /** Feed one chunk; returns the parts in order. */
  push(chunk: string): Array<{ kind: "text" | "thinking"; text: string }> {
    const out: Array<{ kind: "text" | "thinking"; text: string }> = [];
    let buf = this.held + chunk;

    this.held = "";

    while (buf) {
      const tag = this.inside ? "</think>" : "<think>";
      const at  = buf.indexOf(tag);

      if (at >= 0) {
        this.add(out, buf.slice(0, at));
        buf         = buf.slice(at + tag.length);
        this.inside = !this.inside;

        continue;
      }

      // Hold back a tail that could be the start of the tag.
      let keep = 0;

      for (let n = Math.min(tag.length - 1, buf.length); n > 0; n--) {
        if (tag.startsWith(buf.slice(-n))) {
          keep = n;
          break;
        }
      }

      this.add(out, buf.slice(0, buf.length - keep));
      this.held = buf.slice(buf.length - keep);
      break;
    }

    return out;
  }

  /** The end of the stream: whatever was held back is plain content. */
  flush(): Array<{ kind: "text" | "thinking"; text: string }> {
    const out: Array<{ kind: "text" | "thinking"; text: string }> = [];

    this.add(out, this.held);
    this.held = "";

    return out;
  }

  private add(out: Array<{ kind: "text" | "thinking"; text: string }>, text: string): void {
    if (text) {
      out.push({ kind: this.inside ? "thinking" : "text", text });
    }
  }
}
