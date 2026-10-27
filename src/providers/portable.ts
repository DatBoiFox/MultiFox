import { z } from "zod";
import type { PortableTool } from "../core/types";

/** JSON Schema for a portable tool's parameters (OpenAI / Copilot shape). */
export function toJsonSchema(tool: PortableTool): Record<string, unknown> {
  const schema = z.toJSONSchema(z.object(tool.shape)) as Record<string, unknown>;

  delete schema.$schema;

  return schema;
}

/** Validate args with the tool's zod shape and run it, never throwing. */
export async function runPortable(tool: PortableTool, args: unknown): Promise<{ output: string; isError: boolean }> {
  const parsed = z.object(tool.shape).safeParse(args ?? {});

  if (!parsed.success) {
    return {
      output:  `Invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
      isError: true,
    };
  }

  try {
    return { output: await tool.handler(parsed.data), isError: false };
  } catch (err) {
    return { output: `Error: ${(err as Error).message}`, isError: true };
  }
}

export function truncate(text: string, max = 30_000): string {
  return text.length > max ? `${text.slice(0, max)}\n… [truncated ${text.length - max} chars]` : text;
}
