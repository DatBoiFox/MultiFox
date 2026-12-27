import { EventEmitter } from "node:events";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentEvent, AgentSnapshot, AgentSpec, AgentState, PermissionMode, TranscriptEntry } from "./types";
import type { DeleteList } from "./delete-list";
import type { ModeDef } from "../config/schema";
import { minPermission, type ToolLayer, type ToolPolicy } from "../providers/policy";
import type { ProviderSession } from "../providers/provider";
import type { Worktree } from "./worktree";
import { ensureDir, writeJson } from "../registry/fs-utils";
import { cleanLabel, sanitizeTerminal } from "./sanitize";

const MAX_TRANSCRIPT = 2000;

export interface RuntimeInit {
  id: string;
  spec: AgentSpec;
  providerName: string;
  model: string;
  cwd: string;
  sessionDir?: string;
  parentId?: string;
  depth: number;
  worktree?: Worktree;
  group?: string;

  /** Highest permission level this agent may ever run at (e.g. its parent's); see `permissions`. */
  ceiling?: PermissionMode;

  /** Tool restrictions of the agents above this one; see ToolPolicy.inherited. */
  inheritedTools?: ToolLayer[];
}

/**
 * Wraps a provider session: queues prompts, tracks state/timing/progress/usage,
 * and keeps a transcript (in memory + JSONL on disk) for the session window.
 */
export class AgentRuntime extends EventEmitter {
  readonly id: string;
  readonly spec: AgentSpec;
  providerName: string;
  model: string;
  readonly cwd: string;
  readonly parentId?: string;
  readonly depth: number;
  readonly worktree?: Worktree;

  /**
   * Highest permission level this agent may run at. Set once at spawn (from the parent, a
   * workflow step, ...) and never raised: neither a mode switch nor the agent's own definition
   * can lift the agent above it.
   */
  readonly ceiling?: PermissionMode;

  /** Tool restrictions inherited from the agents that spawned this one; never loosened. */
  readonly inheritedTools: ToolLayer[];
  readonly transcript: TranscriptEntry[] = [];
  name: string;

  state: AgentState = "starting";
  detail?: string;
  task?: string;
  taskId?: string;
  progress?: number;
  readonly startedAt = Date.now();
  activeMs = 0;
  turnStartedAt?: number;
  inputTokens = 0;
  outputTokens = 0;
  costUsd = 0;

  /** Context size on the latest model call, and the window of the model (set by the manager). */
  contextTokens = 0;
  contextWindow?: () => number | undefined;

  /** Window size the provider itself reported for the current model; wins over the model catalog. */
  reportedWindow?: number;

  /** Share of the model's window this agent may use (set by the manager); 1 = all of it. */
  contextShare = 1;
  private cacheRead = 0;
  private cacheInput = 0;
  unread = 0;

  /** How the user organizes agents in the rail; session only. */
  group?: string;
  pinned = false;
  archived = false;

  /** When the agent last stopped working; undefined while busy. */
  idleSince?: number;
  lastResult?: string;
  autoWakes = 0;

  /** The request on screen; `since` is when it appeared there (keys typed before then do not answer it). */
  pendingPermission?: {
    id: string;
    toolName: string;
    input: unknown;
    always?: string;
    outside?: string;

    /** For a delete that reaches outside: what it would remove. */
    deletes?: DeleteList;
    since?: number;
  };

  /** Active mode (see registry/modes.ts); its policy is applied at every tool call. */
  mode?: ModeDef;

  /** Instructions of a mode chosen mid-session, put in front of the next prompt. */
  modeNote?: string;

  session?: ProviderSession;

  /** The provider session (or, for BYOM agents, its tools) runs inside the project's sandbox. */
  sandboxed = false;

  /**
   * Why the agent has no session right now (e.g. "sandbox stopped"). Its history is kept and
   * messages wait in the queue until the manager gives it a session again.
   */
  paused?: string;
  private queue: Array<{ prompt: string; from: string }> = [];

  /**
   * Set when a message arrives from an agent with lower permissions: the next turn that is not the
   * user's own runs no higher than that sender ("confused deputy" guard; see agent-manager.ts).
   */
  inboxCeiling?: PermissionMode;

  /** The cap in force for the current turn, if any. */
  private turnCeiling?: PermissionMode;

