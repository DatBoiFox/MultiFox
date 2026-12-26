/** Agent states that mean it is working. */
export const BUSY_STATES: ReadonlySet<string> = new Set(["thinking", "tool", "starting"]);

/** `s` in exactly `n` columns of a table: padded, or cut with an ellipsis. */
export function fit(s: string, n: number): string {
  return s.length > n ? s.slice(0, Math.max(0, n - 1)) + "…" : s.padEnd(n);
}

/** Terminal cells a character takes: 2 for East Asian wide and emoji, 0 for combining marks. */
export function cellWidth(ch: string): number {
  const c = ch.codePointAt(0)!;

  if (
    (c >= 0x300 && c <= 0x36f) ||
    (c >= 0x200b && c <= 0x200f) ||
    (c >= 0xfe00 && c <= 0xfe0f) ||
    (c >= 0x20d0 && c <= 0x20ff)
  ) {
    return 0;
  }

  const wide =
    (c >= 0x1100 && c <= 0x115f) ||
    (c >= 0x2e80 && c <= 0x303e) ||
    (c >= 0x3041 && c <= 0x33ff) ||
    (c >= 0x3400 && c <= 0x4dbf) ||
    (c >= 0x4e00 && c <= 0x9fff) ||
    (c >= 0xa000 && c <= 0xa4cf) ||
    (c >= 0xac00 && c <= 0xd7a3) ||
    (c >= 0xf900 && c <= 0xfaff) ||
    (c >= 0xfe30 && c <= 0xfe4f) ||
    (c >= 0xff00 && c <= 0xff60) ||
    (c >= 0xffe0 && c <= 0xffe6) ||
    (c >= 0x1f000 && c <= 0x1faff) ||
    (c >= 0x20000 && c <= 0x3fffd);

  return wide ? 2 : 1;
}

/** Terminal cells a string takes. */
export function stringWidth(s: string): number {
  let n = 0;

  for (const ch of s) {
    n += cellWidth(ch);
  }

  return n;
}
