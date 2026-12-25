import { buildHandoff } from "./handoff";
import { minPermission } from "../providers/policy";
import type { AgentManager } from "./agent-manager";
import type { AgentRuntime } from "./agent-runtime";

export interface DelegateArgs {
  title: string;
  prompt: string;
  agent?: string;
  provider?: string;
  model?: string;
  workspace?: "shared" | "worktree";
  wait?: boolean;

  /** Files for the helper to start from. */
  files?: string[];
}

/** A helper's answer longer than this is cut in the lead's context; the whole text is saved to a file. */
export const HELPER_RESULT_CHARS = 6000;

/** Cut a helper's answer to what the lead needs; the full text stays on disk when there is somewhere to put it. */
export function capResult(manager: AgentManager, key: string, text: string | undefined): string {
  const t = (text ?? "").trim();

  if (t.length <= HELPER_RESULT_CHARS) {
    return t || "(no result)";
  }

  const file = manager.saveResult(key, t);

  return `${t.slice(0, HELPER_RESULT_CHARS)}\n[answer cut at ${HELPER_RESULT_CHARS} of ${t.length} characters${file ? `; the whole answer is in ${file}` : ""}]`;
}

/**
 * Lead -> helper delegation: create a task, spawn the helper, hand it the prompt,
 * and (optionally) wait for its answer. Depth and concurrency are capped by config. Aborting
 * `signal` ends the wait only: the helper keeps working and its task stays open.
 */
export async function delegate(
  manager: AgentManager,
  lead: AgentRuntime,
  args: DelegateArgs,
  signal?: AbortSignal,
): Promise<string> {
  const { limits } = manager.config;

  if (lead.depth + 1 > limits.maxDelegationDepth) {
    throw new Error(`Delegation depth limit (${limits.maxDelegationDepth}) reached; do this task yourself.`);
  }

  const task = manager.board.create(args.title, { description: args.prompt, createdBy: lead.id });

  const helper = await manager
    .spawn({
      agent:     args.agent ?? "coder",
      provider:  args.provider,
      model:     args.model,
      workspace: args.workspace,
      parentId:  lead.id,
      role:      "helper",

      // The helper works under the lead's mode and can never get more freedom than the lead has now.
      mode:    lead.mode?.name,
      ceiling: lead.permissions,
    })
    .catch((err: unknown) => {
      // The helper never started, so its task goes too.
      manager.board.remove(task.id);

      throw err;
    });

  manager.board.claim(task.id, helper.id);
  helper.taskId = task.id;
  helper.task   = args.title;
  lead.system(`🦊 delegated ${task.id} "${args.title}" to ${helper.name} (${helper.providerName}:${helper.model})`);

  const notes = manager.memory.handoffBlock();

  const brief = [
    `You are helper agent '${helper.name}', working for lead agent '${lead.name}'.`,
    `Task ${task.id}: ${args.title}`,
    "",
    args.prompt,
    args.files?.length ? `\nStart with these files: ${args.files.join(", ")}` : "",
    notes ? `\n${notes}` : "",
    "",
    `Report progress with report_progress. When finished, call complete_task with id ${task.id} and a concise result, then reply with a short final answer (under 300 words): what you did or found, the files you changed, and any open problem. Only that reply goes back to the lead, so leave out raw output.`,
    helper.worktree
      ? `You are working in your own git worktree (${helper.worktree.branch}); your changes will be merged by the lead/user.`
      : "",
  ]
    .filter((l, i, all) => l !== "" || all[i - 1] !== "")
    .join("\n");

  helper.send(brief, lead.id);

  if (args.wait === false) {
    return `Started ${helper.name} on ${task.id}. Use wait_for_agent("${helper.name}") or list_tasks to check on it.`;
  }

  lead.setState("waiting", `waiting for ${helper.name}`);
  lead.waitingOn = helper.id;

  let result: string | undefined;

  try {
    result = await helper.waitForIdle(signal);
  } finally {
    lead.waitingOn = undefined;
  }

  const t = manager.board.get(task.id);

  lead.capTurn(helper.permissions, helper.name);

  if (t && t.status !== "done" && t.status !== "failed") {
    manager.board.complete(task.id, result?.slice(0, 2000));
  }

  lead.setState("thinking");

  return [
    `${helper.name} finished ${task.id} (${t?.status ?? "done"}).`,
    helper.worktree ? `Changes are on branch ${helper.worktree.branch}; the user can run /merge ${helper.name}.` : "",
    "",
    capResult(manager, task.id, result),
  ].join("\n");
}

const SUBAGENT_RESULT_CHARS = 4000;
const SHARED_CONTEXT_CHARS  = 20_000;

export interface SubagentArgs {
  agent: string;
  task: string;
}

/**
 * `spawn_agent`: run a defined agent on one task and hand back only its final summary.
 * The child never gets more freedom than its parent: it starts in the parent's mode and at
 * the parent's permission level unless its own definition is stricter. `context: isolated`
 * (the default) starts it clean; `context: shared` carries the parent's conversation in.
 */
export async function spawnSubagent(
  manager: AgentManager,
  parent: AgentRuntime,
  args: SubagentArgs,
  signal?: AbortSignal,
): Promise<string> {
  const { limits } = manager.config;

  if (parent.depth + 1 > limits.maxDelegationDepth) {
    throw new Error(`Subagent depth limit (${limits.maxDelegationDepth}) reached; do this task yourself.`);
  }

  const def = manager.agentDef(args.agent);

  if (!def) {
    throw new Error(
      `No agent named '${args.agent}'. Defined agents: ${manager
        .agentDefs()
        .map((a) => a.name)
        .join(", ")}`,
    );
  }

  const permissions = minPermission(def.permissions ?? manager.config.permissions, parent.permissions);

  const child = await manager.spawn({
    agent:    def.name,
    parentId: parent.id,
    role:     "helper",
    permissions,
    mode:    parent.mode?.name,
    ceiling: parent.permissions,
  });

  if (def.context === "shared") {
    const text = buildHandoff(parent.transcript, parent.name, SHARED_CONTEXT_CHARS).text;

    if (text) {
      child.handoff = text;
    }
  }

  parent.system(`🦊 subagent ${child.name} (${child.providerName}:${child.model}) started`);
  child.task = args.task.split("\n")[0]!.slice(0, 80);

  child.send(
    [
      `You are subagent '${child.name}', working for '${parent.name}'.`,
      "",
      args.task,
      "",
      "When finished, reply with a concise summary of what you found or did. Only that reply goes back to the caller, so include the facts it needs (file paths, decisions) and leave out raw output.",
    ].join("\n"),
    parent.id,
  );

  parent.setState("waiting", `waiting for ${child.name}`);

  let result: string | undefined;

  parent.waitingOn = child.id;

  try {
    result = await child.waitForIdle(signal);
  } finally {
    parent.waitingOn = undefined;
  }

  parent.setState("thinking");

  parent.capTurn(child.permissions, child.name);

  const text = (result ?? "").trim();

  const clipped =
    text.length > SUBAGENT_RESULT_CHARS
      ? `${text.slice(0, SUBAGENT_RESULT_CHARS)}\n[summary cut at ${SUBAGENT_RESULT_CHARS} characters]`
      : text;

  return `${child.name} finished.\n\n${clipped || "(no result)"}`;
}
