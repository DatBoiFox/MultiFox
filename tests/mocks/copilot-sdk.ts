/** Fake Copilot SDK for `vi.mock`: the options of every session it opens land in `copilotSessions`. */
export const copilotSessions: any[] = [];

export const defineTool = (name: string, cfg: object) => ({ name, ...cfg });

export const approveAll = () => ({ kind: "approve-once" });

export class CopilotClient {
  async start() {}

  async createSession(cfg: object) {
    copilotSessions.push(cfg);

    return { on: () => () => {}, send: async () => {}, abort: async () => {}, disconnect: async () => {} };
  }
}
