import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** Isolated project dir + MULTIFOX_HOME for a test. */
export function tempEnv(): { project: string; home: string; cleanup: () => void } {
  const root    = mkdtempSync(join(tmpdir(), "mfox-test-"));
  const project = join(root, "project");
  const home    = join(root, "home");
  const prev    = process.env.MULTIFOX_HOME;

  process.env.MULTIFOX_HOME = home;

  return {
    project,
    home,
    cleanup: () => {
      if (prev === undefined) {
        delete process.env.MULTIFOX_HOME;
      } else {
        process.env.MULTIFOX_HOME = prev;
      }

      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        // Windows may hold handles briefly
      }
    },
  };
}

export type ScriptedReply = { text?: string; toolCalls?: Array<{ name: string; args: Record<string, unknown> }> };

/**
 * Minimal OpenAI-compatible /chat/completions server that streams scripted replies.
 * `script` receives the request body and returns the next reply.
 */
export async function fakeOpenAI(
  script: (body: any) => ScriptedReply,
): Promise<{ url: string; requests: any[]; close: () => Promise<void> }> {
  const requests: any[] = [];

  const server: Server = createServer((req, res) => {
    let raw = "";

    req.on("data", (c) => (raw += c));

    req.on("end", () => {
      if (!req.url?.endsWith("/chat/completions")) {
        res.writeHead(200, { "content-type": "application/json" });

        return res.end(JSON.stringify({ data: [{ id: "fake-model" }] }));
      }

      const body = JSON.parse(raw);

      requests.push(body);

      const reply = script(body);

      if (!body.stream) {
        res.writeHead(200, { "content-type": "application/json" });

        return res.end(
          JSON.stringify({
            id:      "x",
            object:  "chat.completion",
            created: 0,
            model:   body.model,
            choices: [{ index: 0, message: { role: "assistant", content: reply.text ?? "" }, finish_reason: "stop" }],
            usage:   { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
        );
      }

      res.writeHead(200, { "content-type": "text/event-stream" });

      const chunk = (delta: unknown, finish: string | null = null) =>
        res.write(
          `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
        );

      if (reply.text) {
        chunk({ role: "assistant", content: reply.text });
      }

      (reply.toolCalls ?? []).forEach((tc, i) =>
        chunk({
          tool_calls: [
            {
              index:    i,
              id:       `call_${requests.length}_${i}`,
              type:     "function",
              function: { name: tc.name, arguments: JSON.stringify(tc.args) },
            },
          ],
        }),
      );

      chunk({}, reply.toolCalls?.length ? "tool_calls" : "stop");

      res.write(
        `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: body.model, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`,
      );

      res.end("data: [DONE]\n\n");
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));

  const { port } = server.address() as AddressInfo;

  return { url: `http://127.0.0.1:${port}/v1`, requests, close: () => new Promise((r) => server.close(() => r())) };
}

/** Last user/tool message text in an OpenAI request body. */
export function lastMessage(body: any): string {
  const m = body.messages.at(-1);

  return typeof m.content === "string" ? m.content : JSON.stringify(m.content);
}
