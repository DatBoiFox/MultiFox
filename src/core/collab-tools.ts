import { z } from "zod";
import type { PortableTool } from "./types";
import type { AgentManager } from "./agent-manager";
import type { AgentRuntime } from "./agent-runtime";
import { delegate, spawnSubagent, capResult } from "./orchestrator";
import { answerDocs } from "../docs/search";
import { sanitizeTerminal } from "./sanitize";

/** Strings in a tool's arguments with terminal escapes removed, at any depth. */
function cleanArgs(v: unknown): unknown {
  if (typeof v === "string") {
    return sanitizeTerminal(v, { keepSgr: false });
  }

  if (Array.isArray(v)) {
    return v.map(cleanArgs);
  }

  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cleanArgs(x)]));
  }

  return v;
}

/**
 * Collaboration tools put model-written text on screen (messages to the user, task titles,
 * progress notes, the rail). Cleaning the arguments once here keeps escape sequences (OSC 52
 * clipboard writes, OSC 8 links, cursor moves) out of every one of those places.
 */
function withCleanArgs(t: PortableTool): PortableTool {
  const handler = t.handler;

  return { ...t, handler: (args: never, signal) => handler(cleanArgs(args) as never, signal) } as PortableTool;
}

/** The agents a subagent can be: every definition except leads, listed with what they are for. */
function subagentDescription(manager: AgentManager, self: AgentRuntime): string {
  const defs = (manager?.agentDefs() ?? [])
    .filter((a) => a.role !== "lead")
    .map((a) => `${a.name}${a.description ? ` (${a.description})` : ""}`);

  return [
    "Run a defined agent on one self-contained task in its own fresh context and get back only its summary.",
    "Use it for side work that would fill your context (searching, reviewing, researching); give the task everything the agent needs, since it does not see your conversation.",
    `Available agents: ${defs.join("; ") || "none"}.`,
    manager && self.depth >= manager.config.limits.maxDelegationDepth
      ? "(Depth limit reached: this will be refused.)"
      : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * Harness tools injected into every agent regardless of provider:
 * message bus, task board, progress reporting, file locks and (for leads) delegation.
 */
export function createCollabTools(manager: AgentManager, self: AgentRuntime): PortableTool[] {
  const name = (id: string) => manager.get(id)?.name ?? id;

  const tools: PortableTool[] = [
    {
      name: "list_agents",
      description:
        "List the other agents in this MultiFox session (name, role, provider, state, purpose, current task).",
      shape: {},
      async handler() {
        const rows = manager
          .list()
          .filter((a) => a.id !== self.id)
          .map(
            (a) =>
              `- ${a.name} [${a.spec.role}] ${a.providerName}:${a.model} state=${a.state}${a.spec.purpose ? ` purpose="${a.spec.purpose}"` : ""}${a.task ? ` task="${a.task}"` : ""}`,
          );

        return rows.join("\n") || "No other agents are running.";
      },
    },
    {
      name: "multifox_docs",
      description:
        "Search MultiFox's own documentation (commands, config, modes, agents, skills, tools, workflows). Use it before answering questions about how MultiFox works or how to set something up. Returns the best matching sections with their file.",
      shape: { query: z.string() },
      async handler({ query }) {
        return answerDocs(query);
      },
    },
    ...(self.spec.role === "helper"
      ? []
      : [
          {
            name: "context_reset",
            description:
              "Checkpoint your work and clear your own context. Call it after finishing a subtask or task-board item, or when told your context is getting full. Put everything you will need in 'summary': the goal, decisions and why, files changed (paths), what is left to do, and open problems. After this turn ends your conversation is dropped and the summary is all you start from.",
            shape: { summary: z.string().min(40) },
            async handler({ summary }: { summary: string }) {
              self.pendingReset = summary;

              return "Checkpoint saved. Your context is cleared when this turn ends; finish with a one-line status for the user.";
            },
          } satisfies PortableTool,
        ]),
    {
      name:        "spawn_agent",
      description: subagentDescription(manager, self),
      shape:       { agent: z.string(), task: z.string() },
      async handler(args, signal) {
        return spawnSubagent(manager, self, args, signal);
      },
    },
    {
      name:        "send_message",
      description: "Send a message to another agent by name, or to '*' to broadcast. Use 'user' to message the human.",
      shape:       { to: z.string(), text: z.string() },
      async handler({ to, text }) {
        if (to === "user") {
          self.system(`📣 to user: ${text}`);
          manager.notify(`${self.name}: ${text}`);

          return "Delivered to the user.";
        }

        const target = to === "*" ? undefined : manager.find(to);

        if (to !== "*" && !target) {
          throw new Error(`No agent named '${to}'. Use list_agents.`);
        }

        manager.bus.send(self.id, target?.id ?? "*", text);

        return `Message sent to ${target?.name ?? "everyone"}.`;
      },
    },
    {
      name:        "read_inbox",
      description: "Read (and clear) pending messages sent to you by other agents.",
      shape:       {},
      async handler() {
        const msgs = manager.bus.drain(self.id);

        if (msgs.length) {
          self.absorbInboxCeiling();
        }

        return msgs.length ? msgs.map((m) => `[${name(m.from)}] ${m.text}`).join("\n") : "Inbox is empty.";
      },
    },
    {
      name:        "list_tasks",
      description: "List tasks on the shared task board.",
      shape:       { status: z.enum(["open", "claimed", "in_progress", "done", "failed"]).optional() },
      async handler({ status }) {
        const tasks = manager.board.list(status ? { status } : undefined);

        return (
          tasks
            .map((t) => `${t.id} [${t.status} ${t.progress}%] ${t.title}${t.owner ? ` (owner: ${name(t.owner)})` : ""}`)
            .join("\n") || "No tasks."
        );
      },
    },
    {
      name:        "create_task",
      description: "Add a task to the shared task board.",
      shape:       { title: z.string(), description: z.string().optional() },
      async handler({ title, description }) {
        const t = manager.board.create(title, { description, createdBy: self.id });

        return `Created ${t.id}.`;
      },
    },
    {
      name:        "claim_task",
      description: "Claim an open task so other agents know you are working on it.",
      shape:       { id: z.string() },
      async handler({ id }) {
        const t = manager.board.claim(id, self.id);

        self.taskId = t.id;
        self.task   = t.title;
        self.setProgress(t.progress);

        return `Claimed ${t.id}: ${t.title}`;
      },
    },
    {
      name:        "complete_task",
      description: "Mark a task done (or failed) with a short result summary.",
      shape:       { id: z.string(), result: z.string(), failed: z.boolean().optional() },
      async handler({ id, result, failed }) {
        const t = manager.board.complete(id, result, failed);

        if (self.taskId === id) {
          self.setProgress(failed ? (self.progress ?? 0) : 100);
        }

        return `${t.id} marked ${t.status}.`;
      },
    },
    {
      name:        "report_progress",
      description: "Report your progress (0-100) and what you are doing now. Shown on the status board.",
      shape:       { percent: z.number().min(0).max(100), note: z.string().optional(), task_id: z.string().optional() },
      async handler({ percent, note, task_id }) {
        self.setProgress(percent, note);

        const tid = task_id ?? self.taskId;

        // A task another agent claimed is refused; an unclaimed one may be updated by anyone.
        if (tid && manager.board.get(tid)) {
          manager.board.progress(tid, percent, self.id);
        }

        return "Progress recorded.";
      },
    },
    {
      name: "memory_read",
      description:
        "Read the shared project notes: decisions, conventions and findings that all agents of this project keep. Read them when you start a task.",
      shape: {},
      async handler() {
        return manager.memory.framed();
      },
    },
    {
      name: "memory_write",
      description:
        "Add a short note to the shared project notes (one line: a decision and why, a convention, a finding other agents or you later will need). Do not log progress or what you did. With mode 'replace' the whole text is replaced, to condense the notes when they are full.",
      shape: { text: z.string(), mode: z.enum(["append", "replace"]).optional() },
      async handler({ text, mode }) {
        const res = mode === "replace" ? manager.memory.replace(text) : manager.memory.append(text, self.name);

        return res.ok ? `Saved. The notes are now ${res.text.length} characters.` : `Not saved: ${res.error}`;
      },
    },
    {
      name: "lock_file",
      description:
        "Take an advisory lock on a file before editing it, so other agents do not edit it at the same time.",
      shape: { path: z.string() },
      async handler({ path }) {
        const res = manager.locks.acquire(path, self.id, self.cwd);

        return res.ok ? `Locked ${path}.` : `Could not lock ${path}: held by ${name(res.holder!)}.`;
      },
    },
    {
      name:        "unlock_file",
      description: "Release a file lock you hold.",
      shape:       { path: z.string() },
      async handler({ path }) {
        return manager.locks.release(path, self.id, self.cwd)
          ? `Unlocked ${path}.`
          : `You do not hold a lock on ${path}.`;
      },
    },
  ];

  if (self.spec.role === "lead") {
    tools.push(
      {
        name: "delegate_task",
        description:
          "Spawn a helper agent (any provider) to do a task. The helper does not see your conversation: put everything it needs in 'prompt' and list the paths it should start with in 'files'. It also gets the shared project notes. Use 'agent' for a defined agent template (e.g. coder, reviewer, scout) and/or 'provider' (claude, copilot, or a BYOM provider like ollama). workspace 'worktree' gives the helper its own git branch. If wait is true (default) returns the helper's final answer (long answers are cut, with the full text saved to a file).",
        shape: {
          title:     z.string(),
          prompt:    z.string(),
          agent:     z.string().optional(),
          provider:  z.string().optional(),
          model:     z.string().optional(),
          workspace: z.enum(["shared", "worktree"]).optional(),
          wait:      z.boolean().optional(),
          files:     z.array(z.string()).optional(),
        },
        async handler(args, signal) {
          return delegate(manager, self, args, signal);
        },
      },
      {
        name:        "wait_for_agent",
        description: "Wait for a helper agent to finish its current work and return its last answer.",
        shape:       { agent: z.string() },
        async handler({ agent }, signal) {
          const a = manager.find(agent);

          if (!a) {
            throw new Error(`No agent named '${agent}'`);
          }

          if (manager.waitsOn(a.id, self.id)) {
            throw new Error(
              a.id === self.id
                ? "You cannot wait for yourself."
                : `${a.name} is waiting for you: waiting for it would never end. Finish your own work, or message it.`,
            );
          }

          self.setState("waiting", `waiting for ${a.name}`);
          self.waitingOn = a.id;

          let result: string | undefined;

          try {
            result = await a.waitForIdle(signal);
          } finally {
            self.waitingOn = undefined;
          }

          self.setState("thinking");

          self.capTurn(a.permissions, a.name);

          return `${a.name} finished:\n${capResult(manager, `${a.name}-${a.id}`, result)}`;
        },
      },
    );
  }

  return tools.map(withCleanArgs);
}
