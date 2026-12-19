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

`layout(items, theme, context)` returns a TUI component. A run can contain just one call. Visible assistant text, user messages, notices and tools with different layouts separate runs. Hidden thinking without a label does not. Calls stay in transcript order even if their results arrive in a different order.

- `item.component` is the original call and result without the default box or leading blank line. The layout owns spacing and decoration. Existing `renderShell: "self"` tools keep their framing. Native call and result renderers can check `context.unframed`.
- Read `item.toolCallId`, `toolName`, `cwd`, `args`, `argsComplete`, `isPartial`, `result`, `expanded` and `outputPad` as a snapshot. Arguments can be incomplete while streaming. A final tool result can be a running task receipt. Don't hide errors, receipts or images in a summary.
- Use `item.setExpanded(true)` on the calls represented by a clickable summary. Global expansion still operates on the original calls. Use `context.keyText()` and `context.keyHint()` for configured shortcuts.
- The TUI reuses the component until the snapshots change. Handle width changes in `render(width)`. `context.mode` and `context.rows` follow the current terminal. In regular mode, animating a header in scrollback can force a full redraw. Use `context.requestRender()` for a repaint. Keep the layout free of side effects; a run can split, join or disappear on any frame.

Layouts do not alter saved history, model input, HTML exports or tool execution. `builtin:codex-ui` uses this interface. Disable it to test your layout against Pi's defaults. SDK hosts can opt in with `createCodexUiExtension()`.
