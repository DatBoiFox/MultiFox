<!-- Generated from the code by `npm run docs`. -->
# Keybindings

Press `?` with an empty prompt to see the keys of the screen you are on.

## Everywhere

| Keys | Action |
|---|---|
| `?` | the keys of the screen you are on (with an empty prompt) |
| `Tab / Shift+Tab` | cycle agents and views (in an agent window Shift+Tab cycles the mode, see /mode) |
| `Alt+0..9` | jump to an agent by its rail number (0 = home) |
| `Ctrl+N` | new agent |
| `Ctrl+W` | leave the window when the input is empty (the agent keeps running), else delete a word |
| `Ctrl+B` | focus the agents rail (p pin, r rename, z archive, g group by) |
| `Ctrl+K` | find an agent |
| `Ctrl+G` | jump to the next agent that needs you |
| `Ctrl+S` | status board |
| `Ctrl+T` | task board |
| `Ctrl+D` | den (providers) |
| `Esc` | interrupt the agent, or go back |
| `PgUp / PgDn` | scroll |
| `Home / End` | top / bottom of the transcript or page (empty prompt) |
| `Ctrl+Backspace / Ctrl+Delete` | delete the word left / right of the cursor (Alt+Backspace works too) |
| `Ctrl+Left / Ctrl+Right` | move the cursor by words |
| `Ctrl+O` | thinking: collapsed → expanded → hidden (/thinking for progress notes) |
| `Ctrl+C` | interrupt the agent; when it is idle, clear the input |
| `Ctrl+C twice` | quit and stop all agents |
| `Mouse` | click tabs, rows, buttons and key hints; double click opens a row; wheel scrolls; Shift+drag selects text; --no-mouse turns it off |

## On the screen: home

| Keys | Action |
|---|---|
| `Enter` | send your message; the default agent starts if none runs |

## On the screen: agent window

| Keys | Action |
|---|---|
| `Ctrl+P` | next model of your recent and starred ones (/model picks, Ctrl+F stars in the picker) |
| `y / n / a` | answer an approval (with an empty input) |

## On the screen: agents rail

| Keys | Action |
|---|---|
| `y / n / a` | answer an approval (with an empty input) |
| `Enter` | open the selected agent |
| `← / →` | fold / unfold a team (Space toggles) |
| `p` | pin or unpin |
| `r` | rename |
| `z` | archive or restore |
| `g` | change how agents are grouped |
| `↑ / ↓` | select |

## On the screen: status board

| Keys | Action |
|---|---|
| `y / n / a` | answer an approval (with an empty input) |
| `Enter` | open the selected agent |
| `x` | interrupt the selected agent |
| `K` | end the selected agent |
| `↑ / ↓` | select |

## On the screen: Den (providers)

| Keys | Action |
|---|---|
| `Enter` | details of the provider, or connect one |
| `c` | sign in or change the connection of the selected provider |
| `o` | log out |
| `u` | new agent on this provider |
| `s` | make it the default provider |
| `n` | add a provider |
| `t` | test the connection |
| `l` | live quota on or off |
| `r` | check all providers again |
| `d` | remove the provider (asks first) |
| `↑ / ↓` | select |

## On the screen: /agents

| Keys | Action |
|---|---|
| `Enter` | start this agent |
| `n` | new entry |
| `v` | view it |
| `i` | import from .claude/ |
| `d` | delete it (asks first) |
| `↑ / ↓` | select |

## On the screen: /skills

| Keys | Action |
|---|---|
| `n` | new entry |
| `v` | view it |
| `i` | import from .claude/ |
| `d` | delete it (asks first) |
| `↑ / ↓` | select |

## On the screen: /tools

| Keys | Action |
|---|---|
| `n` | new entry |
| `v` | view it |
| `d` | delete it (asks first) |
| `↑ / ↓` | select |

## On the screen: /mcp

| Keys | Action |
|---|---|
| `n` | new entry |
| `v` | view it |
| `e` | enable or disable the server |
| `d` | delete it (asks first) |
| `↑ / ↓` | select |

## On the screen: providers list

| Keys | Action |
|---|---|
| `t` | test the connection |
| `n` | new entry |
| `v` | view it |
| `d` | delete it (asks first) |
| `↑ / ↓` | select |

## On the screen: /workspace

| Keys | Action |
|---|---|
| `a` | add a folder |
| `e / Enter` | edit |
| `Space` | switch between read-write and read-only |
| `p` | make it the primary folder, where agents start |
| `d` | remove |
| `m` | move additionalDirectories from config.yaml into workspaces.json |
| `↑ / ↓` | select |

## On the screen: /sandbox

| Keys | Action |
|---|---|
| `s / x / r` | start / stop / restart the sandbox |
| `b` | rebuild it with the current workspaces |
| `d` | remove the sandbox (your files stay) |
| `o` | open a shell in it |
| `m` | turn sandbox mode on or off |
| `c` | check again whether the sandbox can run |

## On the screen: /context

| Keys | Action |
|---|---|
| `a` | show everything or less |
| `r` | refresh |
| `c` | compact the conversation |
| `h` | hand off to a fresh session |
| `m` | change the model |
| `s` | MCP servers |
| `↑ / ↓` | scroll |

## On the screen: /capabilities

| Keys | Action |
|---|---|
| `a / f / d / w / s / o` | show all, flagged, what can delete, write or run commands, or what is turned off |
| `Enter` | details and review: what it can do, what the scan found |
| `Space / x` | turn the selected item on or off in this project / off everywhere |
| `s / w / b / c` | your verdict on this version: safe, warning only, block, or the scan's (details page; letting a flagged item load asks first) |
| `e / t / x` | on, off in this project, off everywhere (details page) |
| `d` | delete the item: lists everything that goes and asks first (details page) |
| `p` | security settings: turn the scan, install approval and other protections down or up |
| `← / → or Enter` | change the selected security setting (turning one down asks first) |
| `r` | read every item again, packages and MCP servers included |

## On the screen: text page

| Keys | Action |
|---|---|
| `↑ / ↓` | scroll |