  /** The agent this one is waiting for (delegate, spawn_agent, wait_for_agent), to refuse a wait that never ends. */
  waitingOn?: string;
  private running = false;
  private streaming?: TranscriptEntry;
  private idleWaiters: Array<(result: string | undefined) => void> = [];
  sessionDir?: string;

  /** Prompts to skip before the topic-shift offer may appear again (after the user chose to continue). */
  topicSnooze = 0;

  /** Set by the context_reset tool: the checkpoint to carry over once the turn ends. */
  pendingReset?: string;

  /** Manager hook that restarts the provider session with the checkpoint. */
  onReset?: (summary: string) => Promise<void>;

  constructor(init: RuntimeInit) {
    super();
    this.id             = init.id;
    this.spec           = init.spec;
    this.name           = init.spec.name;
    this.providerName   = init.providerName;
    this.model          = init.model;
    this.cwd            = init.cwd;
    this.parentId       = init.parentId;
    this.depth          = init.depth;
    this.worktree       = init.worktree;
    this.group          = init.group;
    this.ceiling        = init.ceiling;
    this.inheritedTools = init.inheritedTools ?? [];
    this.sessionDir     = init.sessionDir;

    if (this.sessionDir) {
      ensureDir(this.sessionDir);
      this.saveMeta();
    }
  }

  /** Change how the agent is grouped, pinned or archived. */
  organize(patch: { group?: string | null; pinned?: boolean; archived?: boolean }): void {
    if (patch.group !== undefined) {
      this.group = patch.group ?? undefined;
    }

    if (patch.pinned !== undefined) {
      this.pinned = patch.pinned;
    }

    if (patch.archived !== undefined) {
      this.archived = patch.archived;
    }

    this.emit("update");
  }

  /** Change what the agent is for; the agent hears about it before its next prompt. */
  setPurpose(purpose: string | undefined): void {
    this.spec.purpose = purpose?.trim().slice(0, 200) || undefined;

    const note = this.spec.purpose
      ? `[MultiFox: the user set your purpose: ${this.spec.purpose}]`
      : "[MultiFox: the user cleared your purpose]";

    this.modeNote = this.modeNote ? `${this.modeNote}\n\n${note}` : note;
    this.saveMeta();
    this.emit("update");
  }

  /**
   * Permission level in force: the mode's when it sets one, else the agent's own; never above the
   * ceiling, nor above the sender of a message that started the current turn.
   */
  get permissions(): PermissionMode {
    return minPermission(this.mode?.permissions ?? this.spec.permissions, this.ceiling, this.turnCeiling);
  }

  /**
   * Messages read mid-turn (read_inbox) bring the sender's cap into the current turn, since the
   * text is now in the agent's context just as if it had started the turn.
   */
  absorbInboxCeiling(): void {
    if (this.inboxCeiling) {
      this.turnCeiling  = minPermission(this.turnCeiling, this.inboxCeiling);
      this.inboxCeiling = undefined;
    }
  }

  /**
   * A helper's answer is now in this agent's context, like a message: the rest of the turn runs no
   * higher than the helper did, so a helper cannot get its lead to do what it may not do itself.
   */
  capTurn(level: PermissionMode, from: string): void {
    const before = this.permissions;

    this.turnCeiling = minPermission(this.turnCeiling, level);

    if (this.permissions !== before) {
      this.system(
        `📨 answer from ${from}, which runs with fewer permissions (${level}): the rest of this turn is held to ${level}`,
      );
    }
  }

  /** Permission level without the cap of the current turn (what a message sender is compared with). */
  get ownPermissions(): PermissionMode {
    return minPermission(this.mode?.permissions ?? this.spec.permissions, this.ceiling);
  }

  /** The agent's own tool policy with the mode's restrictions on top. */
  get toolPolicy(): ToolPolicy {
    const deny = [...(this.spec.tools.deny ?? []), ...(this.mode?.tools.deny ?? [])];

    return {
      allow:     this.spec.tools.allow,
      deny:      deny.length ? deny : undefined,
      only:      this.mode?.tools.allow,
      editFiles: this.mode?.editFiles,
      ...(this.inheritedTools.length ? { inherited: this.inheritedTools } : {}),
    };
  }

  /** What a helper spawned by this agent inherits: everything above it, plus this agent's own lists. */
  toolLayersForChild(): ToolLayer[] {
    const p = this.toolPolicy;

    return [...this.inheritedTools, { allow: p.allow, deny: p.deny, only: p.only }];
  }

