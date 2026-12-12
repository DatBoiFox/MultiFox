import type { FailureChoice } from "../sandbox/manager";
import type { AgentRuntime } from "../core/agent-runtime";
import { openInTerminal, terminalLaunch } from "../sandbox/terminal";
import type { Command, CommandContext, WizardSpec } from "./types";

export const RETRY = "Retry";
export const ON_HOST = "Continue without sandbox (this session)";
export const STOP = "Stop the agent";

/**
 * Asked when sandbox mode is on but the sandbox is not available or did not start. MultiFox does
 * not fall back by itself (not to the host, not to another backend): isolation was chosen, so
 * running without it is the user's call. With `sandbox.required` the host is not offered. Closing
 * the prompt counts as "stop".
 */
export function sandboxFailurePrompt(
  reason: string,
  allowHost: boolean,
  answer: (choice: FailureChoice) => void,
): WizardSpec {
  const options = allowHost ? [RETRY, ON_HOST, STOP] : [RETRY, STOP];
  let answered  = false;

  const once = (c: FailureChoice) => {
    if (!answered) {
      answered = true;
      answer(c);
    }
  };

  return {
    title: "Sandbox did not start",
    steps: [
      {
        key: "choice",
        prompt: allowHost
          ? `The sandbox did not start: ${reason.replace(/\.$/, "")}. Continue without the sandbox?`
          : `The sandbox did not start: ${reason}`,
        options:  options,
        default:  RETRY,
        validate: (v) => (options.includes(v) ? undefined : `Pick one of: ${options.join(", ")}`),
      },
    ],
    onDone: (a) => {
      const c: FailureChoice = a.choice === RETRY ? "retry" : a.choice === ON_HOST ? "host" : "stop";

      once(c);

      return c === "retry" ? "Starting the sandbox again…" : c === "host" ? undefined : "Agent not started";
    },
    onCancel: () => once("stop"),
  };
}

// ── /sandbox ───────────────────────────────────────────────────────────

const YES = "yes";
const NO  = "no";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** A yes/no prompt that runs `action` on yes. */
function confirm(title: string, prompt: string, action: () => Promise<string>): WizardSpec {
  return {
    title,
    steps:  [{ key: "ok", prompt, options: [YES, NO], default: NO }],
    onDone: (a) => (a.ok === YES ? action() : "Cancelled"),
  };
}

/** Run a sandbox action with a progress notice; the result (or error) is the next notice. */
async function act(ctx: CommandContext, doing: string, action: () => Promise<string>): Promise<void> {
  ctx.ui.notify(doing);

  try {
    const msg = await action();

    ctx.ui.notify(msg, msg.includes("⚠") ? "warn" : "ok");
  } catch (err) {
    ctx.ui.notify((err as Error).message, "error");
  }
}

/** "2 agents are running in the sandbox" (or "" when none). */
function agentsLine(ctx: CommandContext): string {
  const n = ctx.manager.sandboxAgents().filter((a) => !a.paused).length;

  if (!n) {
    return "";
  }

  const busy = ctx.manager.busyInSandbox().length;

  return `${plural(n, "agent")} ${n === 1 ? "is" : "are"} running in the sandbox${busy ? ` (${busy} working)` : ""}`;
}

/** Open a shell inside the sandbox in a new terminal window. */
export async function openSandboxShell(ctx: CommandContext): Promise<void> {
  const { sandbox } = ctx.manager;

  if ((await sandbox.support()).state !== "ready") {
    return ctx.ui.notify("The sandbox is not available here (see /sandbox)", "warn");
  }

  if (!(await sandbox.status())) {
    return ctx.ui.notify(`${sandbox.name} does not exist yet: start it first (/sandbox start)`, "warn");
  }

  const sh     = sandbox.backend.shellCommand(sandbox.name, sandbox.guestDir(ctx.manager.cwd));
  const launch = terminalLaunch(sh.command, sh.args);

  if (launch && (await openInTerminal(launch))) {
    return ctx.ui.notify(`Opened a shell in ${sandbox.name} in a new terminal window`, "ok");
  }

  ctx.ui.notify("Could not open a terminal window. Run this in another terminal: multifox sandbox shell", "warn");
}

