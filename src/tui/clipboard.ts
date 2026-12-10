/**
 * Copy text with the terminal's OSC 52 sequence (Windows Terminal, iTerm2, kitty, WezTerm, tmux
 * with set-clipboard, …). Terminals without it ignore the sequence. Returns false when stdout is
 * not a terminal.
 */
export function copyToClipboard(text: string, out: NodeJS.WriteStream = process.stdout): boolean {
  if (!out.isTTY) {
    return false;
  }

  out.write(`\x1b]52;c;${Buffer.from(text, "utf8").toString("base64")}\x07`);

  return true;
}
