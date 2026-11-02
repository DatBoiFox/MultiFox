import { join } from "node:path";
import { readText, writeText } from "../registry/fs-utils";

/** The notes stay small on purpose: they are re-read after every context reset. About 1.5k tokens. */
export const MEMORY_MAX_CHARS = 6_000;

export type MemoryResult = { ok: true; text: string } | { ok: false; error: string };

/**
 * Notes shared by every agent of the project (state/memory.md): decisions, conventions and findings
 * that should outlive one agent's context. Agents add to them with memory_write and read them with
 * memory_read; they are also put in front of an agent that restarts its context.
 */
export class MemoryStore {
  private file?: string;
  private mem = "";

  constructor(stateDir?: string) {
    if (stateDir) {
      this.file = join(stateDir, "memory.md");
    }
  }

  read(): string {
    return (this.file ? readText(this.file) : this.mem)?.trim() ?? "";
  }

  private save(text: string): void {
    if (this.file) {
      writeText(this.file, `${text}\n`);
    } else {
      this.mem = text;
    }
  }

  /** Add one note as a bullet, signed with the agent that wrote it. */
  append(note: string, author: string): MemoryResult {
    const line = `- ${note.trim().replace(/\s*\n\s*/g, " ")} (${author})`;

    if (!note.trim()) {
      return { ok: false, error: "The note is empty." };
    }

    const text = [this.read(), line].filter(Boolean).join("\n");

    if (text.length > MEMORY_MAX_CHARS) {
      return {
        ok:    false,
        error: `The notes would pass ${MEMORY_MAX_CHARS} characters. Read them, condense them, and call memory_write with mode "replace".`,
      };
    }

    this.save(text);

    return { ok: true, text };
  }

  /** Replace everything, for condensing. */
  replace(text: string): MemoryResult {
    const next = text.trim();

    if (next.length > MEMORY_MAX_CHARS) {
      return { ok: false, error: `Too long (${next.length} of ${MEMORY_MAX_CHARS} characters). Shorten it.` };
    }

    this.save(next);

    return { ok: true, text: next };
  }

  /** The notes as a block to put in front of a restarted agent, or "" when there are none. */
  handoffBlock(): string {
    const text = this.read();

    return text
      ? `[Shared project notes, written by the agents (memory_read, memory_write). Keep to them.]\n${text}`
      : "";
  }
}

/** A handoff or checkpoint with the shared notes added after it. */
export const withNotes = (text: string, memory: MemoryStore): string =>
  [text, memory.handoffBlock()].filter(Boolean).join("\n\n");