  get busy(): boolean {
    return this.running || this.queue.length > 0;
  }

  /** Empty the window for a new conversation. The JSONL on disk keeps everything, plus a marker. */
  resetConversation(): void {
    this.transcript.length = 0;
    this.streaming         = undefined;
    this.handoff           = undefined;
    this.modeNote          = undefined;
    this.lastResult        = undefined;
    this.autoWakes         = 0;
    this.contextTokens     = 0;
    this.system("conversation cleared");
  }

  /**
   * Drop the transcript from `index` on (a rewind). The JSONL on disk keeps everything, plus a marker,
   * so nothing is lost. The model's context is rebuilt by the manager.
   */
  truncateTranscript(index: number, note: string): void {
    this.transcript.length = Math.min(index, this.transcript.length);
    this.streaming         = undefined;
    this.lastResult        = undefined;
    this.autoWakes         = 0;
    this.contextTokens     = 0;
    this.system(note);
  }

  /** Forget the model's context but keep the visible transcript (a self-requested reset). */
  resetModelContext(): void {
    this.streaming     = undefined;
    this.handoff       = undefined;
    this.modeNote      = undefined;
    this.contextTokens = 0;
  }

  /** The provider session could not be opened (see AgentManager.spawn). */
  startFailed = false;

  attach(session: ProviderSession): void {
    this.session     = session;
    this.paused      = undefined;
    this.startFailed = false;
    this.setState("idle");

    // Messages that arrived while the agent was paused.
    if (this.queue.length) {
      void this.pump();
    }
  }

  /**
   * End the provider session but keep the agent: the turn in flight is cancelled, the history
   * stays, and the agent waits for a new session (sandbox stopped, or moving between the host and
   * the sandbox). Messages sent meanwhile wait in the queue.
   */
  async pause(reason: string): Promise<void> {
    const session = this.session;

    this.session = undefined;
    this.paused  = reason;

    if (session) {
      await session.interrupt().catch(() => undefined);
      await session.close().catch(() => undefined);
    }

    this.setState("idle", `paused: ${reason}`);
  }

  /** Queue a prompt and return; waitForIdle() resolves with the result. */
  send(prompt: string, from: "user" | "system" | string = "user"): void {
    if (from === "user") {
      this.autoWakes = 0;
    }

    this.record({
      ts:   Date.now(),
      kind: from === "user" ? "user" : "message",
      text: prompt,
      meta: from !== "user" ? { from } : undefined,
    });

    this.queue.push({ prompt, from });
    void this.pump();
  }

  /**
   * Resolves with the last assistant result when the agent next becomes idle. Aborting `signal` (the
   * waiting agent was interrupted) ends the wait with an error; this agent keeps working.
   */
  waitForIdle(signal?: AbortSignal): Promise<string | undefined> {
    const stopped = () => new Error(`the user interrupted the wait; ${this.name} keeps working`);

    if (signal?.aborted) {
      return Promise.reject(stopped());
    }

    if (!this.busy && this.state !== "starting") {
      return Promise.resolve(this.lastResult);
    }

    // Its session never started: nothing will ever run the queue, so a lead or a workflow waiting
    // here would wait forever. It gets the reason instead.
    if (this.startFailed) {
      return Promise.resolve(`${this.name} could not start: ${this.detail ?? "unknown error"}`);
    }

    return new Promise((resolve, reject) => {
      const done = (result: string | undefined) => {
        signal?.removeEventListener("abort", stop);
        resolve(result);
      };

      const stop = () => {
        this.idleWaiters = this.idleWaiters.filter((w) => w !== done);
        reject(stopped());
      };

      this.idleWaiters.push(done);
      signal?.addEventListener("abort", stop, { once: true });
    });
  }

  /** Earlier conversation to carry into the next turn after a switch to another provider. */
  handoff?: string;

  /** Hook for the manager: prepend bus messages to the next turn. */
  beforeTurn?: () => string;

