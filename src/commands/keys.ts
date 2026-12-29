/** The screens that have keys of their own, with the name the help shows. */
export const KEY_PLACES = {
  home:         "home",
  agent:        "agent window",
  rail:         "agents rail",
  status:       "status board",
  tasks:        "task board",
  den:          "Den (providers)",
  agents:       "/agents",
  skills:       "/skills",
  tools:        "/tools",
  mcp:          "/mcp",
  providers:    "providers list",
  workspaces:   "/workspace",
  sandbox:      "/sandbox",
  context:      "/context",
  capabilities: "/capabilities",
  text:         "text page",
} as const;

export type KeyPlace = keyof typeof KEY_PLACES;

/** Keyboard and mouse reference. Shown by `?` and /help, and written to docs/reference/keybindings.md. */
export interface KeyHelp {
  keys: string;
  what: string;

  /** The screens the key belongs to; without it, it works everywhere. */
  on?: KeyPlace[];
}

const LISTS: KeyPlace[] = ["agents", "skills", "tools", "mcp", "providers"];

export const KEY_HELP: KeyHelp[] = [
  { keys: "?", what: "the keys of the screen you are on (with an empty prompt)" },
  { keys: "Tab / Shift+Tab", what: "cycle agents and views (in an agent window Shift+Tab cycles the mode, see /mode)" },
  { keys: "Alt+0..9", what: "jump to an agent by its rail number (0 = home)" },
  { keys: "Ctrl+N", what: "new agent" },
  { keys: "Ctrl+W", what: "leave the window when the input is empty (the agent keeps running), else delete a word" },
  { keys: "Ctrl+B", what: "focus the agents rail (p pin, r rename, z archive, g group by)" },
  { keys: "Ctrl+K", what: "find an agent" },
  { keys: "Ctrl+G", what: "jump to the next agent that needs you" },
  {
    keys: "Ctrl+P",
    what: "next model of your recent and starred ones (/model picks, Ctrl+F stars in the picker)",
    on:   ["agent"],
  },
  { keys: "Ctrl+S", what: "status board" },
  { keys: "Ctrl+T", what: "task board" },
  { keys: "Ctrl+D", what: "den (providers)" },
  { keys: "Esc", what: "interrupt the agent, or go back" },
  { keys: "PgUp / PgDn", what: "scroll" },
  { keys: "Home / End", what: "top / bottom of the transcript or page (empty prompt)" },
  {
    keys: "Ctrl+Backspace / Ctrl+Delete",
    what: "delete the word left / right of the cursor (Alt+Backspace works too)",
  },
  { keys: "Ctrl+Left / Ctrl+Right", what: "move the cursor by words" },
  { keys: "Ctrl+O", what: "thinking: collapsed → expanded → hidden (/thinking for progress notes)" },
  { keys: "y / n / a", what: "answer an approval (with an empty input)", on: ["agent", "status", "rail"] },
  { keys: "Ctrl+C", what: "interrupt the agent; when it is idle, clear the input" },
  { keys: "Ctrl+C twice", what: "quit and stop all agents" },
  {
    keys: "Mouse",
    what: "click tabs, rows, buttons and key hints; double click opens a row; wheel scrolls; Shift+drag selects text; --no-mouse turns it off",
  },
  { keys: "Enter", what: "send your message; the default agent starts if none runs", on: ["home"] },
  { keys: "Enter", what: "open the selected agent", on: ["rail", "status"] },
  { keys: "← / →", what: "fold / unfold a team (Space toggles)", on: ["rail"] },
  { keys: "p", what: "pin or unpin", on: ["rail"] },
  { keys: "r", what: "rename", on: ["rail"] },
  { keys: "z", what: "archive or restore", on: ["rail"] },
  { keys: "g", what: "change how agents are grouped", on: ["rail"] },
  { keys: "x", what: "interrupt the selected agent", on: ["status"] },
  { keys: "K", what: "end the selected agent", on: ["status"] },
  { keys: "Enter", what: "details of the provider, or connect one", on: ["den"] },
  { keys: "c", what: "sign in or change the connection of the selected provider", on: ["den"] },
  { keys: "o", what: "log out", on: ["den"] },
  { keys: "u", what: "new agent on this provider", on: ["den"] },
  { keys: "s", what: "make it the default provider", on: ["den"] },
  { keys: "n", what: "add a provider", on: ["den"] },
  { keys: "t", what: "test the connection", on: ["den", "providers"] },
  { keys: "l", what: "live quota on or off", on: ["den"] },
  { keys: "r", what: "check all providers again", on: ["den"] },
  { keys: "d", what: "remove the provider (asks first)", on: ["den"] },
  { keys: "Enter", what: "start this agent", on: ["agents"] },
  { keys: "n", what: "new entry", on: LISTS },
  { keys: "v", what: "view it", on: LISTS },
  { keys: "i", what: "import from .claude/", on: ["agents", "skills"] },
  { keys: "e", what: "enable or disable the server", on: ["mcp"] },
  { keys: "d", what: "delete it (asks first)", on: LISTS },
  { keys: "a", what: "add a folder", on: ["workspaces"] },
  { keys: "e / Enter", what: "edit", on: ["workspaces"] },
  { keys: "Space", what: "switch between read-write and read-only", on: ["workspaces"] },
  { keys: "p", what: "make it the primary folder, where agents start", on: ["workspaces"] },
  { keys: "d", what: "remove", on: ["workspaces"] },
  { keys: "m", what: "move additionalDirectories from config.yaml into workspaces.json", on: ["workspaces"] },
  { keys: "s / x / r", what: "start / stop / restart the sandbox", on: ["sandbox"] },
  { keys: "b", what: "rebuild it with the current workspaces", on: ["sandbox"] },
  { keys: "d", what: "remove the sandbox (your files stay)", on: ["sandbox"] },
  { keys: "o", what: "open a shell in it", on: ["sandbox"] },
  { keys: "m", what: "turn sandbox mode on or off", on: ["sandbox"] },
  { keys: "c", what: "check again whether the sandbox can run", on: ["sandbox"] },
  { keys: "a", what: "show everything or less", on: ["context"] },
  { keys: "r", what: "refresh", on: ["context"] },
  { keys: "c", what: "compact the conversation", on: ["context"] },
  { keys: "h", what: "hand off to a fresh session", on: ["context"] },
  { keys: "m", what: "change the model", on: ["context"] },
  { keys: "s", what: "MCP servers", on: ["context"] },
  { keys: "↑ / ↓", what: "scroll", on: ["context", "text"] },
  {
    keys: "a / f / d / w / s / o",
    what: "show all, flagged, what can delete, write or run commands, or what is turned off",
    on:   ["capabilities"],
  },
  { keys: "Enter", what: "details and review: what it can do, what the scan found", on: ["capabilities"] },
  {
    keys: "Space / x",
    what: "turn the selected item on or off in this project / off everywhere",
    on:   ["capabilities"],
  },
  {
    keys: "s / w / b / c",
    what: "your verdict on this version: safe, warning only, block, or the scan's (details page; letting a flagged item load asks first)",
    on:   ["capabilities"],
  },
  {
    keys: "e / t / x",
    what: "on, off in this project, off everywhere (details page)",
    on:   ["capabilities"],
  },
  {
    keys: "d",
    what: "delete the item: lists everything that goes and asks first (details page)",
    on:   ["capabilities"],
  },
  {
    keys: "p",
    what: "security settings: turn the scan, install approval and other protections down or up",
    on:   ["capabilities"],
  },
  {
    keys: "← / → or Enter",
    what: "change the selected security setting (turning one down asks first)",
    on:   ["capabilities"],
  },
  { keys: "r", what: "read every item again, packages and MCP servers included", on: ["capabilities"] },
  { keys: "↑ / ↓", what: "select", on: ["rail", "status", "den", ...LISTS, "workspaces"] },
];

/** The keys to show for a screen: its own first, then those that work everywhere. */
export function keysFor(place: KeyPlace): { here: KeyHelp[]; everywhere: KeyHelp[] } {
  return { here: KEY_HELP.filter((k) => k.on?.includes(place)), everywhere: KEY_HELP.filter((k) => !k.on) };
}
