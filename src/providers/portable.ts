import { z } from "zod";
import type { PortableTool } from "../core/types";
import { zodIssues } from "../registry/frontmatter";

/** JSON Schema for a portable tool's parameters (OpenAI / Copilot shape). */
export function toJsonSchema(tool: PortableTool): Record<string, unknown> {
  const schema = z.toJSONSchema(z.object(tool.shape)) as Record<string, unknown>;

  delete schema.$schema;

  return schema;
}

/** What a tool call answers when the user interrupted the turn before it ran. */
export const NOT_RUN = "Not run: the user interrupted the turn.";

/** Validate args with the tool's zod shape and run it, never throwing. Aborting `signal` stops it. */
export async function runPortable(
  tool: PortableTool,
  args: unknown,
  signal?: AbortSignal,
): Promise<{ output: string; isError: boolean }> {
  if (signal?.aborted) {
    return { output: NOT_RUN, isError: true };
  }

  const parsed = z.object(tool.shape).safeParse(args ?? {});

  if (!parsed.success) {
    return {
      output:  `Invalid arguments: ${zodIssues(parsed.error.issues, "arguments")}`,
      isError: true,
    };
  }

  // Symbol keys are markers MultiFox sets after an approval (a model's JSON cannot carry them);
  // validation drops them, so carry them over.
  const data = parsed.data as Record<string | symbol, unknown>;

  if (args && typeof args === "object") {
    for (const k of Object.getOwnPropertySymbols(args)) {
      data[k] = (args as Record<symbol, unknown>)[k];
    }
  }

  try {
    return { output: await tool.handler(data, signal), isError: false };
  } catch (err) {
    return { output: `Error: ${(err as Error).message}`, isError: true };
  }
}

export function truncate(text: string, max = 30_000): string {
  return text.length > max ? `${text.slice(0, max)}\n… [truncated ${text.length - max} chars]` : text;
}
