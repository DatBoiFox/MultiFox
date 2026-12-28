/** What fills an agent's context window: collected for /context and laid out by tui/ContextView.tsx. */

import { securityNote } from "../config/security";
import type { AgentManager } from "./agent-manager";
import type { AgentRuntime } from "./agent-runtime";
import { renderSkills } from "../registry/skills";
import { estimateTokens } from "./tokens";

/** One kind of content, e.g. the system prompt or the tool results. */
interface ContextPart {
  label: string;
  tokens: number;
}

/** A named entry with its cost, e.g. a memory file or a skill. */
interface ContextItem {
  name: string;
  tokens?: number;
}

export interface McpContext {
  name: string;

  /** connected, failed, needs-auth, pending, disabled, not started, ... */
  status: string;

  /** Tools the server offers, and how many of them the model has in full (the rest load on request). */
  tools?: number;
  loaded?: number;
  tokens?: number;
  error?: string;
}

/** What a provider session knows about its own context. */
export interface SessionContext {
  total?: number;
  window?: number;

  /** Part sizes are counted from text length, not by the provider. */
  estimated?: boolean;
  parts: ContextPart[];

  /** Known to the model by name only; costs tokens once it is loaded. */
  deferred?: ContextPart[];
  mcp: McpContext[];
  lists?: Array<{ title: string; items: ContextItem[] }>;

  /** Tokens at which the conversation is compacted by itself; 0 = never, undefined = unknown. */
  compactsAt?: number;

  /** Tokens at the end of the window that compaction keeps free. */
  buffer?: number;

  /** Why something is missing, e.g. "after the first message". */
  note?: string;
}

export interface ContextReport extends SessionContext {
  agent: string;
  model: string;
  total: number;

  /** The window is a helper's budget, smaller than the model's own window. */
  budgeted: boolean;

  /** Tokens over the whole session, which resends the context on every step. */
  sent: number;
  received: number;
  cacheHitPct?: number;

  /** The protections that are off ("security: scan off"), when any is. */
  security?: string;
}

/** A provider that is busy may answer late; the rest of the report does not wait for it longer than this. */
const ANSWER_MS = 8_000;

async function askSession(agent: AgentRuntime, waitMs: number): Promise<SessionContext> {
  const empty = { parts: [], mcp: [] };

  // A stopped agent stays stopped: no session is started just for the report.
  if (!agent.session || agent.state === "stopped") {
    return { ...empty, note: agent.paused ? `The agent is paused: ${agent.paused}` : "The agent has no session" };
  }

  if (!agent.session.contextInfo) {
    return { ...empty, note: "This provider does not report what is in its context" };
  }

  let timer: NodeJS.Timeout | undefined;

  try {
    return await Promise.race([
      agent.session.contextInfo(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("no answer in time")), waitMs);
      }),
    ]);
  } catch (err) {
    return { ...empty, note: `Could not read the breakdown: ${(err as Error).message}` };
  } finally {
    clearTimeout(timer);
  }
}

export async function contextReport(
  manager: AgentManager,
  agent: AgentRuntime,
  waitMs = ANSWER_MS,
): Promise<ContextReport> {
  const info   = await askSession(agent, waitMs);
  const snap   = agent.snapshot();
  const lists  = [...(info.lists ?? [])];
  const skills = manager.agentSkills(agent);

  if (skills.length) {
    lists.push({
      title: "MultiFox skills (in the system prompt)",
      items: skills.map((s) => ({ name: s.name, tokens: estimateTokens(renderSkills([s])) })),
    });
  }

  const window = info.window ?? snap.contextWindow;

  return {
    ...info,
    lists,
    agent: agent.name,
    model: `${agent.providerName}/${agent.model}`,
    total: info.total ?? agent.contextTokens,
    window,
    buffer:   info.buffer ?? (window && info.compactsAt ? Math.max(0, window - info.compactsAt) : 0),
    budgeted: Boolean(snap.contextBudgeted),
    ...(securityNote(manager.security) ? { security: securityNote(manager.security) } : {}),
    sent:        agent.inputTokens,
    received:    agent.outputTokens,
    cacheHitPct: snap.cacheHitPct,
  };
}
