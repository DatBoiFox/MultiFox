import type { Command, CommandContext } from "./types";
import { SHORT_NAME_RE } from "../config/schema";
import { parseTurn, preview, turnsOf } from "../core/rewind";

/** The agent named by `ref`, or the one on screen; throws when there is none. */
export function active(ctx: CommandContext, ref?: string) {
  const id    = ref ? ctx.manager.find(ref)?.id : ctx.ui.activeAgentId();
  const agent = id ? ctx.manager.get(id) : undefined;

  if (!agent) {
    throw new Error(ref ? `No agent '${ref}'` : "No active agent window. Use /new or /open first.");
  }

  return agent;
}

/** Say what a rewind dropped. */
function notifyRewound(ctx: CommandContext, name: string, res: { turn: number; prompt: string }): void {
  ctx.ui.notify(
    `Rewound ${name} to before turn ${res.turn}. Files are not reverted. That prompt was: ${preview(res.prompt, 120)}`,
    "ok",
  );
}

/** Turn numbers and agent names, for `/rewind <turn> <agent>`. */
const turnArg: Command["complete"] = (ctx, i, _partial, prev) => {
  if (i === 0) {
    const agent = ctx.manager.get(ctx.ui.activeAgentId() ?? "");

    return agent
      ? turnsOf(agent.transcript).map((t) => ({ value: String(t.turn), detail: preview(t.text, 50), group: "Turns" }))
      : [];
  }

  return i === 1 && prev.length
    ? ctx.manager.list().map((a) => ({ value: a.name, detail: `${a.providerName}:${a.model}`, group: "Agents" }))
    : [];
};

function turnPicker(ctx: CommandContext, title: string, onTurn: (turn: number) => Promise<void> | void) {
  const agent = active(ctx);

  return {
    title,
    empty: "No conversation yet. Send a prompt first.",

    // Newest first: the usual case is undoing the last turn or two.
    items: turnsOf(agent.transcript)
      .reverse()
      .map((t) => ({ value: String(t.turn), label: `Turn ${t.turn}`, detail: preview(t.text), group: agent.name })),
    onSelect: (item: { value: string }) => onTurn(Number(item.value)),
  };
}

export const rewindCommand: Command = {
  name:    "rewind",
  aliases: ["undo"],
  group:   "Agents & windows",
  usage:   "/rewind [turn] [agent]",
  description:
    "Go back in the conversation: drop a turn and everything after it and carry on from what came before (no number = pick from a list). Files the agent changed are not reverted",
  complete: turnArg,
  pick: (ctx) => {
    const agent = active(ctx);

    return turnPicker(ctx, `Rewind ${agent.name} to before…`, async (turn) => {
      notifyRewound(ctx, agent.name, await ctx.manager.rewindSession(agent, turn));
    });
  },
  async run({ positional }, ctx) {
    const turn = parseTurn(positional[0]);

    if (turn === undefined) {
      throw new Error("Usage: /rewind <turn> [agent] (or /rewind without arguments to pick one)");
    }

    const agent = active(ctx, positional[1]);

    notifyRewound(ctx, agent.name, await ctx.manager.rewindSession(agent, turn));
  },
};

export const branchCommand: Command = {
  name:    "branch",
  aliases: ["fork"],
  group:   "Agents & windows",
  usage:   "/branch [turn] [agent] [--name x]",
  description:
    "Start a second agent from this conversation (up to before a turn, or all of it) to try another approach. The original is untouched",
  complete: turnArg,
  async run({ positional, flags }, ctx) {
    const name = typeof flags.name === "string" ? flags.name : undefined;

    if (name !== undefined && !SHORT_NAME_RE.test(name)) {
      throw new Error(`Invalid agent name '${name}': use 1-40 letters, digits, - and _`);
    }

    const turn  = parseTurn(positional[0]);
    const agent = active(ctx, positional[1]);
    const copy  = await ctx.manager.branchAgent(agent, { turn, name });

    ctx.ui.openWindow(copy.id);
    ctx.ui.notify(`Branched ${agent.name} into ${copy.name}`, "ok");
  },
};
