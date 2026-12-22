# SDK

`@earendil-works/pi-coding-agent` embeds Pi in a Node.js or Bun process. It provides direct TypeScript access to the agent, sessions, tools, models, and resources used by the command-line application.

Use the SDK for in-process TypeScript integration. For a language-independent or isolated subprocess, see [CLI Integration](cli-integration.md).

```typescript
import { createAgentSession } from "@earendil-works/pi-coding-agent";

const { session } = await createAgentSession();

try {
  await session.prompt("What tools can you use?");
  console.log(session.getLastAssistantText());
} finally {
  session.dispose();
}
```

This uses the working directory, discovered resources, stored settings, and configured credentials. `prompt()` resolves when the run finishes.

The [complete minimal example](../examples/sdk/01-minimal.ts) also streams text events. All [SDK examples](../examples/sdk/) are typechecked with the repository.

<a id="session-management"></a>

## Session lifecycle

`createAgentSession()` creates an `AgentSession`. The session owns one conversation, its model and tools, queued messages, compaction state, and extension runtime.

Read current state through `session.messages`, `session.model`, `session.thinkingLevel`, `session.systemPrompt`, and `session.getActiveToolNames()`.

`session.systemPrompt` is read-only and returns the current effective system prompt, including changes that have not yet been sent to the model. Tool changes are declared to the model before the next request.

<a id="sessionmanager-api"></a>

### Session storage

Sessions are persistent by default. `SessionManager` owns the persisted or in-memory entry tree and tracks its active leaf. Branching changes that leaf without deleting abandoned branches. When Pi reconstructs model context, the manager selects the active branch and applies compaction.

`SessionManager` is authoritative for finalized model context. Restore external history by constructing the session with a manager containing those entries. Assigning `session.agent.state.messages` does not replace persisted context.

Use an in-memory manager when the host does not want session files:

```typescript
import { createAgentSession, SessionManager } from "@earendil-works/pi-coding-agent";

const { session } = await createAgentSession({
  sessionManager: SessionManager.inMemory(),
});
```

See the checked [sessions example](../examples/sdk/11-sessions.ts) for creating, opening, continuing, listing, and forking sessions. [Session File Format](session-format.md) defines the persisted JSONL contract, and [Message Types](message-types.md) defines transcript values. For exact methods and signatures, use the exported TypeScript declarations or [`session-manager.ts`](../src/core/session-manager.ts).

`cwd` selects the workspace used for project resource discovery, context files, session grouping, and built-in tool paths. Pass it explicitly when the target differs from `process.cwd()`.

`session.dispose()` aborts active work, invalidates extension contexts, disconnects from the agent, and removes event listeners. Call it when the session is no longer needed.

`AgentSessionRuntime` adds `newSession()`, `switchSession()`, `fork()`, and `importFromJsonl()`. Each operation replaces the active `AgentSession` and recreates services for the target working directory. A replaced model runtime is disposed, so a factory must return either a new one or the same one every time, never an earlier one.

After a runtime replacement, subscriptions belong to the old `AgentSession` and must be rebound. See the [session runtime example](../examples/sdk/13-session-runtime.ts).

## Prompting

`prompt()` handles extension commands and expands file-based prompt templates before ordinary user messages enter the agent. For an accepted agent run, it resolves after the run finishes, including automatic retries.

A prompt sent while the session is already streaming must specify whether it should steer the current run or follow it. Calling `prompt()` without that choice rejects rather than guessing. This also applies to prompts sent while the session is idle: if another prompt starts a run while this one runs its `input` handlers or auth checks, for example two `prompt()` calls in the same tick, it is queued into that run or rejected the same way.

A steering message enters after the current assistant turn and its tool calls. A follow-up enters after the current run finishes its pending work. `steer()` and `followUp()` expose those behaviors directly and return `"queued"` if the input was queued (including after an extension transformed it), or `"handled"` if an extension consumed it.

Unaccepted input stays queued across cancellation, failed next-turn preparation and terminal provider errors. Use `clearQueue()` to withdraw it. A new user prompt includes the previous run's remaining steering before the new instruction, not after it. If the only input is withdrawn during `turn_start`, `turn_cancelled` closes that turn without an assistant response. A remaining queue does not restart a failed run. Automatic model retries apply to provider responses, not to locally synthesized errors such as a failed preparation hook.

`abort()` invalidates pending input preparation, requests cancellation and waits for the session to become idle. `waitForIdle()` also waits for input hooks, reload, settlement handlers and the work they schedule. A settled handler can still see `ctx.isIdle() === true` and navigate the tree. Do not await the session's own idle barrier from a handler that must return before settlement.

