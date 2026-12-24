# Workflows

A workflow is a saved, multi-step run: agents, shell commands and approval gates, with the order, the parallel parts and the loops written down. You describe it in chat, MultiFox draws the steps for you to confirm, and `/workflow run` runs it.

## Design one in chat

`/workflow new` asks for a name and a description, for example: "after coding, run a security review and a code review in parallel, fix the findings up to 3 times, then ask me before committing". The default model writes the file, MultiFox checks it and shows the steps as a picture. Choose `save`, `discard`, or `change` and say what to change ("add a test step after fix"). `/workflow edit <name>` does the same for a saved workflow.

## The file

Workflows live in `.multifox/workflows/*.yaml` (project) or `~/.multifox/workflows/` (global).

```yaml
name: feature-pipeline
inputs: { task: string }
steps:
  implement:
    agent: coder
    mode: build
    prompt: "{{inputs.task}}"
  review:
    needs: [implement]
    parallel:
      - { agent: security-reviewer }
      - { agent: code-reviewer }
  fix:
    needs: [review]
    if: "{{ steps.review.findings.count > 0 }}"
    agent: coder
    loop: { back_to: review, max: 3 }
  approve:
    needs: [fix]
    gate: human
    message: "Commit the result?"
  commit:
    needs: [approve]
    run: "git commit -am '{{inputs.task}}'"
```

- A step has exactly one of `agent`, `parallel` (several agents at once, results merged), `run` (a shell command in the project root) or `gate: human` (waits for you).
- `needs` lists the steps that must finish first. Steps that do not need each other run side by side.
- `if` skips the step unless the condition holds (`==`, `!=`, `>`, `>=`, `<`, `<=`, or a bare value).
- `loop: { back_to, max }` sends the run back to an earlier step after this one, at most `max` times (up to 10). When the limit is reached the run moves on.
- `permissions` at the top is a ceiling for the agents it starts; an agent never gets more than its own definition allows.

## Results between steps

Every agent step ends with a structured result: `status`, `summary`, `findings` (a list) and `artifacts`. Later steps read them in templates and conditions (`{{steps.review.summary}}`, `steps.review.findings.count`) and receive each earlier step's summary instead of its whole transcript, which keeps handoffs small. A reply without the result block counts as `ok` with the reply as the summary. A step that reports `status: failed`, an agent that errors, or a shell command with a non-zero exit fails the run.

Values placed in a `run` command are passed to the shell as environment variables, never as command text, so a step result cannot add commands (on cmd.exe, which has no safe way to do that, a value is quoted and one it cannot quote is refused).

## Running

- `/workflow` opens a picker of workflows; a workflow opens a menu: run, show, edit, delete.
- `/workflow run <name> [text]`: the text fills the first input; `--<input> value` fills the others. Missing inputs are asked for.
- `/workflow runs` lists runs. `/workflow status [run]` shows the step graph with live state (✔ done, ● running, ✋ waiting, ✖ failed, ⊘ skipped) and opens a menu to approve, reject, cancel or resume.
- At a gate the run waits and a notice appears. `/workflow approve [run]` passes it, `/workflow reject [run]` fails the run.
- `/workflow cancel [run]` stops a run, the agents it started and a running `run:` step. `/workflow resume [run]` continues a run that was interrupted (the session ended) or retries a failed one from the failed step. Without a run, these commands take the latest one.

Agents started by a workflow appear in the rail under the group `wf:<name>` and keep their transcripts, so you can open them to see what a step did.

Run state is saved to `.multifox/state/runs/<id>.json` after every change. A run resumes only if its file is still the one MultiFox wrote (the hash is kept outside the repository), so an agent cannot mark a gate as passed by editing it.

## Trust and limits

A project's workflows only run once the project is trusted (`/trust`), like its agents and tools, because they can run shell commands. Drafts never set permissions. Only manual runs exist; triggers (file change, schedule) are not built yet.
