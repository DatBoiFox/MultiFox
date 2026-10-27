import type { ProviderAdapter, ProviderContext, ProviderSession } from "./provider";
import { runPortable } from "./portable";

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);

    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(new Error("interrupted"));
      },
      { once: true },
    );
  });

/**
 * Offline provider for demos and tests. It "thinks", calls a fake tool, reports progress
 * through the real harness tools, and echoes a summary of the prompt.
 * Speed is controlled by MULTIFOX_MOCK_SPEED (ms per step, default 400).
 */
class MockSession implements ProviderSession {
  private abort = new AbortController();
  constructor(private ctx: ProviderContext) {}

  async send(prompt: string): Promise<void> {
    this.abort = new AbortController();

    const { signal } = this.abort;
    const step       = Number(process.env.MULTIFOX_MOCK_SPEED ?? 400);
    const ctx        = this.ctx;
    const progress   = ctx.tools.find((t) => t.name === "report_progress");

    try {
      ctx.emit({ type: "status", state: "thinking" });
      ctx.emit({ type: "thinking", text: `Planning how to handle: ${prompt.slice(0, 80)}` });

      await sleep(step, signal);

      const steps = ["Reading the project", "Drafting changes", "Checking the result"];

      for (let i = 0; i < steps.length; i++) {
        const id = `mock-${Date.now()}-${i}`;

        ctx.emit({ type: "tool_call", id, name: "read", input: { path: ctx.cwd } });
        ctx.emit({ type: "status", state: "tool", detail: steps[i] });

        await sleep(step, signal);

        ctx.emit({ type: "tool_result", id, name: "read", output: `${steps[i]}: ok` });

        if (progress) {
          await runPortable(progress, { percent: Math.round(((i + 1) / steps.length) * 100), note: steps[i] });
        }
      }

      const reply = `🦊 Mock agent **${ctx.agentName}** finished.\nYou said: "${prompt.slice(0, 200)}"`;

      for (const chunk of reply.match(/.{1,12}/gs) ?? []) {
        ctx.emit({ type: "text", text: chunk, delta: true });

        await sleep(Math.max(10, step / 20), signal);
      }

      ctx.emit({ type: "usage", inputTokens: prompt.length, outputTokens: reply.length, costUsd: 0 });
      ctx.emit({ type: "turn_done", result: reply });
    } catch (err) {
      if (signal.aborted) {
        ctx.emit({ type: "turn_done", result: "(interrupted)" });
      } else {
        throw err;
      }
    }
  }

  async setModel(): Promise<void> {}

  async interrupt(): Promise<void> {
    this.abort.abort();
  }

  async close(): Promise<void> {
    this.abort.abort();
  }
}

export const mockAdapter: ProviderAdapter = {
  type: "mock",
  async createSession(ctx) {
    return new MockSession(ctx);
  },
  async listModels() {
    return ["mock-fox-1"];
  },
  async test() {
    return "mock provider OK";
  },
};
