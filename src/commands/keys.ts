/** Keyboard and mouse reference. Shown by /help and written to docs/reference/keybindings.md. */
export interface KeyHelp {
  keys: string;
  what: string;
}

export const KEY_HELP: KeyHelp[] = [
  { keys: "Tab / Shift+Tab", what: "cycle agents and views (in an agent window Shift+Tab cycles the mode, see /mode)" },
  { keys: "Alt+0..9", what: "jump to an agent by its rail number (0 = home)" },
  { keys: "Ctrl+N", what: "new agent" },
  { keys: "Ctrl+W", what: "leave the window when the input is empty (the agent keeps running), else delete a word" },
  { keys: "Ctrl+B", what: "focus the agents rail (p pin, r rename, z archive, g group by)" },
  { keys: "Ctrl+K", what: "find an agent" },
  { keys: "Ctrl+G", what: "jump to the next agent that needs you" },
  { keys: "Ctrl+P", what: "next model of your recent and starred ones (/model picks, Ctrl+F stars in the picker)" },
  { keys: "Ctrl+S", what: "status board" },
  { keys: "Ctrl+T", what: "task board" },
  { keys: "Ctrl+D", what: "den (providers)" },
  { keys: "Esc", what: "interrupt the agent, or go back" },
  { keys: "PgUp / PgDn", what: "scroll" },
  { keys: "Home / End", what: "top / bottom of the transcript (empty prompt)" },
  {
    keys: "Ctrl+Backspace / Ctrl+Delete",
    what: "delete the word left / right of the cursor (Alt+Backspace works too)",
  },
  { keys: "Ctrl+Left / Ctrl+Right", what: "move the cursor by words" },
  { keys: "Ctrl+O", what: "thinking: collapsed → expanded → hidden (/thinking for progress notes)" },
  { keys: "y / n / a", what: "answer an approval (with an empty input)" },
  { keys: "Ctrl+C", what: "interrupt the agent; when it is idle, clear the input" },
  { keys: "Ctrl+C twice", what: "quit and stop all agents" },
  {
    keys: "Mouse",
    what: "click tabs, rows, buttons and key hints; double click opens a row; wheel scrolls; Shift+drag selects text; --no-mouse turns it off",
  },
];
