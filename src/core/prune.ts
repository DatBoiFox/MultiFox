import { estimateTokens } from "./tokens";
import { messageTokens, type ChatLike } from "./compact";

/** A chat message that may be a tool result (the OpenAI message type fits it). */
export interface PrunableMessage extends ChatLike {
  tool_call_id?: string;
}

/** Marks a tool result that was replaced by a stub; pruning leaves these alone. */
export const CLEARED_MARK = "[cleared";

/** Results smaller than this are not worth a stub. */
const MIN_TOKENS = 200;

/** Tools whose results can be fetched again, so an old copy is safe to drop. Edits and writes are small and stay. */
const prunable = (name: string): boolean => !/^(write_file|edit_file|mcp_load_tools|context_reset|memory_)/.test(name);

export interface PruneResult<T> {
  messages: T[];

  /** Tool results replaced by stubs. */
  cleared: number;

  /** Tokens saved (estimated). */
  saved: number;
}

interface CallInfo {
  name: string;
  args: Record<string, unknown>;
}

function callsById(messages: PrunableMessage[]): Map<string, CallInfo> {
  const map = new Map<string, CallInfo>();

  for (const m of messages) {
    for (const c of m.tool_calls ?? []) {
      if (!c.id || !c.function) {
        continue;
      }

      let args: Record<string, unknown> = {};

      try {
        const parsed: unknown = JSON.parse(c.function.arguments || "{}");

        if (parsed && typeof parsed === "object") {
          args = parsed as Record<string, unknown>;
        }
      } catch {
        // keep empty args: the stub just names the tool
      }

      map.set(c.id, { name: c.function.name, args });
    }
  }

  return map;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** A short description of what a call asked for, for the stub. */
function describeCall(call: CallInfo): string {
  const a   = call.args;
  const str = (k: string) => (typeof a[k] === "string" ? (a[k] as string) : undefined);

  if (call.name === "read_file") {
    const range = a.offset || a.limit ? `:${a.offset ?? 1}${a.limit ? `+${a.limit}` : ""}` : "";

    return `read_file ${str("path") ?? "?"}${range}`;
  }

  const main = str("command") ?? str("pattern") ?? str("path") ?? str("query");

  if (main) {
    return `${call.name} ${clip(main.replace(/\s+/g, " "), 80)}`;
  }

  const raw = JSON.stringify(a);

  return raw === "{}" ? call.name : `${call.name} ${clip(raw, 80)}`;
}

const text = (m: PrunableMessage): string => (typeof m.content === "string" ? m.content : "");

const stub = (call: CallInfo | undefined, content: string, why: string, id?: string): string =>
  `${CLEARED_MARK}${id ? ` ${id}` : ""} · ${call ? describeCall(call) : "tool result"} · ~${estimateTokens(content)} tokens · ${why}]`;

/** Keeps a copy of a cleared result and returns the id the stub points to (undefined: nothing was kept). */
export type SaveCleared = (label: string, content: string) => string | undefined;

const sameCall = (a: CallInfo, b: CallInfo) => a.name === b.name && JSON.stringify(a.args) === JSON.stringify(b.args);

/**
 * Drop tool output the agent can fetch again. Old results (everything before the newest `keepTokens`)
 * become one-line stubs. A result that an identical later call
 * repeated word for word is dropped wherever it sits, because the later copy says the same.
 * Never touches assistant text, user messages, or the call/result pairing, so the API still accepts the history.
 */
export function pruneToolResults<T extends PrunableMessage>(
  messages: T[],
  keepTokens: number,
  save?: SaveCleared,
): PruneResult<T> {
  const calls = callsById(messages);
  const out   = messages.slice();
  let cleared = 0;
  let saved   = 0;

  const clear = (i: number, call: CallInfo | undefined, why: string, keep: boolean) => {
    const m       = out[i]!;
    const content = text(m);

    // A recalled result goes back to the id it came from instead of being stored twice.
    const id =
      !keep || !call
        ? undefined
        : call.name === "recall" && typeof call.args.id === "string"
          ? call.args.id
          : save?.(describeCall(call), content);

    const next = stub(call, content, id ? `recall ${id} to get it back, or run the tool again` : why, id);
    const gain = estimateTokens(content) - estimateTokens(next);

    if (gain <= 0) {
      return;
    }

    out[i] = { ...m, content: next };
    cleared++;
    saved += gain;
  };

  const eligible = (m: PrunableMessage): CallInfo | undefined => {
    if (m.role !== "tool" || !m.tool_call_id) {
      return undefined;
    }

    const content = text(m);

    if (!content || content.startsWith(CLEARED_MARK) || estimateTokens(content) < MIN_TOKENS) {
      return undefined;
    }

    const call = calls.get(m.tool_call_id);

    return call && prunable(call.name) ? call : undefined;
  };

  // 1. Repeats: walking backwards, a result matching a newer identical call and content is redundant.
  const newest: { call: CallInfo; content: string }[] = [];

  for (let i = out.length - 1; i >= 0; i--) {
    const call = eligible(out[i]!);

    if (!call) {
      continue;
    }

    const content = text(out[i]!);

    if (newest.some((n) => sameCall(n.call, call) && n.content === content)) {
      clear(i, call, "the same result appears again later", false);
    } else {
      newest.push({ call, content });
    }
  }

  // 2. Age: everything before the protected tail. The tail holds at most `keepTokens` and always
  //    includes the current turn (from the newest user message on), which the model has yet to read.
  let tail     = 0;
  let boundary = out.length;

  while (boundary > 0 && tail + messageTokens(out[boundary - 1]!) <= keepTokens) {
    tail += messageTokens(out[--boundary]!);
  }

  const lastUser = out.map((m) => m.role).lastIndexOf("user");

  boundary = Math.min(boundary, Math.max(lastUser, 0));

  for (let i = 0; i < boundary; i++) {
    const call = eligible(out[i]!);

    if (call) {
      clear(i, call, "run the tool again if you need it", true);
    }
  }

  return { messages: out, cleared, saved };
}
