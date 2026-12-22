# Use Pi in the terminal

Run `pi` from the folder you want to work in. Pi uses that folder to discover files, instructions, and configuration, and to group saved sessions. If you have not installed Pi or chosen a model yet, follow the [Quickstart](quickstart.md).

Pi may ask whether you trust the working folder before loading its project resources. See [Project trust](security.md#understand-project-trust).

<p align="center"><img src="images/interactive-mode.png" alt="Pi interactive mode showing a conversation, editor, and status information" width="750"></p>

The transcript shows your prompts, Pi's responses, tool calls, results, and errors. You write prompts and commands in the editor. The footer shows the current folder, session, model, context usage, and accumulated usage and cost.

## Enter a prompt

Type a request and press `Enter` to send it. Use `Shift+Enter` to add a line, or press `Ctrl+G` to work on a longer prompt in your configured external editor.

To include files or images:

- Type `@` to search for a file and insert its path into your prompt. The `@` only opens the search: selected files and folders are inserted as plain paths, and the search continues inside a selected folder.
- Press `Tab` to complete a path.
- Paste an image or drag it into a compatible terminal.

## Follow Pi's work

Pi shows each tool call and result while it works. Press `Ctrl+O` to expand or collapse tool output. Press `Ctrl+T` to show or hide thinking blocks.

EPI's `builtin:codex-ui` extension places adjacent tool calls together, using the current theme. A working dot pulses while a call is pending. `↗ background` marks a task receipt, **not** a successful result. The result arrives separately. The terminal title also animates while the agent works.

Consecutive file reads and simple searches appear as `Exploring` or `Explored`. Click the summary to see the original calls and output. Edits, failed calls, image results and background receipts stay separate. A collapsed Codemode row shows actions, failures and timing. Expand it to inspect the script and output. Grouping is for display only, not a check that a command is safe.

`Context compacted` and `Branch summary` each take one line when collapsed. The token count on a compaction is the context size **before** compaction. Click the row to read that summary, or use `Ctrl+O` to expand summaries and tool output together.

After a live compaction, a single line above the retained messages points to `/tree` for the full history. It scrolls with the chat. When the summary is already at the top (including on resume), there is no extra notice.

For Pi's standard layout, disable `codex-ui` in `pi config` or add `"-builtin:codex-ui"` to the `extensions` array in `settings.json` and run `/reload`. This doesn't change your theme or enabled tools. Extension authors can supply a [tool layout](tool-layout.md) without replacing the tools.

The startup header lists the instructions and resources Pi loaded. The editor border indicates the current thinking level. The footer updates as the model uses context and reports usage.

Pi does not ask before every tool call. Review commands and changed files, and use a sandbox for untrusted or unattended work. See [Security](security.md).

## View background tasks

The top right of the footer shows how many background tasks are running on the current conversation branch. Nested work counts once: a Codemode script running two Bash commands shows `1 background task`. The count disappears when no tasks are running in the background.

Open `/tasks` while Pi is working or idle. Running tasks appear above recent results. Use `Left` and `Right` to filter by tool, `Up` and `Down` to select a task, and `Esc` to go back. This list is local to the running session, not restored from a saved conversation.

For a subagent, `Enter` opens its live or finished conversation in read-only mode. The parent keeps working. `Ctrl+O` and `Ctrl+T` change only the preview. Bash and Codemode have no detail view. Opening the list or preview never consumes model output.

**`x` requests cancellation without confirmation**, in either the list or the preview. `stopping` means cleanup is in progress. Once confirmed, Pi tells the model the task was cancelled by the user. This stops only that run and does not undo changes already made. A subagent can still continue from its last successful answer.

## Change direction

You can send more input while Pi is working:

| What you want | Action |
|---|---|
| Adjust the current task | Type a message and press `Enter` |
| Add work after the current task | Type a message and press `Alt+Enter` |
| Return queued messages to the editor | Press `Alt+Up` |
| Stop the current task | Press `Escape` |

A message sent with `Enter` waits until the current response and its tool calls finish, then guides the next response. A follow-up sent with `Alt+Enter` waits until Pi finishes the current task. Aborting returns queued messages to the editor.

Windows Terminal reserves some Alt shortcuts. See [Terminal Setup](terminal-setup.md) for the Windows alternatives.

## Change the model or settings

Type `/` to search the available commands. The commands you will use most often are:

- `/model` selects a model. Press `Ctrl+L` to open the same selector.
- `/thinking` selects how much reasoning the current model uses. Press `Shift+Tab` to cycle through supported levels.
- `/login` and `/logout` manage provider access.
- `/settings` changes common preferences.

Prompt templates, skills, and extensions can add more commands to the same menu. See [Choose a Model](models.md), [Configuration](configuration.md), or the complete [Slash Commands reference](slash-commands.md).

## Continue or start over

Pi saves sessions automatically unless session persistence is disabled.

- `/new` starts a new session.
- `/resume` opens another saved session.
- `/name` gives the current session a recognizable name.
- `/session` shows its file, ID, message count, token usage, and cost.

Use `/tree`, `/fork`, or `/clone` when you want to explore another approach without losing existing work. Use `/compact` to reduce the conversation history sent to the model. See [Sessions and Context](sessions.md) for these workflows.

After leaving Pi, run `pi --continue` from the same folder to resume its most recent session.

## Review usage across sessions

Run `/usage` in the terminal to see a snapshot of saved sessions across projects. It starts on the all-time graph. Switch periods with `Tab` or the arrow keys and views with `v`. Use `PageUp` and `PageDown` for long reports. `Esc` cancels a scan or closes the dashboard.

- **Graphs:** `m` cycles cost, fresh tokens, messages and reasoning tokens. `g` groups by provider, model, thinking level or total. `c` switches between cumulative and per-period values. Select a line in the legend with `Up`/`Down` and toggle it with `Enter`.
- **Table:** `Enter` expands a provider. `/` filters providers and models, `x` hides a provider, and `a` clears filters. Totals follow the visible rows. `Tokens` counts input, output and cache writes. Unlike `/session`, it excludes cache reads. `Cache` includes reads and writes.
- **Insights:** Review project costs, long contexts and possible cache misses. These are estimates from local records, not a subscription balance or network traffic measurements.

The dashboard counts standalone [usage entries](session-format.md#usageentry), including subagents and cache warming, under the recorded model without adding assistant messages. Forked copies of those entries count once. Opening the dashboard does not call a model or add a message to the conversation.

The first scan reads local session files and caches accounting metadata in `<agent-dir>/usage-extension-cache.json`. Subsequent scans reparse only new or changed files. Press `e` to export the current view as CSV (graphs or table) or JSON (insights). Files go to `/tmp` or the system temporary directory unless you set `"usage-extension": { "exportDir": "~/Downloads" }` in your user settings. Insights can include project names.

EPI bundles [@tmustier/pi-usage-extension 0.10.2](https://github.com/tmustier/pi-extensions/tree/f23ac467240c5517bcfd9f3db061032765074974/usage-extension) with the [usage-entry fix](https://github.com/tmustier/pi-extensions/pull/152) and Pi [keybindings](keybindings.md#usage-dashboard). Disable `builtin:usage` in `pi config` if you prefer another implementation. An external extension registering `/usage` takes precedence.

## Run a terminal command

Prefix a command with `!` to run it and include its output in the conversation:

```text
!git status
```

Use `!!` when you want to run a command without sending its output to the model.

## Copy, export, or share results

Press `Ctrl+X` or run `/copy` to copy the last assistant response. Use `/export` to save the session as HTML or JSONL.

Use `/share` to upload the session and get a viewer link. By default, Radius authentication makes the artifact visible to your Radius organization; otherwise, Pi creates a private GitHub gist through the GitHub CLI. The [`sessionShareDestination`](settings.md#sessions-and-context) setting can force either destination. Review the session first because it can contain prompts, tool output, file contents, and credentials exposed during the conversation.

## Adjust the terminal

Fullscreen mode, the default, keeps the editor and status area fixed while the transcript scrolls within the terminal window. Regular mode uses the terminal's normal scrollback. Choose a mode through `/settings` or `--tui-mode`.

Terminal support for mouse input, keyboard shortcuts, and inline images varies. See [Terminal Setup](terminal-setup.md) for platform-specific configuration and [Keybindings](keybindings.md) for every configurable shortcut. Run `/hotkeys` to inspect the shortcuts active in your current session.

## Collect diagnostic information

When troubleshooting terminal rendering or conversation state, run `/debug`. Pi writes the rendered terminal lines and current session messages to `pi-debug.log` in your [agent directory](configuration.md#agent-directory).

Review this file before sharing it. It can contain prompts, model responses, tool output, file contents, and terminal data.
