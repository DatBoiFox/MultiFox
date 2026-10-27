import { EventEmitter } from "node:events";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { BusMessage } from "./types";
import { ensureDir } from "../registry/fs-utils";

/**
 * Agent-to-agent (and user-to-agent) message bus.
 * Each agent has an inbox; delivered messages are prepended to its next turn.
 * Everything is appended to state/bus.jsonl for inspection.
 */
export class MessageBus extends EventEmitter {
  private inboxes = new Map<string, BusMessage[]>();
  readonly history: BusMessage[] = [];

  constructor(private stateDir?: string) {
    super();

    if (stateDir) {
      ensureDir(stateDir);
    }
  }

  register(agentId: string): void {
    if (!this.inboxes.has(agentId)) {
      this.inboxes.set(agentId, []);
    }
  }

  unregister(agentId: string): void {
    this.inboxes.delete(agentId);
  }

  /** Send to one agent id, or "*" to broadcast to everyone except the sender. */
  send(from: string, to: string, text: string): BusMessage {
    const msg: BusMessage = { id: randomUUID().slice(0, 8), ts: Date.now(), from, to, text };

    this.history.push(msg);

    if (this.history.length > 1000) {
      this.history.shift();
    }

    const targets = to === "*" ? [...this.inboxes.keys()].filter((id) => id !== from) : [to];

    for (const id of targets) {
      const box = this.inboxes.get(id);

      if (!box) {
        continue;
      }

      box.push(msg);
      this.emit("deliver", id, msg);
    }

    this.emit("message", msg);

    if (this.stateDir) {
      try {
        appendFileSync(join(this.stateDir, "bus.jsonl"), JSON.stringify(msg) + "\n");
      } catch {
        // logging is best effort
      }
    }

    return msg;
  }

  pending(agentId: string): number {
    return this.inboxes.get(agentId)?.length ?? 0;
  }

  /** Remove and return all pending messages for an agent. */
  drain(agentId: string): BusMessage[] {
    const box = this.inboxes.get(agentId);

    if (!box?.length) {
      return [];
    }

    return box.splice(0, box.length);
  }

  static format(messages: BusMessage[], nameOf: (id: string) => string): string {
    return messages
      .map((m) => `[message from ${nameOf(m.from)}${m.to === "*" ? " (broadcast)" : ""}] ${m.text}`)
      .join("\n");
  }
}
