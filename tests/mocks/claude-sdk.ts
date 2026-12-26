/** Fake Claude Agent SDK for `vi.mock`: every query() call lands in `claudeQueries`. */
export const claudeQueries: Array<{ options: any }> = [];

export const createSdkMcpServer = (cfg: unknown) => cfg;

export const tool = (name: string, description: string, shape: unknown, handler: unknown) => ({
  name,
  description,
  shape,
  handler,
});

export function query(args: { options: any }) {
  claudeQueries.push(args);

  return { async *[Symbol.asyncIterator]() {}, close() {}, interrupt: async () => {} };
}