  private async pump(): Promise<void> {
    if (this.running || !this.session) {
      return;
    }

    this.running = true;

    try {
      // A paused agent has no session: the rest of the queue waits for the next one.
      while (this.queue.length && this.session) {
        const session = this.session;
        const item    = this.queue.shift()!;
        let prompt    = item.prompt;
        const inbox   = this.beforeTurn?.();

        if (inbox) {
          prompt = `${inbox}\n\n${prompt}`;
        }

        // A turn that carries messages from a less trusted agent runs at that agent's level, so its
        // tool calls ask as they would for the sender. That holds for a turn the user started too:
        // the messages ride along in the same prompt. Only a user turn with no messages is uncapped.
        this.turnCeiling = inbox || item.from !== "user" ? this.inboxCeiling : undefined;

        if (this.turnCeiling && item.from === "user") {
          this.system(`📨 this turn includes messages from a less trusted agent: held to ${this.turnCeiling}`);
        }

        this.inboxCeiling = undefined;

        if (this.modeNote) {
          prompt        = `${this.modeNote}\n\n${prompt}`;
          this.modeNote = undefined;
        }

        if (this.handoff) {
          prompt       = `${this.handoff}\n\n${prompt}`;
          this.handoff = undefined;
        }

        this.turnStartedAt = Date.now();
        this.setState("thinking");

        try {
          await session.send(prompt);

          const reset = this.pendingReset;

          this.pendingReset = undefined;

          if (reset) {
            await this.onReset?.(reset).catch((e: Error) =>
              this.handleEvent({ type: "error", message: `Context reset failed: ${e.message}` }),
            );
          }
        } catch (err) {
          this.handleEvent({ type: "error", message: (err as Error).message });
        } finally {
          this.activeMs += Date.now() - (this.turnStartedAt ?? Date.now());
          this.turnStartedAt = undefined;
          this.turnCeiling   = undefined;
          this.endStream();
        }
      }
    } finally {
      this.running = false;

      if (this.state !== "error" && this.state !== "stopped") {
        this.setState("idle", this.paused ? `paused: ${this.paused}` : undefined);
      }

      const waiters = this.idleWaiters.splice(0);

      for (const w of waiters) {
        w(this.lastResult);
      }

      this.emit("idle", this);
    }
  }

  /** Apply a normalized provider event. */
  handleEvent(ev: AgentEvent): void {
    switch (ev.type) {
      case "text":
        if (ev.delta && this.streaming) {
          this.streaming.text += sanitizeTerminal(ev.text);
          this.emit("update");
        } else {
          this.endStream();
          this.streaming = this.record({ ts: Date.now(), kind: "assistant", text: ev.text });
        }

        if (this.state !== "thinking") {
          this.setState("thinking");
        }

        break;
      case "thinking": {
        const last = this.transcript.at(-1);

        if (last?.kind === "thinking") {
          last.text += sanitizeTerminal(ev.text);
          this.emit("update");
        } else {
          this.record({ ts: Date.now(), kind: "thinking", text: ev.text });
        }

        this.endStream();
        break;
      }
      case "tool_call":
        this.endStream();
        this.record({ ts: Date.now(), kind: "tool_call", text: ev.name, meta: { id: ev.id, input: ev.input } });
        break;
      case "tool_result":
        this.record({
          ts:   Date.now(),
          kind: "tool_result",
          text: ev.output,
          meta: { id: ev.id, name: ev.name, isError: ev.isError },
        });

        break;
      case "status":
        this.setState(ev.state, ev.detail);
        break;
      case "usage":
        this.inputTokens += ev.inputTokens;
        this.outputTokens += ev.outputTokens;
        this.costUsd += ev.costUsd ?? 0;

        if (ev.cacheReadTokens !== undefined) {
          this.cacheRead += ev.cacheReadTokens;
          this.cacheInput += ev.inputTokens;
        }

        this.emit("update");
        break;
      case "context":
        this.contextTokens  = ev.tokens;
        this.reportedWindow = ev.window ?? this.reportedWindow;
        this.emit("update");
        break;
      case "progress":
        this.record({ ts: Date.now(), kind: "system", text: ev.text, meta: { progress: true } });
        break;
      case "error":
        // The session was ended on purpose (paused): its last words are not the agent's error.
        if (this.paused) {
          this.record({ ts: Date.now(), kind: "system", text: `turn cancelled (${ev.message})` });
          break;
        }

        this.record({ ts: Date.now(), kind: "error", text: ev.message });
        this.setState("error", ev.message);
        break;
      case "turn_done":
        this.lastResult = ev.result ?? this.lastResult;
        this.endStream();
        this.emit("turn_done", ev.result);
        break;
    }
  }

