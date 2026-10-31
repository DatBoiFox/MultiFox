<!-- Generated from the code by `npm run docs`. -->
# Providers

Built in. Add your own OpenAI-compatible endpoint with `multifox provider add` or `/den add`.

| Name | Adapter | Default model | Models |
|---|---|---|---|
| `claude` | claude | claude-sonnet-5-5 | claude-opus-5-5, claude-sonnet-5-5, claude-haiku-5-5 |
| `copilot` | copilot | provider default |  |
| `openai` | openai-compat | gpt-5 |  |
| `ollama` | openai-compat | qwen3-coder |  |
| `mock` | mock | mock-fox-1 |  |

## Modes

| Mode | Does | Permissions |
|---|---|---|
| `plan` | Read-only investigation; produces a plan, no edits | ask |
| `research` | Web and read-only research that cites its sources | ask |
| `build` | Edits are approved automatically; commands still ask | auto-edits |
| `guided` | Explains each step and asks before doing it | ask |
| `review` | Reads code and diffs, reports findings; no edits | ask |
