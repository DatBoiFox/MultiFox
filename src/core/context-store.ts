import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { PortableTool } from "./types";
import { estimateTokens } from "./tokens";

export interface StoredContext {
  id: string;

  /** `tool`: one cleared tool result. `messages`: older turns that were summarized. */
  kind: "tool" | "messages";
  label: string;
  at: string;
  content: string;
}

const ID                   = /^c\d+$/;
const RECALL_DEFAULT_CHARS = 20_000;

/**
 * Everything pruning or compaction took out of the model's context, kept on disk next to the
 * session log so the agent can ask for it back (`recall`) instead of redoing the work.
 */
export class ContextStore {
  private n: number | undefined;

  constructor(private dir: string) {}

  private next(): number {
    if (this.n === undefined) {
      try {
        this.n = Math.max(
          0,
          ...readdirSync(this.dir)
            .map((f) => /^c(\d+)\.json$/.exec(f)?.[1])
            .filter(Boolean)
            .map(Number),
        );
      } catch {
        this.n = 0;
      }
    }

    return ++this.n;
  }

  save(kind: StoredContext["kind"], label: string, content: string): string {
    const id = `c${this.next()}`;

    mkdirSync(this.dir, { recursive: true });

    const entry: StoredContext = { id, kind, label, at: new Date().toISOString(), content };

    writeFileSync(join(this.dir, `${id}.json`), JSON.stringify(entry));

    return id;
  }

  get(id: string): StoredContext | undefined {
    if (!ID.test(id)) {
      return undefined;
    }

    try {
      return JSON.parse(readFileSync(join(this.dir, `${id}.json`), "utf8")) as StoredContext;
    } catch {
      return undefined;
    }
  }

  list(): StoredContext[] {
    let files: string[] = [];

    try {
      files = readdirSync(this.dir).filter((f) => /^c\d+\.json$/.test(f));
    } catch {
      return [];
    }

    return files
      .map((f) => this.get(f.replace(".json", "")))
      .filter((e): e is StoredContext => !!e)
      .sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
  }

  /** Plain, case-insensitive text search over labels and content. */
  search(query: string, maxEntries = 8): { entry: StoredContext; hits: string[] }[] {
    const q = query.toLowerCase();
    const found: { entry: StoredContext; hits: string[] }[] = [];

    for (const entry of this.list().reverse()) {
      const hits = entry.content
        .split(/\r?\n/)
        .filter((l) => l.toLowerCase().includes(q))
        .slice(0, 3)
        .map((l) => l.trim().slice(0, 160));

      if (hits.length || entry.label.toLowerCase().includes(q)) {
        found.push({ entry, hits });
      }

      if (found.length >= maxEntries) {
        break;
      }
    }

    return found;
  }
}

/** The `recall` tool: get back text that was cleared from the context, by id or by search. */
export function recallTool(store: ContextStore): PortableTool {
  return {
    name: "recall",
    description:
      "Get back tool output or older conversation that the harness cleared from your context to save space. " +
      "Cleared items show an id like c3. Call with `id` to read one (long ones come in parts: use `offset`), " +
      "with `query` to search all of them, or with nothing to list them.",
    shape: {
      id:     z.string().optional(),
      query:  z.string().optional(),
      offset: z.number().int().min(0).optional(),
      limit:  z.number().int().positive().optional(),
    },
    async handler({ id, query, offset, limit }: { id?: string; query?: string; offset?: number; limit?: number }) {
      if (id) {
        const e = store.get(id);

        if (!e) {
          const known = store
            .list()
            .map((x) => x.id)
            .join(", ");

          return `Nothing stored under '${id}'.${known ? ` Stored: ${known}.` : " Nothing has been cleared yet."}`;
        }

        const start = offset ?? 0;
        const size  = limit ?? RECALL_DEFAULT_CHARS;
        const part  = e.content.slice(start, start + size);
        const rest  = e.content.length - start - part.length;

        return `[${e.id} · ${e.label}]\n${part}${rest > 0 ? `\n… ${rest} more chars; call recall with offset ${start + part.length}` : ""}`;
      }

      if (query) {
        const res = store.search(query);

        if (!res.length) {
          return `No cleared item mentions '${query}'.`;
        }

        return res
          .map(({ entry, hits }) => `${entry.id} · ${entry.label}${hits.map((h) => `\n    ${h}`).join("")}`)
          .join("\n");
      }

      const all = store.list().slice(-30);

      return all.length
        ? all.map((e) => `${e.id} · ${e.label} · ~${estimateTokens(e.content)} tokens`).join("\n")
        : "Nothing has been cleared yet.";
    },
  };
}