  setState(state: AgentState, detail?: string): void {
    const quiet = state === "idle" || state === "stopped";

    if (!quiet) {
      this.idleSince = undefined;
    } else if (this.idleSince === undefined) {
      this.idleSince = Date.now();
    }

    this.state = state;

    // Shown in the rail, status board and session header: a provider's text, cleaned of escapes.
    this.detail = detail === undefined ? undefined : cleanLabel(detail);
    this.emit("update");
  }

  setProgress(percent: number, note?: string): void {
    this.progress = Math.max(0, Math.min(100, Math.round(percent)));

    if (note) {
      this.task = note;
    }

    this.emit("update");
  }

  system(text: string): void {
    this.record({ ts: Date.now(), kind: "system", text });
  }

  async interrupt(): Promise<void> {
    this.queue.length = 0;

    await this.session?.interrupt();

    this.setState("idle", "interrupted");
  }

  /** Answer everyone waiting for this agent (it will not run: its session failed to start). */
  releaseWaiters(): void {
    const text = `${this.name} could not start: ${this.detail ?? "unknown error"}`;

    for (const w of this.idleWaiters.splice(0)) {
      w(text);
    }
  }

  async close(): Promise<void> {
    this.queue.length = 0;

    await this.session?.close().catch(() => undefined);

    this.setState("stopped");

    for (const w of this.idleWaiters.splice(0)) {
      w(this.lastResult);
    }
  }

  snapshot(): AgentSnapshot {
    return {
      id:                this.id,
      name:              this.name,
      purpose:           this.spec.purpose,
      icon:              this.spec.icon,
      role:              this.spec.role,
      provider:          this.providerName,
      model:             this.model,
      mode:              this.mode?.name,
      modeIcon:          this.mode?.icon,
      state:             this.state,
      detail:            this.detail,
      cwd:               this.cwd,
      task:              this.task,
      progress:          this.progress,
      startedAt:         this.startedAt,
      activeMs:          this.activeMs + (this.turnStartedAt ? Date.now() - this.turnStartedAt : 0),
      turnStartedAt:     this.turnStartedAt,
      inputTokens:       this.inputTokens,
      outputTokens:      this.outputTokens,
      costUsd:           this.costUsd,
      contextTokens:     this.contextTokens,
      contextWindow:     this.contextWindow?.(),
      contextBudgeted:   this.contextShare < 1 ? true : undefined,
      cacheHitPct:       this.cacheInput > 0 ? Math.round((this.cacheRead / this.cacheInput) * 100) : undefined,
      parentId:          this.parentId,
      pendingPermission: this.pendingPermission,
      unread:            this.unread,
      worktree:          this.worktree?.branch,
      group:             this.group,
      pinned:            this.pinned,
      archived:          this.archived,
      sandboxed:         this.sandboxed || undefined,
      paused:            this.paused,
    };
  }

  private record(entry: TranscriptEntry): TranscriptEntry {
    // Model output and tool results may carry terminal escapes (clipboard writes, links, cursor
    // moves that hide lines); only colours survive into what is shown and saved.
    entry.text = sanitizeTerminal(entry.text);
    this.transcript.push(entry);

    if (this.transcript.length > MAX_TRANSCRIPT) {
      this.transcript.splice(0, this.transcript.length - MAX_TRANSCRIPT);
    }

    this.unread++;

    // Streamed assistant text is persisted once complete (see endStream).
    if (entry.kind !== "thinking" && entry.kind !== "assistant") {
      this.persist(entry);
    }

    this.emit("update");

    return entry;
  }

  private endStream(): void {
    if (this.streaming) {
      this.persist(this.streaming);
    }

    this.streaming = undefined;
  }

  private persist(entry: TranscriptEntry): void {
    if (!this.sessionDir) {
      return;
    }

    try {
      appendFileSync(join(this.sessionDir, "transcript.jsonl"), JSON.stringify(entry) + "\n");
    } catch {
      // best effort
    }
  }

  private saveMeta(): void {
    if (!this.sessionDir) {
      return;
    }

    writeJson(join(this.sessionDir, "meta.json"), {
      id:        this.id,
      name:      this.name,
      provider:  this.providerName,
      model:     this.model,
      cwd:       this.cwd,
      parentId:  this.parentId,
      worktree:  this.worktree,
      spec:      this.spec,
      startedAt: this.startedAt,
    });
  }
}
