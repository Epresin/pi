# Codemode

The `codemode` tool lets the model write a JavaScript script that calls pi's other tools and runs non-LLM models, such as decision models and image models. Only the script's output reaches the model, so a script can run calls in parallel and filter large results before the model sees them. The [CLI](cli.md#enable-codemode) selects it by default. [SDK hosts](sdk.md#codemode-mcp) can opt in.

## Scripts

The tool input is raw JavaScript source, not JSON and not a markdown code fence. It runs as the body of an async function in a QuickJS sandbox, so top-level `await` and `return` work. The sandbox has no Node APIs, file system, network, or timers; scripts reach the outside world only through tools and `models`.

A script may start with an options line. It must be the first line; an options line anywhere else fails the call before the script runs:

```js
// @options: {"max_output_tokens": 2000}
```

The only option, `max_output_tokens` (default 10000), limits the output. Longer output keeps its start and end, and the full text is written to a temp file whose path is included in the result. A script fails when its output passes 16777216 characters of text and base64 image data or 100000 `text()`, `image()`, and `console` calls; write large data to a file with a tool instead.

A model call waits up to 30 seconds and returns immediately if the script finishes sooner. If the script is still running, the model receives a task ID and progress so far. The same script continues in the background. The session delivers its result automatically. Direct SDK calls without a session delivery point always wait for completion.

### Progress from a running script

To limit the CLI to Bash, Codemode and the task controls, run `pi --tools 'wait,cancel,bash,codemode'`. The running receipt and each `wait` timeout show new `text()`, `console.*` and `image()` items. They also list active calls with elapsed times and, for managed calls, their own task IDs. These snapshots do not include call arguments, tool results or stored values. Each progress update uses at most 10,000 estimated tokens of script text (less if `max_output_tokens` is smaller) and four images. Further images and following items remain pending.

```js
text("Starting build");
const build = await tools.bash({ command: "npm run build" });
return build.exit_code;
```

If the build is still running, the receipt shows `Starting build` and the Bash task ID. A subsequent wait timeout updates the elapsed time without repeating `Starting build`. The script receives the complete `build` value; only the exit code is returned to the model in this example. A completion notification wakes `wait` and arrives separately with any remaining items and the return value or error. Cancelling the script also stops its children and discards undelivered output.

The result starts with `Script completed` or `Script failed`, the wall time, and the output. Text and image items appear in order, each on its own line. When the output has more than one text item (from `text()` or `return`), each starts with a `==> text N/M <==` line. `console` calls follow in one `<console_output>` block with one line per call. A failed script keeps its partial output, followed by `Script error:` and the error. Tool calls are real: calls made before a failure are not undone. Calls still running when the script ends are cancelled, and unawaited promises are discarded.

## Globals

| Global | Purpose |
|---|---|
| `tools.<name>(args)` | Call a tool. See [Call tools](#call-tools). |
| `text(value)` | Add a text item to the output. Strings are added as is, other values as JSON. |
| `image(value)` | Add an image to the output: a base64 `data:` URL, an `{ image_url }` object, or an image block `{ type: "image", data, mimeType }` such as those returned by MCP tools and `models.generateImages()`. Remote URLs are not supported. PNG, JPEG, GIF, and WebP are accepted. Each image is also saved to a temp file, and the result names the path before the image. |
| `console.log(...)` | Add a line to the `<console_output>` block after the other output. Arguments are joined with spaces; `info`, `warn`, `error`, and `debug` do the same. |
| `return value` | A top-level `return` adds the value like `text()`. |
| `exit()` | End the script successfully. |
| `store(key, value)` / `load(key)` | Keep small JSON values across `codemode` calls. See [Store values](#store-values). |
| `api(...args)` | List callable tools with no arguments, or look up specific APIs. See [Find tools](#find-tools). |
| `ALL_TOOLS` | Tools callable at script start as `{ name, description }`, including tools the prompt does not list. Use `await api()` to see tools that arrived later. |
| `searchTools(query, { limit?, namespace? })` | Rank callable tools by relevance (BM25, default limit 8). Resolves to `{ name, description }[]`. |
| `describeTool(name)` | Resolves to a tool's description and TypeScript declaration, or `undefined`. |
| `describeNamespace(name)` | Resolves to `{ name, description?, instructions?, tools }` for a namespace such as an MCP server, or `undefined`. |
| `models` | List and run non-LLM models. See [Models](#models). |

## Call tools

Scripts see callable registrations, not every model tool. `codemode`, `subagent`, `wait`, and `cancel` are model-only, even in `only` mode. A nested call waits for its result. It cannot independently go into the background or return a running receipt.

With `pi --tools 'wait,cancel,bash,codemode'`, a script can run a non-interactive command:

```js
const result = await tools.bash({ command: "echo ok; exit 7" });
return [result.output, result.exit_code, result.timed_out]; // ["ok\n", 7, false]
```

`bash` and `tools.bash` both take only `command`. For the script's return type use `await api("bash")`. In the [counter example](../design/validate-tasks.md), only a direct model call to `counter__run` accepts `wait_ms`, and `counter__send` is model-only.

With `pi --tools 'wait,cancel,read,edit,write,codemode'`, scripts can call `tools.read({path, offset, limit})`, `tools.edit({path, edits: [{oldText, newText}]})` and `tools.write({path, content})`. They take the same arguments as direct calls (`offset` and `limit` are optional) and do not create child tasks.

Every tool the session can call is a method of `tools`, named by its identifier: characters that are not valid in a JavaScript identifier become `_`, so the MCP tool `mcp__dev-radius__search` is `tools.mcp__dev_radius__search`. A name that differs from exactly one tool's only in case and punctuation calls that tool (`tools.Bash` is `tools.bash`), since models trained on other harnesses write such names. Each method takes one object with the tool's arguments.

What a call resolves to depends on the tool:

- Tools with an output schema resolve to a structured value. `tools.bash()` resolves to `{ output, truncated, full_output_path?, full_output_error?, exit_code, timed_out, wall_time_seconds }`, also for non-zero exit codes. `exit_code` can be `null` if a host deadline stopped the command. Its `output` is not limited to the 2000 lines or 50 KiB the model sees: it holds up to 1 MiB, and longer output keeps its first and last 512 KiB around an omission marker, with `truncated` set and the full output in `full_output_path`. When the full output could not be saved (for example a full temp directory), `full_output_error` says why and `output` holds only the retained tail.
- MCP tools resolve to their `CallToolResult`, including `isError` and `structuredContent`.
- `read` resolves to the file's text, or for an image to an image block `{ type: "image", data, mimeType, note }` that `image()` shows. `data` is the base64 image the model would see and `note` the text that goes with it, such as resize hints.
- Other tools, such as `edit` and `write`, resolve to their text output.

A call that fails, is blocked, or gets invalid arguments rejects with an `Error` that carries the tool's error text. Use `Promise.allSettled()` to keep the results of the calls that succeed.

## Find tools

Use `return await api()` to list the tools available to this script, grouped by namespace. This includes deferred tools but not model-only controls. For example, with `--tools 'wait,cancel,bash,codemode'` and no other tools:

```text
tools.bash
```

Use `return await api("bash")` for the function signature. Large groups list the shared prefix once: under `tools.notes.<name>:`, `list` means `tools.notes.list`. If nothing is callable, the result is `// No callable tools.`

The `codemode` tool's description stays the same. While the tool is active, the `codemode` section of the system prompt names the tools scripts can call and lists their namespaces (for example one MCP server) one line each. Tools with `deferred` exposure, which includes MCP tools with the default `codemode` exposure, are not named, but their namespaces are listed. Pi updates the section when a prompt starts and appends it to the conversation when it changed. Declarations are listed only within `codemode.inlineBudget` in [settings](settings.md#tools) (estimated tokens, default 0), except for the tools `only` mode hides from the model.

The prompt and `api()` mark namespaces whose tools have not arrived yet as `connecting`. The overview and searches across namespaces return immediately. A lookup that names a connecting namespace (`api("blender")`) or a call to one of its tools (`tools.mcp__blender__render(...)` or `tools.MCP.Blender.Render(...)`) waits up to one minute for that namespace. This limits only the wait for registration, not the tool's execution. The script can move to the background after 30 seconds while it waits.

Scripts look up APIs with `await api(...)`, which answers in compact TypeScript. Each argument is one of:

- a namespace, in any spelling (`mcp__github`, `github`, `GitHub`): its tools' signatures, or the names of its tools when they would take more than about 6,000 characters;
- a tool by name (`mcp__github__get_me`, `github.get_me`, or `get_me` for up to five tools of that name): its whole description and signature;
- `{ query, namespace?, limit? }`: the best matches (default 6), the first two as signatures and the rest one line each; within a namespace small enough to show whole, the namespace;
- `{ namespace }`: the namespace;
- any other string: a search for it.

Signatures show the first sentence of a description, marked `…` when there is more (search hits show up to 600 characters whole), and parameter notes up to 120 characters; outputs in lists are shown two levels deep. Ask for everything at once: `return await api("github", { query: "latest release" })`. `searchTools()`, `describeTool()`, `describeNamespace()`, and `ALL_TOOLS` answer as before.

While `codemode` is active, each model-facing tool description says whether scripts can call it. For callable tools the `Codemode:` line shows the call and return value. Parameters omitted from the script signature are marked in their own descriptions. If the script takes different types or requires different arguments, the line also shows the script argument type or points to `api()`.

With `codemode.mode` set to `on` (default), direct tools stay declared. With `only`, direct tools move into the `codemode` section with their script signatures; model-only tools stay declared. Tool declarations in the `codemode` section, `api("tool_name")`, `describeTool()`, and `ALL_TOOLS` carry the tools' prompt guidelines, since the system prompt rules only cover declared tools.

## Store values

`store(key, value)` keeps a JSON value under a string key for later `codemode` calls; storing `undefined` deletes the key. `load(key)` reads the branch snapshot taken at launch plus this script's own changes. Only a committed successful result makes the changed keys visible to later scripts, as a `codemode-store` entry on the result's branch. For concurrent writes to one key, the last commit wins. Receipts, wait replies, failures and cancellations never publish writes.

The store is for small state such as IDs, cursors, or summaries. One value may have at most 262144 characters of JSON and all values together at most 1048576. Do not store image data; show images with `image()`, which also saves them to a temp file.

## Models

`models` reaches the model catalog and runs non-LLM models with the session's credentials: decision models (type `"classifier"`), which answer typed questions about JSON state and, for some models, images, and image models, which generate images. Chat models are listed but cannot be run from scripts. Which decision and image models exist is described in [Use decision models](models.md#use-decision-models) and [Use image models](models.md#use-image-models).

```ts
type ModelType = "chat" | "image" | "classifier";

/** A catalog entry. `provider` and `id` identify it; other fields depend on the type. */
interface ModelInfo {
  type?: ModelType;
  provider: string;
  id: string;
  name: string;
  api: string;
  input: ("text" | "image")[];
  contextWindow?: number;
  [key: string]: unknown;
}

declare const models: {
  /** Every known model of a type, optionally for one provider. */
  getModelsOfType(type: ModelType, provider?: string): Promise<ModelInfo[]>;
  /** Models of a type whose provider has working credentials. */
  getAvailableOfType(type: ModelType, provider?: string): Promise<ModelInfo[]>;
  /** One catalog entry, or undefined. */
  getModelOfType(type: ModelType, provider: string, id: string): Promise<ModelInfo | undefined>;
  /** Answer `context.questions` about `context.state`; answers are in `result.answers` by question ID. */
  classify(model: ModelInfo, context: ClassifierContext): Promise<ClassifierResult>;
  /** Generate images from `context.input` text and image blocks; show `result.output` blocks with image(). Can take minutes. */
  generateImages(model: ModelInfo, context: ImagesContext, options?: ImagesOptions): Promise<ImagesResult>;
};
```

`classify()` and `generateImages()` use only the `provider` and `id` of `model`, so `{ provider, id }` works as well. They do not throw on provider errors: check `stopReason` and `errorMessage`. At most four such calls run at once per script; more calls wait for a free slot, so `Promise.all()` over many items is fine. Their usage is added to the `codemode` tool result and counts toward the session cost.

Model IDs differ between providers, for example `typesafe/jev-latest` and `openrouter/typesafe/jev-1.13`. Use `models.getAvailableOfType(type)` to find the IDs that work with the current credentials.

### Classify

```ts
interface ClassifierContext {
  /** The data to classify. */
  state: Record<string, unknown>;
  /** Images judged together with `state`. Only models whose `input` includes "image" accept them. */
  images?: { type: "image"; data: string; mimeType: string }[];
  /** Questions by ID. One call answers all of them. */
  questions: Record<string, ClassifierQuestion>;
}

type ClassifierQuestion =
  /** Pick one label. `criteria` maps each label to what it means. */
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  /** Score on an ordered scale. `criteria` describes each level, lowest first. */
  | { type: "score"; instructions: string; criteria: string[] }
  /** Yes or no. */
  | { type: "bool"; instructions: string; criteria: { true: string; false: string } };

interface ClassifierResult {
  provider: string;
  model: string;
  /** Answers by question ID. */
  answers: Record<string, ClassifierAnswer>;
  usage?: ModelUsage;
  /** Provider-specific response ID when reported, such as OpenRouter's generation ID. */
  responseId?: string;
  stopReason: "stop" | "error" | "aborted";
  errorMessage?: string;
}

type ClassifierAnswer =
  | { type: "choice"; choice: string; probabilities: Record<string, number>; confidence: number }
  /** `score` is the expected level index, from 0 to `criteria.length - 1`. */
  | { type: "score"; score: number; confidence: number }
  /** Probability of `true`. */
  | { type: "bool"; probability: number };

/** Token counts and cost in USD, when the service reports them. */
type ModelUsage = { input: number; output: number; totalTokens: number; cost: { total: number } };
```

Classify several items by calling `classify()` once per item. This script sorts feedback messages, for example ones a tool returned earlier in the script:

```js
const jev = await models.getModelOfType("classifier", "typesafe", "jev-latest");
const results = await Promise.all(
  messages.map((message) =>
    models.classify(jev, {
      state: { message },
      questions: {
        sentiment: {
          type: "choice",
          instructions: "How does the user feel about the product?",
          criteria: { positive: "Satisfied or happy", negative: "Unhappy or frustrated", neutral: "Neither" },
        },
        urgency: {
          type: "score",
          instructions: "How urgently does this need a reply?",
          criteria: ["no reply needed", "reply this week", "reply today"],
        },
      },
    }),
  ),
);
return results.map((result, i) =>
  result.stopReason === "stop"
    ? { message: messages[i], sentiment: result.answers.sentiment.choice, urgency: result.answers.urgency.score }
    : { message: messages[i], error: result.errorMessage },
);
```

Decision models whose `input` includes `"image"` also judge images. `tools.read()` returns an image file as an image block that `images` accepts. Other decision models return an error result when `images` is not empty.

```js
const luna = await models.getModelOfType("classifier", "openai", "gpt-6-luna");
const photo = await tools.read({ path: "screenshot.png" });
const result = await models.classify(luna, {
  state: { task: "Settings page redesign" },
  images: [photo],
  questions: {
    broken: {
      type: "bool",
      instructions: "Does the screenshot show a broken layout?",
      criteria: { true: "Overlapping, cut-off, or misaligned elements", false: "Clean layout" },
    },
  },
});
```

### Generate images

```ts
interface ImagesContext {
  /** The prompt as text blocks, plus image blocks to edit or use as references. */
  input: (TextBlock | ImageBlock)[];
}

interface ImagesOptions {
  /** Desired aspect ratio, e.g. `"1:1"`, `"16:9"`, `"4:3"`, `"9:16"`. */
  aspectRatio?: string;
  /** Desired resolution: `"1K"`, `"2K"` or `"4K"`. Pixel dimensions such as `"1024x1536"` are not supported. */
  size?: string;
}

interface ImagesResult {
  provider: string;
  model: string;
  /** Generated images, and text blocks for models that also return text. */
  output: (TextBlock | ImageBlock)[];
  usage?: ModelUsage;
  stopReason: "stop" | "error" | "aborted";
  errorMessage?: string;
}

type TextBlock = { type: "text"; text: string };
/** `data` is base64. */
type ImageBlock = { type: "image"; data: string; mimeType: string };
```

Options go to the provider unchanged. Which values work depends on the model; the provider may answer an unsupported value with an error result. Other option keys throw.

Show generated images with `image(block)`. Do not print `data` with `text()`, `console`, or `return`: it is large and the model cannot read it as text. `image()` also saves each image to a temp file and puts its path in the result, so a later turn can copy or move the file.

```js
const painter = await models.getModelOfType("image", "openrouter", "google/gemini-2.5-flash-image");
const result = await models.generateImages(painter, {
  input: [{ type: "text", text: "A red fox in the snow, watercolor" }],
});
if (result.stopReason !== "stop") return result.errorMessage;
for (const block of result.output) {
  if (block.type === "image") image(block);
  else text(block.text);
}
```

## Limits

- A script's VM has 256 MB of memory. Running out throws `InternalError: out of memory`; filter or aggregate large data instead of accumulating it.
- At most 16 Codemode workers may be alive across all sessions in one Pi process. `PI_CODEMODE_MAX_WORKERS` can lower this limit. At capacity the call fails immediately, without creating a task or queuing a retry. Going into the background does not release a slot.
- Workers keep their slots until they actually exit. On Bun a non-interruptible built-in can delay cancellation. `cancel` waits up to 60 seconds to confirm cleanup.
- A script that waits on a promise that can never settle (no tool call pending) fails immediately, since there are no timers.
- Scripts cannot start other `codemode` scripts.
