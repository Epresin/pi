# Named subagents (EPI)

A subagent has a separate conversation but works in the same directory. It does not see the parent's chat. Give it the context it needs, and remember that its changes affect the same files. Interrupting a run does not roll back changes.

## View agents

Open `/agents` to see running and saved agents on the current branch. The list shows the model, tool count, status, current tool and elapsed time. Use the arrow keys or `j`/`k` to select a row, `Enter` to open the live, read-only transcript, and `Esc` or `q` to go back. The parent keeps working. Press `x` in the list or preview to stop a running agent and request cancellation of its work. A model cannot restart a user-stopped agent by sending a message.

`/tasks` is for [ordinary background tasks](background-tasks.md), not agents. A script can own several agents: the script appears in `/tasks` if it goes into the background, and the individual agents appear in `/agents`.

## Model tools

```js
agent({ name: "review", message: "Review the changes to src/cache.ts. Report races with line references." })
agent_control({ action: "send", name: "review", message: "Also check cancellation." })
agent_control({ action: "status", name: "review" })
```

- `agent` creates a new conversation. Names are unique on the current branch: 1–64 ASCII letters, digits, underscores or hyphens. A direct call returns a named receipt immediately, not the answer.
- `agent_control` with `action: "send"` adds instructions to the active run or starts another run with the saved history and model. It never creates a missing agent. An acknowledgement means the message was queued, not that the child has acted on it.
- `status` inspects one agent without consuming its result. `list` takes no name and summarizes all agents. `cancel` interrupts the named run; after it stops, a model-cancelled agent can receive another message.
- A direct run delivers its final answer automatically or through `wait`, which waits for any agent or ordinary background task. A child handles its own background results before returning. Its internal tool arguments, output and reasoning are not sent as progress. No separate polling or agent-specific wait is required.

In [Codemode](codemode.md), a call that starts a run waits for its final text. A send to a busy agent returns an acknowledgement. Only the script's output is returned to the parent, with no second delivery of the child answers. Cancelling the script also signals any active child calls.

```js
const reports = await Promise.allSettled([
  tools.agent({ name: "api", message: "Review the API change." }),
  tools.agent({ name: "tests", message: "Review the regression tests." }),
]);
return reports.map(r => r.status === "fulfilled" ? r.value : String(r.reason));
```

## Models and lifetime

Configure `fast`, `balanced` and `super` with `/agents-model`. The CLI stores these choices in `codex-subagents.json` under the agent directory. `agent` takes an optional `model` (a tier or `provider/model`) and `reasoning_effort`. The default tier is `balanced`, falling back to the parent model if unset. Explicit `fast` and `super` require configuration. An explicit effort takes precedence over the tier, then the parent; Pi adjusts it to the model's supported levels.

The built-in `subagents` extension loads by default in the EPI CLI. `--exclude-tools agent,agent_control` removes both model tools; `"extensions": ["-builtin:subagents"]` also removes the commands. Children inherit the parent's tool restrictions and project trust, load independent extension instances, and cannot create more agents. They share the provider runtime. Model usage is recorded against the model that answered.

Child transcripts live in the `subagents/` directory beside the parent session. The parent records the selected child history for its current branch. A fork continues from that point without modifying the original child's file. With `--no-session`, child history also stays in memory. Reloading or switching branches stops active runs; restoring a session never re-executes interrupted work.