/**
 * Sandbox mode on or off for this session. Running agents restart in the new place; their
 * MultiFox history stays, the provider's own session does not.
 */
export function sandboxModeAction(ctx: CommandContext, on: boolean, yes = false): void {
  const { manager } = ctx;

  if (on === manager.sandbox.enabled) {
    return ctx.ui.notify(`Sandbox mode is already ${on ? "on" : "off"}`);
  }

  if (!on && manager.config.sandbox.required) {
    return ctx.ui.notify("sandbox.required is set in your global config, so sandbox mode stays on", "warn");
  }

  const live = manager.list().filter((a) => a.state !== "stopped" && (a.session || a.paused));
  const run  = () => manager.setSandboxMode(on);

  if (!live.length || yes) {
    return void act(ctx, on ? "Turning sandbox mode on…" : "Turning sandbox mode off…", run);
  }

  ctx.ui.startWizard(
    confirm(
      `Sandbox mode ${on ? "on" : "off"}`,
      `Turn sandbox mode ${on ? "on" : "off"} for this session? ${plural(live.length, "agent")} restart ${on ? "inside the sandbox" : "on the host"}${manager.busyInSandbox().length || live.some((a) => a.busy) ? " (turns in progress are cancelled)" : ""}. MultiFox keeps their history; the Claude or Copilot session itself starts over, with the conversation passed in as text.`,
      run,
    ),
  );
}

/** Stop, restart, rebuild or remove, asking first when agents use the sandbox (always for rebuild and remove). */
export function sandboxAction(
  ctx: CommandContext,
  what: "start" | "stop" | "restart" | "rebuild" | "rm",
  yes = false,
): void {
  const { manager } = ctx;
  const name        = manager.sandbox.name;
  const using       = agentsLine(ctx);

  switch (what) {
    case "start":
      return void act(ctx, `Starting the sandbox ${name}…`, () => manager.startSandbox());
    case "stop": {
      const run = () => manager.stopSandbox();

      return using && !yes
        ? ctx.ui.startWizard(
            confirm(
              "Stop the sandbox",
              `${using}, stop it? Their turns are cancelled and they pause (history kept) until it runs again.`,
              run,
            ),
          )
        : void act(ctx, `Stopping the sandbox ${name}…`, run);
    }
    case "restart": {
      const run = () => manager.restartSandbox();

      return using && !yes
        ? ctx.ui.startWizard(
            confirm(
              "Restart the sandbox",
              `${using}, restart it? Their turns are cancelled; they continue in the restarted sandbox.`,
              run,
            ),
          )
        : void act(ctx, `Restarting the sandbox ${name}…`, run);
    }
    case "rebuild": {
      const run = () => manager.rebuildSandbox();

      return yes
        ? void act(ctx, `Rebuilding the sandbox ${name}…`, run)
        : ctx.ui.startWizard(
            confirm(
              "Rebuild the sandbox",
              `Delete ${name} and create it again with the current workspaces? Your files stay; packages installed inside it are lost.${using ? ` ${using}: they continue in the new one.` : ""}`,
              run,
            ),
          );
    }
    case "rm": {
      const run = () => manager.removeSandbox();

      return yes
        ? void act(ctx, `Removing the sandbox ${name}…`, run)
        : ctx.ui.startWizard(
            confirm(
              "Remove the sandbox",
              `Delete ${name}? Your files on the host are kept; packages installed inside it are lost.${using ? ` ${using}: they pause.` : ""}`,
              run,
            ),
          );
    }
  }
}

