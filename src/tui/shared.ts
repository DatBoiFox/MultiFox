/** Agent states that mean it is working. */
export const BUSY_STATES: ReadonlySet<string> = new Set(["thinking", "tool", "starting"]);

/** `s` in exactly `n` columns of a table: padded, or cut with an ellipsis. */
export function fit(s: string, n: number): string {
  return s.length > n ? s.slice(0, Math.max(0, n - 1)) + "…" : s.padEnd(n);
}
