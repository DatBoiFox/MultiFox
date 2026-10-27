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
}

/**
 * Lead -> helper delegation: create a task, spawn the helper, hand it the prompt,
 * and (optionally) wait for its answer. Depth and concurrency are capped by config.
 */
export async function delegate(manager: AgentManager, lead: AgentRuntime, args: DelegateArgs): Promise<string> {
  const { limits } = manager.config;

  if (lead.depth + 1 > limits.maxDelegationDepth) {
    throw new Error(`Delegation depth limit (${limits.maxDelegationDepth}) reached; do this task yourself.`);
  }

  const task = manager.board.create(args.title, { description: args.prompt, createdBy: lead.id });

  const helper = await manager.spawn({
    agent:     args.agent ?? "coder",
    provider:  args.provider,
    model:     args.model,
    workspace: args.workspace,
    parentId:  lead.id,
    role:      "helper",
  });

  manager.board.claim(task.id, helper.id);
  helper.taskId = task.id;
  helper.task   = args.title;
  lead.system(`🦊 delegated ${task.id} "${args.title}" to ${helper.name} (${helper.providerName}:${helper.model})`);

  const brief = [
    `You are helper agent '${helper.name}', working for lead agent '${lead.name}'.`,
    `Task ${task.id}: ${args.title}`,
    "",
    args.prompt,
    "",
    `Report progress with report_progress. When finished, call complete_task with id ${task.id} and a concise result, then reply with a summary.`,
    helper.worktree
      ? `You are working in your own git worktree (${helper.worktree.branch}); your changes will be merged by the lead/user.`
      : "",
  ].join("\n");

  helper.send(brief, lead.id);

  if (args.wait === false) {
    return `Started ${helper.name} on ${task.id}. Use wait_for_agent("${helper.name}") or list_tasks to check on it.`;
  }

  lead.setState("waiting", `waiting for ${helper.name}`);

  const result = await helper.waitForIdle();
  const t      = manager.board.get(task.id);

  if (t && t.status !== "done" && t.status !== "failed") {
    manager.board.complete(task.id, result?.slice(0, 2000));
  }

  lead.setState("thinking");

  return [
    `${helper.name} finished ${task.id} (${t?.status ?? "done"}).`,
    helper.worktree ? `Changes are on branch ${helper.worktree.branch}; the user can run /merge ${helper.name}.` : "",
    "",
    result ?? "(no result)",
  ].join("\n");
}