A prompt submitted from outside the session during `agent_settled` waits for those handlers, then follows the same validation, error and completion path as any other prompt. Stopping the preceding run does not discard a new request. A later `abort()` or disposal rejects requests that are still waiting to start. From inside an awaited settlement handler, a prompt instead returns on queueing to avoid waiting for its own handler. A stopped run cannot restart itself from that handler.

### Asynchronous notifications

Capture the branch **before** starting work. Pass that entry ID back to the same session when the result arrives:

```typescript
const source = session.sessionManager.getLeafId();
const result = await collectReport();
await session.enqueueNotification({ customType: "report", content: result, display: true }, source);
```

An available session starts a run. A busy session accepts the notification for later delivery, so awaiting this call does not guarantee that a model has seen it. Results arriving during tool execution are batched after the tool results. A retry repeats its original request before notifications are injected. `clearQueue()` affects user input, not these notifications. A notification leaves the pending set when the session accepts its message, not when the UI renders it.

After cancellation or a terminal failure, automatic starts pause until an explicit prompt or idle `sendCustomMessage(..., { triggerTurn: true })`. This distinction is by API, not by detecting human input. A timer calling the explicit trigger can start a new run; use `enqueueNotification()` for work that must respect a stop. Notifications whose source is not on the current branch wait for it to become reachable again. Omitting the source uses the current leaf at enqueue time. The pending set is in memory only and is discarded on disposal. Accepted messages use the existing session history.

## Subscribing to events

Subscribe before prompting when the host needs streamed output:

```typescript
const unsubscribe = session.subscribe((event) => {
  if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
    process.stdout.write(event.assistantMessageEvent.delta);
  }
});

try {
  await session.prompt("Explain this repository");
} finally {
  unsubscribe();
}
```

Session events report message updates, tool execution, queues, compaction, retries, and run lifecycle changes.

`session.subscribe()` observes `message_end` after the extension replacement hook and the session write. Treat event data as read-only; use the extension hook to change a message. Session observers do not block the run. Observer errors are logged, not retried as model failures. If a message write fails, `prompt()` rejects without publishing that message's `message_end`. Earlier messages in the same tool batch may already be in history.

`agent_end` marks the end of one low-level agent run, but automatic recovery or queued work can still follow.

`agent_settled` marks the end of a run including its retries. Handlers can request a subsequent run; use `waitForIdle()` outside those handlers to wait for that work too.

## Configuring a session

Without overrides, the factory creates a `ModelRuntime`, file-backed `SettingsManager`, persistent `SessionManager`, `DefaultResourceLoader`, and the configured default tools.

Each boundary can be supplied explicitly:

- `modelRuntime`, `model`, `thinkingLevel`, and `scopedModels` control model access and selection.
- `settingsManager` supplies merged settings or an in-memory configuration.
- `sessionManager` supplies persistent or in-memory conversation history.
- `resourceLoader` supplies extensions, skills, prompt templates, themes, and context files.
- `customTools` registers definitions. `tools`, `noTools`, and `excludeTools` select among registered tools.

