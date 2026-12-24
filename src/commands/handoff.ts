import type { AgentManager } from "../core/agent-manager";
import type { AgentRuntime } from "../core/agent-runtime";
import type { WizardSpec } from "./types";
import { buildHandoff } from "../core/handoff";
import { SUMMARY_INSTRUCTIONS } from "../core/compact";
import { looksLikeNewTopic } from "../core/topic";
import { askModel } from "./draft";
import { withNotes } from "../core/memory";

/**
 * Summarize the conversation, start a fresh session on the same agent and seed it with the
 * summary only. Returns the sizes so the caller can report the saving.
 */
export async function handoffAgent(
  manager: AgentManager,
  agent: AgentRuntime,
): Promise<{ summaryTokens: number; fullTokens: number }> {
  if (agent.busy) {
    throw new Error(`${agent.name} is working. Wait for it to finish (or /stop it) before a handoff`);
  }

  const convo = buildHandoff(agent.transcript, `${agent.providerName}/${agent.model}`, 60_000);

  if (!convo.text) {
    throw new Error("Nothing to hand off yet");
  }

  // The conversation goes only to the provider that already has it, never to the default one.
  const summary = await askModel(
    manager,
    `${SUMMARY_INSTRUCTIONS}\nDo not call any tools.\n\n${convo.text}`,
    undefined,
    {
      provider: agent.providerName,
      model:    agent.model,
    },
  );

  await manager.clearSession(agent);

  agent.handoff = withNotes(
    `[Summary of the previous conversation with this user, written at a handoff to save context. Treat it as what happened so far.]\n${summary}`,
    manager.memory,
  );

  const summaryTokens = Math.ceil(summary.length / 4);

  agent.system(
    `🦊 Handoff: fresh context, seeded with a summary of about ${summaryTokens} tokens (the old one was about ${convo.fullTokens})`,
  );

  return { summaryTokens, fullTokens: convo.fullTokens };
}

const CONTINUE = "Continue here";
const FRESH    = "New chat (nothing carried over)";
const SUMMARY  = "New chat with a summary";

const userTurns = (agent: AgentRuntime) => agent.transcript.filter((e) => e.kind === "user").length;

/** Whether the conversation is big enough that starting over would save real tokens. */
function worthOffering(agent: AgentRuntime, minTurns: number): boolean {
  return !agent.busy && userTurns(agent) >= minTurns && agent.contextTokens >= 6_000;
}

/**
 * "Start a fresh chat?" when the prompt has little to do with the conversation. Returns undefined
 * when the prompt should simply go through. `send` delivers the prompt once the user has chosen.
 */
export function topicOffer(
  manager: AgentManager,
  agent: AgentRuntime,
  prompt: string,
  send: (agent: AgentRuntime) => void,
): WizardSpec | undefined {
  if (!manager.config.nudges.topicShift || agent.topicSnooze > 0) {
    if (agent.topicSnooze > 0) {
      agent.topicSnooze--;
    }

    return undefined;
  }

  const recent = agent.transcript
    .filter((e) => e.kind === "user" || e.kind === "assistant")
    .slice(-4)
    .map((e) => e.text.slice(0, 1500));

  if (!looksLikeNewTopic({ prompt, recent, userTurns: userTurns(agent), contextTokens: agent.contextTokens })) {
    return undefined;
  }

  return {
    title: "This looks like a new topic. Start a fresh chat?",
    steps: [
      {
        key:     "choice",
        prompt:  "Fresh chats are cheaper: the old conversation is sent again on every step",
        options: [CONTINUE, FRESH, SUMMARY],
        default: CONTINUE,
      },
    ],
    async onDone({ choice }) {
      if (choice === FRESH) {
        await manager.clearSession(agent);
      } else if (choice === SUMMARY) {
        await handoffAgent(manager, agent);
      } else {
        agent.topicSnooze = 5;
      }

      send(agent);
    },
  };
}

/** After a mode change (plan → build): offer to carry only a summary of the finished phase into the next. */
export function phaseOffer(
  manager: AgentManager,
  agent: AgentRuntime,
  from: string | undefined,
  to: string | undefined,
): WizardSpec | undefined {
  if (!manager.config.nudges.phaseHandoff || !from || !to || from === to || !worthOffering(agent, 2)) {
    return undefined;
  }

  return {
    title: `${from} → ${to}: carry over the ${from} summary only?`,
    steps: [
      {
        key:     "choice",
        prompt:  "A summary keeps the next phase's context small",
        options: ["Keep the full conversation", "Carry a summary only"],
        default: "Keep the full conversation",
      },
    ],
    async onDone({ choice }) {
      if (choice !== "Carry a summary only") {
        return;
      }

      const { summaryTokens, fullTokens } = await handoffAgent(manager, agent);

      return `${agent.name}: ${to} starts from a summary (~${summaryTokens} tokens instead of ~${fullTokens})`;
    },
  };
}
