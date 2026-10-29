import { EventEmitter } from "node:events";
import { isAbsolute, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { AGENT_NAME_RE, type Config, type McpServerDef } from "../config/schema";
import type { MultiFoxPaths } from "../config/paths";
import type { AgentRole, AgentSnapshot, AgentSpec, PermissionMode } from "./types";
import { AgentRuntime } from "./agent-runtime";
import { MessageBus } from "./event-bus";
import { TaskBoard } from "./task-board";
import { FileLocks } from "./file-locks";
import { createCollabTools } from "./collab-tools";
import { createWorktree, isGitRepo, mergeWorktree, removeWorktree, worktreeDiff, type Worktree } from "./worktree";
import { getAgent, type ScopedAgentDef } from "../registry/agents";
import { listSkills, renderSkills } from "../registry/skills";
import { listMcp } from "../registry/mcp";
import { resolveProviderRef } from "../registry/providers";
import { expandRecord } from "../config/secrets";
import { writeJson } from "../registry/fs-utils";
import { projectTrusted } from "../config/trust";
import { getAdapter, type ProviderContext } from "../providers/provider";
import { UsageService } from "../usage/service";

export interface SpawnOptions {
  /** Agent template name, or a provider ref like "claude", "ollama:llama3.3". */
  agent?: string;
  provider?: string;
  model?: string;
  name?: string;
  workspace?: "shared" | "worktree" | string;
  parentId?: string;
  role?: AgentRole;
  permissions?: PermissionMode;
  prompt?: string;

  /** Rail group; helpers inherit their lead's. */
  group?: string;
}

export interface PendingPermission {
  id: string;
  agentId: string;
  toolName: string;
  input: unknown;
  resolve: (allow: boolean) => void;
}

const MAX_AUTO_WAKES = 10;

/**
 * The single store behind the TUI and CLI: spawns agents, wires them to providers,
 * the message bus, task board and file locks, and emits throttled "change" events.
 */
export class AgentManager extends EventEmitter {
  readonly bus: MessageBus;
  readonly board: TaskBoard;
  readonly locks: FileLocks;

  /** Provider health and usage limits shown in the Den. */
  readonly usage: UsageService;
  private agents = new Map<string, AgentRuntime>();
  private permissions: PendingPermission[] = [];
  private sessionAllowed = new Map<string, Set<string>>();
  private changeTimer?: NodeJS.Timeout;
  private snapshotTimer?: NodeJS.Timeout;
  private stateDir?: string;

  constructor(
    public config: Config,
    public paths: MultiFoxPaths,
    readonly cwd = process.cwd(),
    opts: { persist?: boolean } = {},
  ) {
    super();

    const stateDir = opts.persist === false ? undefined : paths.project.state;

    this.stateDir = stateDir;
    this.bus      = new MessageBus(stateDir);
    this.board    = new TaskBoard(stateDir);
    this.locks    = new FileLocks(stateDir, config.limits.lockTtlSeconds * 1000);
    this.board.on("change", () => this.changed());
    this.locks.on("change", () => this.changed());
    this.usage = new UsageService({ paths: () => this.paths, config: () => this.config });
    this.usage.on("change", () => this.changed());

    this.bus.on("message", (m) => {
      this.emit("message", m);
      this.changed();
    });

    this.bus.on("deliver", (agentId: string) => this.maybeWake(agentId));
  }

  list(): AgentRuntime[] {
    return [...this.agents.values()];
  }

  get(id: string): AgentRuntime | undefined {
    return this.agents.get(id);
  }

  /** Find by id, exact name, or unique name prefix. */
  find(ref: string): AgentRuntime | undefined {
    const byId = this.agents.get(ref);

    if (byId) {
      return byId;
    }

    const all = this.list();

    return (
      all.find((a) => a.name === ref) ??
      (all.filter((a) => a.name.startsWith(ref)).length === 1 ? all.find((a) => a.name.startsWith(ref)) : undefined)
    );
  }

  snapshots(): AgentSnapshot[] {
    return this.list().map((a) => a.snapshot());
  }

  pendingPermissions(): PendingPermission[] {
    return this.permissions;
  }

  notify(message: string): void {
    this.emit("notify", message);
  }

  async spawn(opts: SpawnOptions = {}): Promise<AgentRuntime> {
    const active = this.list().filter((a) => a.state !== "stopped").length;

    if (active >= this.config.limits.maxConcurrentAgents) {
      throw new Error(
        `Concurrent agent limit (${this.config.limits.maxConcurrentAgents}) reached. Close an agent first.`,
      );
    }

    if (opts.name !== undefined && !AGENT_NAME_RE.test(opts.name)) {
      throw new Error(`Invalid agent name '${opts.name}': use 1-40 letters, digits, - and _`);
    }

    const spec = this.resolveSpec(opts);
    const ref  = resolveProviderRef(this.paths, spec.provider);

    if (!ref) {
      throw new Error(`Unknown provider '${spec.provider}'. Add it with /den add or 'multifox provider add'.`);
    }

    const model =
      opts.model ??
      ref.model ??
      spec.model ??
      (ref.name === this.config.defaultProvider ? this.config.defaultModel : undefined) ??
      ref.def.defaultModel;

    const id     = randomUUID().slice(0, 8);
    const parent = opts.parentId ? this.agents.get(opts.parentId) : undefined;
    const name   = this.uniqueName(opts.name ?? spec.name);

    // Workspace
    let cwd = this.cwd;
    let worktree: Worktree | undefined;
    const warnings: string[] = [];

    if (spec.workspace.mode === "path" && spec.workspace.path) {
      cwd = isAbsolute(spec.workspace.path) ? spec.workspace.path : resolve(this.cwd, spec.workspace.path);
    } else if (spec.workspace.mode === "worktree") {
      if (await isGitRepo(this.paths.projectRoot)) {
        try {
          worktree = await createWorktree(this.paths.projectRoot, this.paths.project.worktrees, name, id);
          cwd      = worktree.path;
        } catch (err) {
          warnings.push(`Worktree unavailable (${(err as Error).message}); using the shared workspace.`);
        }
      } else {
        warnings.push("Not a git repository; worktree mode falls back to the shared workspace.");
      }
    }

    const runtime = new AgentRuntime({
      id,
      spec:         { ...spec, name },
      providerName: ref.name,
      model:        model ?? "default",
      cwd,
      sessionDir: join(this.paths.project.sessions, `${new Date().toISOString().slice(0, 10)}-${name}-${id}`),
      parentId:   parent?.id,
      depth:      parent ? parent.depth + 1 : 0,
      worktree,
      group: opts.group ?? parent?.group,
    });

    this.agents.set(id, runtime);
    this.bus.register(id);
    runtime.on("update", () => this.changed());
    runtime.on("idle", () => this.changed());

    runtime.beforeTurn = () => {
      const msgs = this.bus.drain(id);

      return msgs.length
        ? MessageBus.format(msgs, (mid) => (mid === "user" ? "user" : (this.agents.get(mid)?.name ?? mid)))
        : "";
    };

    for (const w of warnings) {
      runtime.system(`⚠ ${w}`);
    }

    runtime.system(`🦊 ${name} started · ${ref.name}:${model ?? "default"} · ${cwd}`);
    this.changed();
    this.emit("spawn", runtime);

    try {
      const adapter = await getAdapter(ref.def.type);

      const ctx: ProviderContext = {
        agentId:      id,
        agentName:    name,
        providerName: ref.name,
        def:          ref.def,
        model,
        cwd,
        projectTrusted:    projectTrusted(this.paths),
        systemPrompt:      this.systemPrompt(runtime),
        mcpServers:        this.mcpFor(spec.mcp),
        tools:             createCollabTools(this, runtime),
        permissions:       spec.permissions,
        toolPolicy:        spec.tools,
        maxTurns:          spec.maxTurns ?? this.config.limits.maxTurns,
        bash:              this.config.bash,
        requestPermission: (toolName, input) => this.requestPermission(runtime, toolName, input),
        checkWrite: (path) => {
          const res = this.locks.canWrite(path, id, cwd);

          return res.ok ? res : { ok: false, holder: this.agents.get(res.holder!)?.name ?? res.holder };
        },
        emit:          (ev) => runtime.handleEvent(ev),
        recordHeaders: (headers) => this.usage.recordHeaders(ref.name, headers),
      };

      runtime.attach(await adapter.createSession(ctx));
    } catch (err) {
      runtime.handleEvent({ type: "error", message: `Failed to start: ${(err as Error).message}` });

      return runtime;
    }

    if (opts.prompt) {
      runtime.send(opts.prompt);
    }

    return runtime;
  }

  private resolveSpec(opts: SpawnOptions): AgentSpec {
    let def: ScopedAgentDef | undefined;
    let providerFromRef: string | undefined;

    if (opts.agent) {
      def = getAgent(this.paths, opts.agent);

      if (!def) {
        if (resolveProviderRef(this.paths, opts.agent)) {
          providerFromRef = opts.agent;
        } else {
          throw new Error(`No agent or provider named '${opts.agent}'. See /agents and /den.`);
        }
      }
    } else if (this.config.defaultAgent) {
      def = getAgent(this.paths, this.config.defaultAgent);
    }

    const provider = opts.provider ?? providerFromRef ?? def?.provider ?? this.config.defaultProvider;

    const baseName =
      def?.name ??
      ((providerFromRef ?? provider)
        .split(":")[0]!
        .replace(/[^a-zA-Z0-9_-]/g, "")
        .slice(0, 30) ||
        "agent");

    const workspace =
      opts.workspace === undefined
        ? (def?.workspace ?? { mode: "shared" as const })
        : opts.workspace.startsWith("path:")
          ? { mode: "path" as const, path: opts.workspace.slice(5) }
          : { mode: opts.workspace as "shared" | "worktree" };

    return {
      name: baseName,
      provider,
      model:        def?.model,
      icon:         def?.icon,
      systemPrompt: def?.systemPrompt,
      role:         opts.role ?? def?.role ?? "solo",
      skills:       def?.skills ?? [],
      mcp:          def?.mcp ?? [],
      tools:        def?.tools ?? {},
      workspace,
      permissions: opts.permissions ?? def?.permissions ?? this.config.permissions,
      maxTurns:    def?.maxTurns,
    };
  }

  private uniqueName(base: string): string {
    const taken = new Set(this.list().map((a) => a.name));

    if (!taken.has(base)) {
      return base;
    }

    for (let i = 2; ; i++) {
      if (!taken.has(`${base}-${i}`)) {
        return `${base}-${i}`;
      }
    }
  }

  private systemPrompt(agent: AgentRuntime): string {
    const skills = listSkills(this.paths).filter(
      (s) => agent.spec.skills.includes(s.name) || agent.spec.skills.includes("*"),
    );

    const role =
      agent.spec.role === "lead"
        ? "You are a LEAD agent: plan, delegate with delegate_task, coordinate via the task board and messages, and integrate results."
        : agent.spec.role === "helper"
          ? "You are a HELPER agent: focus on the task you were given, report progress, and finish with complete_task."
          : "You work directly with the user.";

    return [
      `# MultiFox\nYou are agent '${agent.name}' running inside MultiFox, a multi-agent harness. Other agents may work in parallel, possibly in the same repository.`,
      role,
      "Collaboration tools: list_agents, send_message, read_inbox, list_tasks, create_task, claim_task, complete_task, report_progress, lock_file, unlock_file.",
      "Call report_progress at meaningful milestones. Before editing a file that another agent might touch, take lock_file and release it when done.",
      `Working directory: ${agent.cwd}`,
      agent.spec.systemPrompt ?? "",
      renderSkills(skills),
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  private mcpFor(names: string[]): Record<string, McpServerDef> {
    const all = listMcp(this.paths).filter((m) => !m.def.disabled && (names.includes(m.name) || names.includes("*")));

    return Object.fromEntries(
      all.map((m) => [
        m.name,
        "command" in m.def
          ? { ...m.def, env: expandRecord(m.def.env) }
          : { ...m.def, headers: expandRecord(m.def.headers) },
      ]),
    );
  }

  private requestPermission(agent: AgentRuntime, toolName: string, input: unknown): Promise<boolean> {
    if (this.sessionAllowed.get(agent.id)?.has(toolName)) {
      return Promise.resolve(true);
    }

    return new Promise((resolvePromise) => {
      const prev = agent.state;

      const entry: PendingPermission = {
        id:      randomUUID().slice(0, 8),
        agentId: agent.id,
        toolName,
        input,
        resolve: (allow) => {
          this.permissions = this.permissions.filter((p) => p !== entry);

          const next = this.permissions.find((p) => p.agentId === agent.id);

          agent.pendingPermission = next ? { id: next.id, toolName: next.toolName, input: next.input } : undefined;

          if (!next) {
            agent.setState(prev === "waiting" ? "tool" : prev);
          }

          this.changed();
          resolvePromise(allow);
        },
      };

      this.permissions.push(entry);

      if (!agent.pendingPermission) {
        agent.pendingPermission = { id: entry.id, toolName, input };
      }

      agent.setState("waiting", `approve ${toolName}?`);
      this.emit("permission", entry);
      this.changed();
    });
  }

  /** Answer the oldest pending permission for an agent. "always" allows the tool for the rest of the session. */
  resolvePermission(agentId: string, answer: "yes" | "no" | "always"): boolean {
    const p = this.permissions.find((x) => x.agentId === agentId);

    if (!p) {
      return false;
    }

    if (answer === "always") {
      const set = this.sessionAllowed.get(agentId) ?? new Set<string>();

      set.add(p.toolName);
      this.sessionAllowed.set(agentId, set);
    }

    p.resolve(answer !== "no");

    return true;
  }

  /** Wake an idle agent when a message arrives (bounded to avoid agent ping-pong loops). */
  private maybeWake(agentId: string): void {
    const a = this.agents.get(agentId);

    if (!a || a.busy || a.state === "stopped" || a.state === "error" || a.state === "starting") {
      return;
    }

    if (a.autoWakes >= MAX_AUTO_WAKES) {
      a.system("📨 new message (auto-wake limit reached; send any prompt to continue)");

      return;
    }

    a.autoWakes++;
    a.send("You have new messages (above). Respond or act on them as appropriate.", "system");
  }

  /** Send a message from the user to an agent (or "*") through the bus. */
  sendFromUser(to: string, text: string): void {
    if (to === "*") {
      this.bus.send("user", "*", text);

      return;
    }

    const a = this.find(to);

    if (!a) {
      throw new Error(`No agent named '${to}'`);
    }

    this.bus.send("user", a.id, text);
  }

  async interrupt(ref: string): Promise<void> {
    const a = this.require(ref);

    for (const p of this.permissions.filter((x) => x.agentId === a.id)) {
      p.resolve(false);
    }

    await a.interrupt();
  }

  async kill(ref: string): Promise<void> {
    const a = this.require(ref);

    for (const p of this.permissions.filter((x) => x.agentId === a.id)) {
      p.resolve(false);
    }

    await a.close();

    this.bus.unregister(a.id);
    this.locks.releaseAll(a.id);
    this.board.releaseOwner(a.id);
    this.agents.delete(a.id);
    this.sessionAllowed.delete(a.id);
    this.changed();
  }

  async diff(ref: string): Promise<string> {
    const a = this.require(ref);

    if (!a.worktree) {
      throw new Error(`${a.name} is not in worktree mode`);
    }

    return (await worktreeDiff(a.worktree)) || "(no changes)";
  }

  async merge(ref: string, opts: { cleanup?: boolean } = {}): Promise<string> {
    const a = this.require(ref);

    if (!a.worktree) {
      throw new Error(`${a.name} is not in worktree mode`);
    }

    if (a.busy) {
      throw new Error(`${a.name} is still working; wait or /stop it first`);
    }

    const res = await mergeWorktree(this.paths.projectRoot, a.worktree, `MultiFox: ${a.name} - ${a.task ?? "changes"}`);

    if (opts.cleanup) {
      await this.kill(a.id);
      await removeWorktree(this.paths.projectRoot, a.worktree, true);
    }

    return res;
  }

  async shutdown(): Promise<void> {
    await Promise.all(this.list().map((a) => a.close()));

    clearTimeout(this.snapshotTimer);
    clearTimeout(this.changeTimer);
    this.writeSnapshot();

    try {
      const { shutdownCopilot } = await import("../providers/copilot");

      await shutdownCopilot();
    } catch {
      // Copilot SDK never loaded
    }
  }

  private require(ref: string): AgentRuntime {
    const a = this.find(ref);

    if (!a) {
      throw new Error(`No agent '${ref}'`);
    }

    return a;
  }

  /** Throttled change notification (~10 fps) so the TUI never re-renders per token. */
  private changed(): void {
    if (this.changeTimer) {
      return;
    }

    this.changeTimer = setTimeout(() => {
      this.changeTimer = undefined;
      this.emit("change");
    }, 100);

    this.scheduleSnapshot();
  }

  /** Persist agent snapshots (1/s) so `multifox status` in another terminal can see them. */
  private scheduleSnapshot(): void {
    if (!this.stateDir || this.snapshotTimer) {
      return;
    }

    this.snapshotTimer = setTimeout(() => {
      this.snapshotTimer = undefined;
      this.writeSnapshot();
    }, 1000);

    this.snapshotTimer.unref();
  }

  writeSnapshot(): void {
    if (!this.stateDir) {
      return;
    }

    try {
      writeJson(join(this.stateDir, "agents.json"), {
        pid:       process.pid,
        updatedAt: Date.now(),
        agents:    this.snapshots(),
      });
    } catch {
      // best effort
    }
  }
}
