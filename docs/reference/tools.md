<!-- Generated from the code by `npm run docs`. -->
# Tools

## Collaboration tools

Every agent gets these, whatever its provider. `delegate_task` and `wait_for_agent` are for leads only.

| Tool | What it does | Arguments |
|---|---|---|
| `list_agents` | List the other agents in this MultiFox session (name, role, provider, state, purpose, current task). |  |
| `multifox_docs` | Search MultiFox's own documentation (commands, config, modes, agents, skills, tools, workflows). Use it before answering questions about how MultiFox works or how to set something up. Returns the best matching sections with their file. | `query` |
| `context_reset` | Checkpoint your work and clear your own context. Call it after finishing a subtask or task-board item, or when told your context is getting full. Put everything you will need in 'summary': the goal, decisions and why, files changed (paths), what is left to do, and open problems. After this turn ends your conversation is dropped and the summary is all you start from. | `summary` |
| `spawn_agent` | Run a defined agent on one self-contained task in its own fresh context and get back only its summary. Use it for side work that would fill your context (searching, reviewing, researching); give the task everything the agent needs, since it does not see your conversation. Available agents: coder (General coding agent); reviewer (Reviews changes for bugs; read-only); scout (Explores a codebase and answers questions; read-only). | `agent`, `task` |
| `send_message` | Send a message to another agent by name, or to '*' to broadcast. Use 'user' to message the human. | `to`, `text` |
| `read_inbox` | Read (and clear) pending messages sent to you by other agents. |  |
| `list_tasks` | List tasks on the shared task board. | `status` |
| `create_task` | Add a task to the shared task board. | `title`, `description` |
| `claim_task` | Claim an open task so other agents know you are working on it. | `id` |
| `complete_task` | Mark a task done (or failed) with a short result summary. | `id`, `result`, `failed` |
| `report_progress` | Report your progress (0-100) and what you are doing now. Shown on the status board. | `percent`, `note`, `task_id` |
| `memory_read` | Read the shared project notes: decisions, conventions and findings that all agents of this project keep. Read them when you start a task. |  |
| `memory_write` | Add a short note to the shared project notes (one line: a decision and why, a convention, a finding other agents or you later will need). Do not log progress or what you did. With mode 'replace' the whole text is replaced, to condense the notes when they are full. | `text`, `mode` |
| `lock_file` | Take an advisory lock on a file before editing it, so other agents do not edit it at the same time. | `path` |
| `unlock_file` | Release a file lock you hold. | `path` |

### Lead only

| Tool | What it does | Arguments |
|---|---|---|
| `delegate_task` | Spawn a helper agent (any provider) to do a task. The helper does not see your conversation: put everything it needs in 'prompt' and list the paths it should start with in 'files'. It also gets the shared project notes. Use 'agent' for a defined agent template (e.g. coder, reviewer, scout) and/or 'provider' (claude, copilot, or a BYOM provider like ollama). workspace 'worktree' gives the helper its own git branch. If wait is true (default) returns the helper's final answer (long answers are cut, with the full text saved to a file). | `title`, `prompt`, `agent`, `provider`, `model`, `workspace`, `wait`, `files` |
| `wait_for_agent` | Wait for a helper agent to finish its current work and return its last answer. | `agent` |

## File and shell tools

Agents on Claude and Copilot bring their own. MultiFox provides these for OpenAI-compatible (BYOM) agents.

| Tool | What it does | Arguments |
|---|---|---|
| `read_file` | Read a text file. Optional 1-based line offset and limit. | `path`, `offset`, `limit` |
| `write_file` | Create or overwrite a file with the given content. | `path`, `content` |
| `edit_file` | Replace an exact string in a file. old_string must be unique unless replace_all is true. | `path`, `old_string`, `new_string`, `replace_all` |
| `list_dir` | List entries of a directory. | `path` |
| `glob` | Find files by glob pattern, e.g. src/**/*.ts | `pattern` |
| `grep` | Search file contents with a JavaScript regex. Returns file:line: text. | `pattern`, `path`, `ignore_case` |
| `bash` | Run a shell command in the workspace and return stdout/stderr. | `command`, `timeout_ms` |

## Context tools (BYOM)

OpenAI-compatible agents also get these. `recall` brings back output the harness cleared to save context; `mcp_load_tools` appears when the MCP servers have many tools, whose schemas are then loaded on request.

| Tool | What it does | Arguments |
|---|---|---|
| `recall` | Get back tool output or older conversation that the harness cleared from your context to save space. Cleared items show an id like c3. Call with `id` to read one (long ones come in parts: use `offset`), with `query` to search all of them, or with nothing to list them. | `id`, `query`, `offset`, `limit` |
| `mcp_load_tools` | Load the full schemas of MCP tools by name (or a short search query); they become callable on the next step. Its description lists the tools there are. | `names`, `query` |
