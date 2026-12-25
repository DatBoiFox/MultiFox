# Saving tokens

Input tokens are most of the bill: every step of a turn sends the whole conversation again. Keeping the context small and the start of the prompt stable matters far more than short answers.

## See it

- The footer shows `ctx 42%` for the agent on screen: green below 60%, yellow from 60%, red from 80%. Click it to run `/compact`.
- `/context [agent]` (or `/ctx`) draws the window as a grid, one colour per category (system prompt, tools, messages and so on), with free space and the part kept free for compaction, and lists the MCP servers with their state and cost. It works on a new agent too, before the first message. `a` (or `/context all`) adds every skill, memory file and server, `r` refreshes, `c` compacts, `h` hands off. Claude and Copilot report their own figures; for OpenAI-compatible agents MultiFox estimates them from the text length.
- The session header shows `cache 87%`, the share of input served from the prompt cache (providers that report it). The Den shows the same for a provider under "This session".
- The `↑` figure counts input tokens and is much larger than `↓` (output) because of the resending.

## Shrink it

- `/compact` summarizes the older part of the conversation and keeps the newest turns word for word. On providers MultiFox runs itself (OpenAI-compatible endpoints) it also happens by itself at `limits.compactAt` of the context window (default 0.75, `0` turns it off). If you set a `fast` alias on the same provider, it writes the summaries. Claude compacts through its own engine, so `/compact` passes the command through; Copilot manages its own history.
- Saved output that agents can `recall` and long helper answers are deleted at startup once nothing touched them for `cleanup.keepDays` days (default 30, `0` keeps them). Transcripts stay.
- On OpenAI-compatible agents, old tool output (file reads, searches, command output) is cleared by itself at `limits.pruneAt` of the context window (default 0.5, `0` turns it off). Each result becomes a one-line stub such as `[cleared c3 · read_file src/a.ts · ~4200 tokens · recall c3 to get it back, or run the tool again]`. The full text is kept in `context/` next to the session log, and the agent gets it back with the `recall` tool (`recall id=c3`, `recall query=...` to search, or no arguments to list). Compaction keeps the full text of the turns it summarized the same way, and the summary names the ids. The current turn and the newest ~25% of the window are never touched, and a result that a later identical call repeated word for word is dropped too. Compaction then only has to run when this is not enough. When it does, it updates the previous summary under fixed headings (Goal, Constraints, Decisions, Files, Commands, Open problems, Next steps) instead of summarizing it again.
- `/handoff` summarizes the conversation, starts a fresh session on the same agent and carries only the summary over.
- `/clear` starts over with nothing carried.
- Long shell and MCP output is trimmed before it reaches the model: colour codes and progress bars are dropped, repeated lines are folded, and the head and tail are kept.
- With many MCP tools, OpenAI-compatible agents only see a name list and call `mcp_load_tools` for the ones they need.

## Nudges

- When a prompt has little in common with a long conversation, MultiFox asks "Start a fresh chat?" with three choices: continue, new chat, new chat with a summary. Switch it off with `nudges.topicShift: false`.
- When the mode changes (plan to build) in a big conversation, it offers to carry over a summary only. Switch it off with `nudges.phaseHandoff: false`.

## Agents managing themselves

Agents (except helpers) have a `context_reset(summary)` tool. They are told to call it after finishing a task-board item or subtask, and they get a reminder once their context passes 60%. The summary is saved as `checkpoint.md` in the session folder and starts the next turn; the window keeps showing the whole conversation.

## Shared notes

All agents of a project share a short notes file, `.multifox/state/memory.md` (the state folder ignores itself in git; capped at 6000 characters, about 1500 tokens). `memory_read` returns it and `memory_write` adds a one-line note signed with the agent's name (`mode: replace` rewrites it, to condense). Agents are told to read it when they start a task and to note decisions, conventions and findings, not progress. The notes are put in front of an agent after a `context_reset`, a `/handoff` and a provider switch, so what the team learned survives a fresh context. Helpers can read and write them too.

## Small briefs for helpers

`delegate_task` starts a helper with only what the lead writes in `prompt`, an optional `files` list of paths to start with, and the shared notes. The lead's conversation is never copied over. Helpers are asked for a final answer under 300 words, and an answer over 6000 characters is cut in the lead's context with a pointer to the whole text in `.multifox/state/results/<task>.md` (the same for `wait_for_agent`). A lead can open that file when it needs the detail.

## Going back: /rewind and /branch

- `/rewind` opens a list of your prompts in the conversation (newest first). Choosing one drops that turn and everything after it, and the agent carries on from what came before. `/rewind 3` does the same without the list; `/rewind` is also `/undo`. The dropped turns are no longer sent on every step, so it saves tokens as well as undoing a wrong turn. The session log on disk keeps everything.
- **Files are not reverted.** Rewinding changes the conversation only. If the agent edited files in the turns you dropped, undo those yourself (for example with git) or tell the agent.
- The earlier conversation is carried into the next prompt as text, the same way a model switch does it, so tool output from earlier turns is not replayed.
- `/branch [turn]` starts a second agent (`<name>-branch`, or `--name x`) from the conversation up to before that turn, or all of it, with the same provider, model and mode. The original is untouched, so you can try two approaches side by side. An agent with its own worktree gets a fresh one: the original's file changes are not in it.
- Both need an idle agent.

## Context budgets in teams

Helpers do one focused job, so they get a smaller context budget than the lead. With `limits.helperContextShare` (default `0.5`) a helper may use half of its model's window: pruning, compaction and the `ctx` percentage all count against that smaller number. Set it to `0` or `1` to give helpers the whole window. The budget applies to OpenAI-compatible providers, where MultiFox runs the agent loop; Claude and Copilot manage their own context and are not limited.

The status board (`Ctrl+S`) has a `CTX` column for every agent and a line naming the agents that hold the most context right now, so you can see which one to `/compact`, `/handoff` or `/clear`. A `*` after a percentage means that agent has a budget below the model's window.
