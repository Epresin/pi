# Background tasks

In EPI, a long tool call can keep running while the model works on something else in the same session. For example, the model can start a build, review the diff while it runs, then use the build output to decide what to fix. The call runs once. A receipt with a task ID means the work is still running, not that it succeeded.

[Subagents](subagents.md) share `wait` and automatic delivery but use names, `agent_control`, and `/agents`. They do not appear in `/tasks`, `task_control` or `getBackgroundTasks()`. A Codemode script that calls agents is still one ordinary script task.

## Start a task

The `bash`, `powershell`, and `codemode` tools wait up to 10 seconds by default. A call that finishes sooner returns its usual result. Otherwise Pi returns a receipt and moves the call to the background. A steering message can make an eligible call yield earlier.

For ordinary calls, omit `yield_time_ms`. It limits only the first foreground wait, not the tool's runtime or a later `wait()`. Pi clamps positive values to 3,000–30,000 ms on Linux (including WSL) and macOS, or 10,000–30,000 ms on native Windows. The host running Pi determines the range: calling `powershell.exe` from WSL still uses the Linux minimum.

Use `0` to start in the background immediately. For example, the model can pass these arguments to `bash`:

```json
{ "command": "npm run build", "yield_time_ms": 0 }
```

For [Codemode](codemode.md), set the option on the script's first line:

```js
// @options: {"yield_time_ms": 0}
const build = await tools.bash({ command: "npm run build" });
return { exitCode: build.exit_code, tail: build.output.slice(-2000) };
```

The whole script moves to the background and still occupies its worker. Nested calls, including `tools.bash()` here and an extension's `ctx.executeTool()`, wait for the actual result. They never return a background receipt.

## Check, wait, or cancel

Run `/tasks` to open the current branch’s task list. Use the arrow keys to select a task, `x` to cancel it while it is running, and `Esc` to close the list. The selection follows the task ID as tasks finish.

Running tasks appear first, followed by recent outcomes, newest finish first. Rows show the ID, tool, state, elapsed time and an optional label. The ID, not the label, identifies a task. The session admits up to 32 background-capable calls at a time, including calls still in their foreground window. It keeps up to 32 recent status records, without evicting running tasks or undelivered results.

Once a call moves to the background, Pi makes these tools available to the model, subject to [`--tools` and `--exclude-tools`](cli.md#tools). Codemode scripts cannot call them.

| Model call | Behavior |
|---|---|
| `task_control({ action: "list" })` | List running and recent tasks without output. |
| `task_control({ action: "status", id })` | Inspect one task’s timing and recent output without consuming it. |
| `task_control({ action: "cancel", id })` | Request cancellation. |
| `wait({})` | Wait up to 30 seconds for any task or directly launched agent to finish. Steering interrupts the wait. |
| `wait({ timeout_ms: 0 })` | Return any ready results or check progress immediately. |
| `wait({ timeout_ms: 120000 })` | Wait up to two minutes, returning sooner if a task finishes. |

Pi delivers the result to the conversation automatically. Use `wait` only when further work depends on a result. Waiting and automatic delivery do not add the same result to context twice.

A wait timeout is not a task failure. It returns a snapshot of the running tasks, with elapsed time, time since the last text output (or “none yet”), and new text since the previous snapshot. For example, a build can print `BUILD SUCCESSFUL` before its shell exits. The task stays running until the tool actually finishes or is cancelled. `timeout_ms` accepts integers from 0 to 2,147,483,647. It affects just this wait, not the tool's deadline, and does not schedule periodic model requests.

`status` shows a snapshot of up to 8,192 recent characters. Checking it twice does not advance `wait` or acknowledge a result. Only a timed-out `wait` advances the unread position. While a finished task is retained in memory, `status` can show the tail of its final text. Switching branches or reloading restores the recorded status, not the in-memory preview.

Previews include shell output and text explicitly emitted by a Codemode script (`text()` and `console.*`), not the private output of its nested calls. Extension tools can report cumulative text snapshots via `onUpdate`. Long previews keep the tail and mark omitted text. If a `tool_result` hook could filter output, Pi reports timing but withholds previews. Final text snapshots are also withheld if a `message_end` hook could rewrite delivery. The final result omits a previously shown exact text prefix when possible; reformatted or truncated results can repeat preview text.

Stopping the current response does not cancel tasks already in the background. Their results wait for the next prompt instead of restarting the model after an abort. Print and JSON modes wait for background results before exiting.

Exiting, reloading, or switching branches requests cancellation of outstanding tasks. Extension tools must honor their abort signal. On resume, Pi recovers saved results and marks receipts without a final outcome as `interrupted`. It does not rerun the operation or assume its effects were rolled back.

## Enable an extension tool

Set `background` on the [tool definition](extensions.md#custom-tools). For example, to give an existing `buildTool` a 15-second wait that the model can override:

```ts
pi.registerTool({
  ...buildTool,
  background: { mode: "auto", yieldMs: 15000, allowOverride: true },
});
```

A background tool must have an object parameter schema. When the policy allows overrides, Pi adds `yield_time_ms` to the model-facing schema and explains it once in the tool description. This also reaches models that accept raw scripts instead of JSON arguments. The tool's `execute` receives only its own arguments. The same host limits apply to a tool's `yieldMs` default and a model's `yield_time_ms` override. Both accept integers from 0 to 2,147,483,647 before clamping; zero always yields immediately.

A tool can supply `backgroundLabel(params)` to return a short public label or `undefined`. Pi calls it only when a call yields, normalizes it to one line and limits it to 80 characters. Never include secrets: the label appears in the receipt, task list, progress, completion and saved history. The built-in shells use the command name and recognizable actions; Codemode uses a recognizable call name, not the script or its arguments.

Do not combine `executionMode: "sequential"` with a background policy other than `disabled`. Sequential tools must finish before other tools run. Returning a receipt would break that guarantee, so Pi rejects the registration and keeps any previous definition. Use `pi.getAllTools()` to inspect the effective `background` policy.

`BackgroundPolicy` supports four modes:

| Policy | Behavior |
|---|---|
| `{ mode: "disabled" }` or omitted | Run in the foreground. Pi leaves the parameter schema unchanged. |
| `{ mode: "auto", yieldMs, allowOverride }` | Yield after `yieldMs` milliseconds. Only allow `yield_time_ms` when `allowOverride` is `true`. |
| `{ mode: "manual" }` | Yield only when the model explicitly supplies `yield_time_ms`. |
| `{ mode: "always" }` | Run in the background immediately. |

## Observe tasks from the SDK

The receipt is the original call's tool result. Its `details` contain `{ backgroundTask: { id, toolName, label?, toolCallId, status: "running", startedAt } }`. Use `isBackgroundReceipt(details)` to recognize it. The later result appears as a visible custom message (`customType: "background-result"`, `display: true`), not a second tool result for the same call.

[SDK](sdk.md) hosts can use these `AgentSession` methods:

- `getBackgroundTasks()` returns a read-only list of `BackgroundTaskInfo` records with the same fields as `backgroundTask` and `endedAt` when the end time is known. The status is `running`, `completed`, `failed`, `cancelled`, or `interrupted`.
- `cancelBackgroundTask(id: string)` requests cancellation and returns a boolean.
- `subscribeBackgroundTasks(listener)` calls the listener without arguments only on state changes. Read the list again in the listener and call the returned function to unsubscribe.

RPC exposes no additional task commands.