/** Asked when the workspaces changed while the sandbox runs: rebuild it now so agents see the new folders? */
export function rebuildNowPrompt(ctx: CommandContext): WizardSpec {
  const NOW   = "Rebuild now";
  const LATER = "Later";
  const using = agentsLine(ctx);

  return {
    title: "Workspaces changed",
    steps: [
      {
        key:     "choice",
        prompt:  `The sandbox still has the old folders. Rebuild it now?${using ? ` ${using}: their turns are cancelled and they continue in the new one.` : ""} Packages installed inside it are lost.`,
        options: [NOW, LATER],
        default: LATER,
      },
    ],
    onDone: async (a) => {
      if (a.choice !== NOW) {
        return "The sandbox is rebuilt when MultiFox starts next, or with /sandbox rebuild";
      }

      return ctx.manager.rebuildSandbox();
    },
  };
}

export const START_SANDBOX = "Start sandbox";
export const WITHOUT = "Continue without sandbox (this session)";

/**
 * A message for an agent that waits for a stopped sandbox: start it, or turn sandbox mode off for
 * this session (the same choice as a failed start). Either way the message is sent afterwards.
 */
export function pausedAgentPrompt(ctx: CommandContext, agent: AgentRuntime, send: () => void): WizardSpec {
  const CANCEL  = "Cancel";
  const options = ctx.manager.config.sandbox.required ? [START_SANDBOX, CANCEL] : [START_SANDBOX, WITHOUT, CANCEL];

  return {
    title: `${agent.name} is paused`,
    steps: [
      {
        key:    "choice",
        prompt: `${agent.name} waits for the sandbox (${agent.paused}). Your message is sent once it runs again.`,
        options,
        default:  START_SANDBOX,
        validate: (v) => (options.includes(v) ? undefined : `Pick one of: ${options.join(", ")}`),
      },
    ],
    onDone: async (a) => {
      if (a.choice === CANCEL) {
        return "Message not sent";
      }

      const msg =
        a.choice === START_SANDBOX ? await ctx.manager.startSandbox() : await ctx.manager.setSandboxMode(false);

      send();

      return msg;
    },
  };
}

const SUBS = ["status", "on", "off", "start", "stop", "restart", "rebuild", "rm", "shell", "check"];

export const sandboxCommand: Command = {
  name:    "sandbox",
  aliases: ["sbx"],
  group:   "Manage",
  usage:   "/sandbox [status | on | off | start | stop | restart | rebuild | rm | shell | check] [--yes]",
  description:
    "The project's sandbox (sbx microVM or Docker container): state, folders, start/stop/rebuild, shell, sandbox mode on/off",
  complete: (_ctx, i) =>
    i === 0
      ? SUBS.map((value) => ({
          value,
          detail: {
            status:  "open the Sandbox panel",
            on:      "turn sandbox mode on for this session",
            off:     "turn sandbox mode off for this session",
            start:   "start the sandbox (and resume paused agents)",
            stop:    "stop the sandbox (agents pause)",
            restart: "stop and start it again",
            rebuild: "delete and create it again with the current workspaces",
            rm:      "delete it (host files are kept)",
            shell:   "open a shell inside it in a new terminal window",
            check:   "check again whether the sandbox can run here",
          }[value],
        }))
      : [],
  async run({ positional, flags }, ctx) {
    const [sub = "status"] = positional;
    const yes              = !!flags.yes || !!flags.y;

    switch (sub) {
      case "status":
      case "panel":
        return ctx.ui.setView({ kind: "sandbox" });
      case "on":
      case "off":
        return sandboxModeAction(ctx, sub === "on", yes);
      case "start":
      case "stop":
      case "restart":
      case "rebuild":
        return sandboxAction(ctx, sub, yes);
      case "rm":
      case "remove":
        return sandboxAction(ctx, "rm", yes);
      case "shell":
        return openSandboxShell(ctx);
      case "check":
      case "doctor": {
        const s = await ctx.manager.sandbox.support(true);

        ctx.ui.notify(
          s.state === "ready"
            ? `Sandbox available (${s.summary ?? s.backend})`
            : "The sandbox cannot run here yet (see /sandbox)",
          s.state === "ready" ? "ok" : "warn",
        );

        return;
      }
      default:
        throw new Error(`Unknown /sandbox ${sub}. Try: ${SUBS.join(", ")}`);
    }
  },
};
