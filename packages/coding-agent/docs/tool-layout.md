# Tool layouts

Use [pi.registerToolRenderer](extensions.md#piregistertoolrendererresolver) to lay out consecutive calls in the terminal. Return the **same** `layout` function for tools that can share a block. This example gives adjacent file reads a single leading blank line without reimplementing the read renderer:

```ts
import type { ExtensionAPI, ToolLayout } from "@earendil-works/pi-coding-agent";
import { Container, Spacer } from "@earendil-works/pi-tui";

export default function (pi: ExtensionAPI) {
  const reads: ToolLayout = (items) => {
    const block = new Container();
    block.addChild(new Spacer(1));
    for (const item of items) block.addChild(item.component);
    return block;
  };
  pi.registerToolRenderer((name, next) => {
    const native = next();
    if (name !== "read" || native?.renderShell === "self") return native;
    return { ...native, layout: reads };
  });
}
```

`layout(items, theme, context)` returns a TUI component. A run can contain just one call. Visible assistant text, user messages, ordinary custom messages and tools with different layouts separate runs. Hidden thinking without a label does not. Calls and task notifications stay in transcript order even if results arrive in a different order.

- `item.component` is the original call and result without the default box or leading blank line. The layout owns spacing and decoration. Existing `renderShell: "self"` tools keep their framing. Native call and result renderers can check `context.unframed`.
- Read `item.toolCallId`, `toolName`, `cwd`, `args`, `argsComplete`, `isPartial`, `result`, `expanded` and `outputPad` as a snapshot. Arguments can be incomplete while streaming. Don't hide errors, task deliveries or images in a summary.
- Use `item.setExpanded(true)` on the calls represented by a clickable summary. Global expansion still operates on the original calls. Use `context.keyText()` and `context.keyHint()` for configured shortcuts.
- The TUI reuses the component until the snapshots change. Handle width changes in `render(width)`. `context.mode` and `context.rows` follow the current terminal. In regular mode, animating a header in scrollback can force a full redraw. Use `context.requestRender()` for a repaint. Keep the layout free of side effects; a run can split, join or disappear on any frame.

Layouts do not alter saved history, model input, HTML exports or tool execution. `builtin:codex-ui` uses this interface. Disable it to test your layout against Pi's defaults. SDK hosts can opt in with `createCodexUiExtension()`.

## Compaction and branch summaries

Summaries are separate transcript entries, not tool calls. `pi.registerSummaryRenderer((message, options, theme) => ...)` sets their TUI presentation for both live and replayed sessions. Check `message.role` for `compactionSummary` (with `tokensBefore`) or `branchSummary` (with `fromId`). The first extension to register a renderer wins. Return `undefined` to use Pi's standard box.

Pi handles the leading space between entries, clicks and global expansion. Apply `options.outputPad` yourself and use `options.keyText("app.tools.expand")` for the configured shortcut. When expanded, include `options.body` below your heading. It renders the original Markdown with Pi's theme and `summary` transformers, without a header or background. It is absent when collapsed.

The same renderer can define `historyNotice({ tokensBefore, outputPad }, theme)` to style the marker above messages retained by a live compaction. This marker is not expandable or stored in the session. Omit the method or return `undefined` for Pi's standard notice.

## Single-call previews

Keep a tool's summary in its own `renderCall` and `renderResult`, not in the layout. The same preview then works inside Pi's ordinary box, inside a compact row, and on replay. Use `context.expanded` for the full view. The HTML exporter renders both views independently, including the call arguments.

- `web_run` shows the first action and the count of additional operations, not the page body. Expand to see the request and response. Errors remain visible.
- Bash previews the first three screen lines of the command and the last five of its output. A successful task's generated exit line is hidden only while collapsed.
- `write` shows the line count, byte size and up to three screen lines. `edit` keeps small diffs intact and shows change counts and up to eight changed lines for larger diffs.
- Codemode shows up to three nested actions, prioritizing unsuccessful or running calls and file mutations. Pure scripts preview their output. Expand the original call for the script and the result row for its retained output.

## Background tasks

Use `item.task` for decoration. Leave `item.component` in place to keep the native prompt, progress and result previews. Don't parse the model's receipt text or notification XML.

- `undefined`: an ordinary call, including a foreground result, `wait` or `cancel`.
- `"receipt"`: the foreground call has returned (`isPartial` is false), but its task continues in the background.
- `"input"`, `"result"` or `"cancelled"`: a separate notification row. Its `toolCallId` refers to the source call, not a new execution. There are no call arguments. Use `item.result?.isError` to distinguish failed results from successful ones.

Keep the tool's `renderTaskNotice` when wrapping `next()`. It draws the tool-specific body of a progress sample or final result without restarting the original timer. A timeout can show progress from several tools; a wake-up does not consume the notification. An explicit `registerMessageRenderer` for `task-input` or `task-result` takes precedence over the native notification row.

The compact layout groups direct reads from the first argument delta and merges adjacent or overlapping ranges of the same file. Expanding a group shows each original call. Shell commands are classified only after their arguments are complete.

When `wait` times out with several tasks, each ordinary progress sample gets one line. Input requests and images keep their own presentation. Expanding the wait shows the underlying samples without consuming any more output.

### Local task viewer

For [`/tasks`](usage.md#view-background-tasks), return an optional `view` on the `StartedTask` from `ctx.tasks.run`. This belongs to one run, not the tool definition or the transcript layout. `view: { title: command }` provides a list row without a detail view. `summary()` can add a short, synchronous status. Both must be safe to show locally and must not consume `progress()` or modify delivery state.

Only supply `inspect()` if the run has a read-only session transcript. Return `{ kind: "session", entries }` for a finished run. For a live run, expose append-only entries, the current `streamingMessage` if any, and a `subscribe(listener)` that returns an unsubscribe function. The TUI renders the transcript using the normal message and tool components. Release the child session when work settles; keep only the entries needed for replay. The view is not written to session files or sent to the model.
