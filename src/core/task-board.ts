import { EventEmitter } from "node:events";
import { join } from "node:path";
import type { Task } from "./types";
import { z } from "zod";
import { readJson, writeJson } from "../registry/fs-utils";
import { cleanLabel } from "./sanitize";

const TaskSchema = z.object({
  id:          z.string().max(64),
  title:       z.string().max(500),
  description: z.string().optional(),
  owner:       z.string().optional(),
  createdBy:   z.string().optional(),
  status:      z.enum(["open", "claimed", "in_progress", "done", "failed"]),
  progress:    z.number().min(0).max(100),
  result:      z.string().optional(),
  createdAt:   z.number(),
  updatedAt:   z.number(),
});

const SavedSchema = z.object({ seq: z.number().int().min(0), tasks: z.array(TaskSchema) });

/** readJson that treats a damaged file as missing. */
function safeRead(file: string): unknown {
  try {
    return readJson<unknown>(file);
  } catch {
    return undefined;
  }
}

/** Shared task board. Persisted to state/tasks.json so it survives restarts. */
export class TaskBoard extends EventEmitter {
  private tasks = new Map<string, Task>();
  private seq = 0;
  private file?: string;

  constructor(stateDir?: string) {
    super();

    if (stateDir) {
      this.file = join(stateDir, "tasks.json");

      // The file sits in the project, where anyone (an agent too) can write: a damaged one starts
      // an empty board, and only well-formed tasks are kept, with their texts cleaned.
      const parsed = SavedSchema.safeParse(safeRead(this.file));

      if (parsed.success) {
        this.seq = parsed.data.seq;

        for (const t of parsed.data.tasks) {
          this.tasks.set(t.id, { ...t, title: cleanLabel(t.title) } as Task);
        }
      }
    }
  }

  list(filter?: { owner?: string; status?: Task["status"] }): Task[] {
    return [...this.tasks.values()].filter(
      (t) => (!filter?.owner || t.owner === filter.owner) && (!filter?.status || t.status === filter.status),
    );
  }

  get(id: string): Task | undefined {
    return this.tasks.get(id);
  }

  create(title: string, opts: { description?: string; createdBy?: string; owner?: string } = {}): Task {
    const now = Date.now();

    const task: Task = {
      id: `T${++this.seq}`,
      title,
      description: opts.description,
      createdBy:   opts.createdBy,
      owner:       opts.owner,
      status:      opts.owner ? "claimed" : "open",
      progress:    0,
      createdAt:   now,
      updatedAt:   now,
    };

    this.tasks.set(task.id, task);
    this.changed();

    return task;
  }

  /** Claim an open task. Fails if someone else already owns it. */
  claim(id: string, owner: string): Task {
    const t = this.require(id);

    if (t.owner && t.owner !== owner && t.status !== "open") {
      throw new Error(`Task ${id} is already claimed`);
    }

    return this.update(id, { owner, status: "claimed" });
  }

  progress(id: string, progress: number, owner?: string): Task {
    const t = this.require(id);

    if (owner && t.owner && t.owner !== owner) {
      throw new Error(`Task ${id} is owned by someone else`);
    }

    return this.update(id, { progress: Math.max(0, Math.min(100, Math.round(progress))), status: "in_progress" });
  }

  complete(id: string, result?: string, failed = false): Task {
    return this.update(id, {
      status:   failed ? "failed" : "done",
      progress: failed ? this.require(id).progress : 100,
      result,
    });
  }

  remove(id: string): boolean {
    const ok = this.tasks.delete(id);

    if (ok) {
      this.changed();
    }

    return ok;
  }

  /** Release tasks held by an agent that went away. */
  releaseOwner(owner: string): void {
    for (const t of this.tasks.values()) {
      if (t.owner === owner && (t.status === "claimed" || t.status === "in_progress")) {
        t.status    = "open";
        t.owner     = undefined;
        t.updatedAt = Date.now();
      }
    }

    this.changed();
  }

  private update(id: string, patch: Partial<Task>): Task {
    const t = this.require(id);

    Object.assign(t, patch, { updatedAt: Date.now() });
    this.changed();

    return t;
  }

  private require(id: string): Task {
    const t = this.tasks.get(id);

    if (!t) {
      throw new Error(`No task ${id}`);
    }

    return t;
  }

  private changed(): void {
    if (this.file) {
      writeJson(this.file, { seq: this.seq, tasks: [...this.tasks.values()] });
    }

    this.emit("change");
  }
}