The SDK defaults to `wait` and `cancel`. Both are model-only: `session.getCallableToolNames()` does not include them. The [CLI defaults](cli.md#tools) do not apply to `createAgentSession()`: registering a tool such as `bash` with `defaultActive: false` does not select it by name. To add a file reader, register and select it explicitly:

```typescript
import { createAgentSession, createReadToolDefinition, defineTool } from "@earendil-works/pi-coding-agent";

const { session } = await createAgentSession({
  customTools: [defineTool(createReadToolDefinition(process.cwd()))],
  tools: ["wait", "cancel", "read"],
});
```

Names in settings, an allowlist, or a resumed transcript do not bring back a missing implementation. An extension can also register a definition with `pi.registerTool()`. See [the Task walkthrough](../design/validate-tasks.md) for a tool that starts work and accepts input.

Use `DefaultResourceLoader` when you want standard discovery with selected overrides. Supply a custom `ResourceLoader` when the host owns resource storage and discovery completely.

<a id="inlineextension"></a>

Inline extension factories can be supplied through `DefaultResourceLoader`. Give one an `InlineExtension` name only when it needs a stable name in diagnostics and startup output. A named inline extension with `replaceable: true` is left out when another extension registers a tool, command, or flag with a name it registers during loading, instead of both loading with a conflict. The CLI's built-in Bash, codemode, tool search, and MCP extensions are replaceable. A named entry with `builtin: true` is not an inline extension: it supplies the code of the `builtin:<name>` extension, which loads like a configured extension file. It loads by default, is listed in `pi config`, and is disabled by `-builtin:<name>` in the `extensions` setting or by `noExtensions`; `additionalExtensionPaths: ["builtin:<name>"]` loads it explicitly. It loads after project trust is resolved, so it cannot handle `project_trust`. The CLI's built-in extensions use it.

For non-interactive Bash, add `createTaskBashExtension()` to the loader's `extensionFactories` and enable it with `tools: ["wait", "cancel", "bash"]`. The default has no execution deadline. A host can set one with `createTaskBashExtension({ timeoutSeconds: 600 })`; it is independent of the fixed 30-second foreground window for model calls. `prompt()` can finish before a background task does. Keep the session open to receive its `task-result` message; use `await session.beginShutdown()` before disposal to cancel and join outstanding work.

For [subagents](cli.md#subagents), add `createSubagentExtension()` to `extensionFactories` and select `tools: ["wait", "cancel", "subagent"]`. Delegation requires a model call, not `executeToolDirect()`. Child sessions recreate the parent's loaded extension factories, not live `customTools` objects. To make a tool available to children, register it through a factory and enable it in the parent. Keep the session open for delivery as with Bash.

For [web search](cli.md#web-search), add `createWebRunExtension()` to `extensionFactories` and enable `web_run` in `tools`. The extension uses the session's `openai-codex` OAuth credentials independently of the chat provider. It does not create tasks.

For the terminal [usage dashboard](usage.md#review-usage-across-sessions), add `createUsageExtension()` to `extensionFactories`. It registers only `/usage`, not a model tool. `ctx.sessionManager.getCustomSessionDir()` returns the configured session directory, or `undefined` for Pi's default per-project storage.

<a id="codemode-mcp"></a>

The CLI loads `codemode`, `tool_search`, and MCP as built-in extensions. SDK sessions do not; add `createCodemodeExtension()`, `createToolSearchExtension()`, and `createMcpExtension()` to the `extensionFactories` of `DefaultResourceLoader`. In the SDK, select `codemode` and `tool_search` with `tools: ["+codemode", "+tool_search"]` or `defaultTools`, or let MCP activate them as needed (`codemode` for servers with `codemode` exposure, `tool_search` for servers with `deferred` exposure). The MCP extension connects its servers on `session_start`, so call `session.bindExtensions()`. See [Codemode and MCP](../examples/sdk/14-codemode-mcp.ts).

See the focused examples for [models](../examples/sdk/02-custom-model.ts), [tools](../examples/sdk/05-tools.ts), [extensions](../examples/sdk/06-extensions.ts), and [full control](../examples/sdk/12-full-control.ts).

## Examples

| Example | Purpose |
|---|---|
| [Minimal](../examples/sdk/01-minimal.ts) | Create, prompt, observe, and dispose a session |
| [Custom model](../examples/sdk/02-custom-model.ts) | Select a model and thinking level |
| [System prompt](../examples/sdk/03-custom-prompt.ts) | Replace or append to the system prompt |
| [Skills](../examples/sdk/04-skills.ts) | Discover, filter, and add skills |
| [Tools](../examples/sdk/05-tools.ts) | Register optional tools and compare the model and script selections |
| [Extensions](../examples/sdk/06-extensions.ts) | Load file-based and inline extensions |
| [Context files](../examples/sdk/07-context-files.ts) | Add or replace project instructions |
| [Prompt templates](../examples/sdk/08-prompt-templates.ts) | Add file-style prompt templates |
| [Credentials](../examples/sdk/09-api-keys-and-oauth.ts) | Configure credential and model storage |
| [Settings](../examples/sdk/10-settings.ts) | Supply file-backed or in-memory settings |
| [Sessions](../examples/sdk/11-sessions.ts) | Control session persistence and restoration |
| [Full control](../examples/sdk/12-full-control.ts) | Replace default discovery and state services |
| [Session runtime](../examples/sdk/13-session-runtime.ts) | Replace the active session safely |
| [Codemode and MCP](../examples/sdk/14-codemode-mcp.ts) | Add the `codemode`, `tool_search`, and MCP extensions |

<a id="exports"></a>

## Resources

- [Choose a Model](models.md) covers model selection and compatible endpoints; [Providers](providers.md) covers credentials and provider-specific setup.
- [Configuration](configuration.md) explains normal discovery and settings; [Settings](settings.md) lists every setting.
- [Sessions and Context](sessions.md) explains session behavior; [Session Format](session-format.md) defines persisted entries; [Message Types](message-types.md) defines shared transcript values.
- [Extensions](extensions.md), [Skills](skills.md), and [Prompt Templates](prompt-templates.md) document resources supplied through a `ResourceLoader`.
- [CLI Integration](cli-integration.md) covers print, JSON, and RPC alternatives to an in-process SDK integration.
