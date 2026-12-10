import type { FailureChoice } from "../sandbox/manager";
import type { WizardSpec } from "./types";

export const RETRY = "Retry";
export const ON_HOST = "Run without sandbox for this session";
export const STOP = "Stop the agent";

/**
 * Asked when sandbox mode is on but the sandbox did not start. MultiFox does not fall back to the
 * host by itself: isolation was chosen, so running without it is the user's call. With
 * `sandbox.required` the host is not offered. Closing the prompt counts as "stop".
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
        key:      "choice",
        prompt:   `The sandbox did not start: ${reason}`,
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
