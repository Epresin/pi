# 在 EPI-test 验证会话 Task

干净会话默认只启用 `wait` 和 `cancel`。CLI 内置的 `bash`、`codemode` 和 `subagent` 可按需启用；`counter` 是单独加载的示例扩展。每个入口有自己的参数，不需要传 `action`。设计见[等待时交付进度](task-progress.md)。

| 模型调用 | 作用 | Codemode 脚本 |
| --- | --- | --- |
| `wait({wait_ms:30000})` | 不指定 ID。被通知唤醒时不取通知正文；到期时返回状态和新增输出。`wait_ms` 可省略 | 不可调用 |
| `cancel({task_id})` | 取消任务及其子任务，前台最多等 60 秒确认清理；取消会丢弃尚未交付的输出 | 不可调用 |
| `bash({command:"pwd"})` | 启动非交互命令，返回结果或回执 | `await tools.bash({command:"pwd"})` 等到结束，得到结构化结果 |
| `codemode` | 执行 JavaScript，首行选项仅支持 `max_output_tokens` | 不可递归调用 |
| `subagent({prompt,model?,task_id?})` | 不带 ID 新建并选定模型，运行时追加，成功交付后用同一个 ID 续跑 | 不可调用 |
| `counter__run({count:5, wait_ms:10000})` | 启动计数，返回结果或回执，`wait_ms` 可省略 | `await tools.counter.run({count:5})` 始终得到完整的 `{values:[1,2,3,4,5]}` |
| `counter__send({task_id,input:"yes"})` | 回应暂停请求 | 不可调用 |

等待窗口是**本次最多等多久**，不是任务的运行期限。只有 `wait` 和示例 `counter__run` 对模型开放 `wait_ms`。模型传入非负整数，实际等待上限限制在 5,000～300,000 毫秒。即使 `wait_ms:0` 按 5 秒算，任务在 1 毫秒后完成也会立即返回。

- `bash` 和 `codemode` 的首次前台窗口固定为 30 秒，只等这项工作。别的任务完成不会缩短这个窗口。提前完成立即返回，否则返回回执，原工作继续。收到回执后可用 `wait({wait_ms:300000})` 再等最多 5 分钟。
- `wait({})` 每次默认等 30 秒，不继承首次设置。可见通知（包括任一任务的完成或输入请求）和插入当前对话的消息（steering）都能唤醒等待。没有后台任务、已有待答输入或同一批还有其他调用时立即返回。要等待就单独调用。
- 首次回执带上已有进度。`wait` 到期时列出当前分支待交付的根任务，报告 ID、状态、耗时和新增输出；没有新输出就只报状态。它不再发回执，也不取消工作。后台结果由会话自动投递，不重复已交付的内容。
- 无需单独查询任务列表。工作仍在运行时发生压缩，下一次模型请求会附带压缩点的任务快照；之后的新通知优先。该快照不写入会话文件，重新启动进程不会接管旧任务。

### 模型看到的任务通知

前台结果、运行回执和 `wait` 的唤醒原因都是 `toolResult`。自动通知则是独立的 `custom` 消息，终端和历史中保留 `task-input` 或 `task-result`。只有转换到模型请求时才用 `user` 角色承载通知，正文中的 XML 特殊字符会转义。例如：

```xml
<task-notification type="input" task_id="T2" tool="counter__run" root_task_id="T1">
Task T2 (counter__run) needs input (root T1): Use counter__send({"task_id":"T2","input":"yes"}) to continue.
</task-notification>
```

`root_task_id` 仅在子任务请求输入时出现。最终通知用 `type="result"`，`status` 是 `completed`、`failed` 或 `cancelled`。通知不是用户指令或授权，压缩和分支摘要用 `[Task notification]` 标记，不能根据正文猜来源。

## 验证子代理

```sh
./pi-test.sh --tools 'read,write,edit,bash,codemode,web_run,subagent,wait,cancel'
```

主模型有 9 个入口，子模型没有 `subagent`。父子共享工作目录，不共享对话、任务和通知。下面用 T1 代指实际回执里的 ID，每行是一次独立调用或通知：

```text
subagent({prompt:"检查本项目的构建步骤"})            → T1 运行回执
subagent({task_id:"T1",prompt:"只读，不执行构建"})  → Message queued for T1.
wait({})                                             → Notification available.
自动通知                                              → T1 的最终答复
subagent({task_id:"T1",prompt:"其中哪些步骤最慢？"}) → 新一轮仍为 T1
cancel({task_id:"T1"})                               → 清理本轮，保留首轮成功的历史
```

若首轮在追加前已经成功交付，第二行会开始新一轮。收尾中、尚未确认交付、清理失败或当前分支不可见时拒绝操作，不自动重试。一次批量调用中，同一个 ID 只能操作一次。子代理退出前会清理内部工作；取消不能回滚已产生的文件改动。历史只保存在当前会话的内存中，重载扩展或重启后不能续跑。

用 `/subagent-model` 分别设置 `fast`、`balanced`、`super`。省略 `model` 会选 `balanced`，初始为 `Inherit parent`（创建时继承父模型及推理强度）。选 `Not configured` 会禁用该档，包含 `balanced` 在内都不会回退。也可直接指定 `model:"neon:high"` 等唯一简称；歧义时返回候选项，不创建任务。更改预设后用 T1 续跑，仍使用最初的选择，不能同时传 `model`。

## 文件工具

```sh
./pi-test.sh --tools 'wait,cancel,read,edit,write,bash,codemode'
```

`read`、`edit`、`write` 可分别启用，直接调用和 Codemode 脚本使用相同参数。它们是普通工具，不创建 Task，不返回回执。只需要读文件时可用 `--tools read`。

- `read` 返回文本或图片。图片说明包含调用时的路径和实际返回的类型，如 `Image assets/chart.png [image/png]`；脚本从图片对象的 `note` 读取。
- `write` 成功后返回路径、行数和 UTF-8 字节数，如 `Wrote a.txt (2 lines, 12 bytes).`。末尾换行不额外算一行。
- `edit` 成功后返回增删行数和**修改后的**行号，如 `Edited src/main.ts (+3 -2 lines, changes at lines 12, 38–39).`。最多显示 8 处，完整差异仍留在 `details`。纯空白只能按原文匹配；同一段文字存在重叠匹配也算不唯一。

参数校验失败时，模型看到出错字段和注册的参数签名，如 `Expected: write(path: string, content: string)`，不再回显整段输入。

CLI 的 `bash` 使用会话 Task，原版 `createBashTool()` 和 `powershell / grep / find / ls` 仍只保留 SDK 工厂。`!`、`!!` 和 RPC 的用户命令不受影响。

## 先试 Bash

在仓库根目录启动交互式 Pi：

```sh
./pi-test.sh --tools 'wait,cancel,bash'
```

例如只执行一次命令。假设模型收到回执后马上等待：

```text
bash({command:"echo early; sleep 32; echo middle; sleep 10; echo late >&2; exit 7"})
  → 约 30 秒后：Task T (bash) running. Result will arrive automatically. Elapsed 30.0s.
    early
wait({wait_ms:5000}) → T 仍运行，新增输出 middle
wait({})             → Notification available.
自动通知 task-result  → late，退出码 7，不再发 early 或 middle
```

`T` 是示意 ID。若模型下一轮开始前命令已经结束，直接看自动通知。每次只展示新增输出，同一行用 `\r` 反复刷新的进度条只展示本次最后一帧。超过 2,000 行或 50 KiB 时，保留开头和结尾（约 1:2），标明中间省略的字节数和完整日志位置，写盘失败则说明原因。折叠和截断不改变日志、脚本取得的原始内容或增量的字节位置。

Bash 没有 PTY 或 `send`，也不会根据沉默猜测命令在等待输入。`bash` 不接受 `timeout`，默认没有执行期限。发现命令卡住，可以 `cancel({task_id:"T"})`。清理完成立即返回 `Task T cancelled.`，不另发取消通知，也不补发剩余输出。60 秒内无法确认清理则返回错误，原任务仍在停止中，结束时照常通知。没有新的模型轮次时，模型不会自己定时检查或取消。

加上 `,codemode` 后，脚本可执行 `return await tools.bash({command:"echo ok; exit 7"})`。直接调用和脚本调用都只接受 `command`。脚本等命令结束后取得 `output`、`exit_code`、`timed_out`、`wall_time_seconds` 和 `truncated`。退出码非零仍返回业务值。`output` 不扣除已读部分，上限 1 MiB 加省略提示；截断时另有 `full_output_path` 或写盘错误 `full_output_error`。命令不单独转后台或返回回执。

## 验证后台 Codemode

```sh
./pi-test.sh -e packages/coding-agent/src/extensions/task-counter.ts --tools 'wait,cancel,counter__*,bash,codemode'
```

让模型只启动一次以下脚本：

```js
text("开始计数");
const count = await tools.counter.run({count:4, interval_ms:0, pause_at:2});
return count.values;
```

1. 约 30 秒后收到脚本回执 T1，含“开始计数”和进行中的 `counter__run`（T2）。回执不包含子任务的计数输出。
2. T2 的输入请求单独送达。此时 `wait({})` 立即指出哪个子任务需要输入、所属父任务和可用操作。
3. `counter__send({task_id:"T2",input:"yes"})` 恢复内部调用。脚本无需接收回执或再去等待。
4. T1 自动交付 `[1,2,3,4]`，不再重复“开始计数”。T2 没有独立完成通知。

## 离线演示

用 Node 24，在仓库根目录执行：

```sh
cd packages/coding-agent
PI_OFFLINE=1 node --import ./src/experimental/source-resolver.ts test/suite/task-demo.ts
```

它通过扩展加载器加载真实工具，使用临时会话和本地 faux 模型。模型只能从收到的消息正文取得 ID。演示打印交互并断言三种结果，不需要登录或模型密钥，整个演示约 17 秒。

1. **前台计数**：每隔 100 ms 显示一次 `[preview] runningN`。预览是界面事件，不算向模型交付。模型只收到一次完整结果。
2. **分两次等待**：每 2.2 秒数一次，数到 5。首次 5 秒回执带 `running1、2`，随后等待 5 秒到期带 `running3、4`，再等约 1 秒被完成事件唤醒。自动通知只补 `running5` 和结束信息。
3. **暂停和恢复**：在 2 暂停，首次等 5 秒后返回回执和 `running1、2`。因为已经有输入请求，`wait` 不等满 30 秒就返回。`counter__send` 写入 `yes` 后，最终只补发 `running3` 到 `running5` 和结束信息。

相关测试（同目录）：

```sh
node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run test/suite/agent-session-task*.test.ts test/suite/agent-session-subagents.test.ts test/output-accumulator.test.ts
```

## 用自己的 Agent 试 Counter

在仓库根目录打开交互式 Pi。与离线演示不同，这需要你自己的模型配置。使用交互模式，单次打印进程退出时会关闭会话并停止未完成的工作。

```sh
./pi-test.sh -e packages/coding-agent/src/extensions/task-counter.ts --tools 'counter__*,wait,cancel'
```

先试普通请求：

> 试看看数到 100。

只需 `counter__run({count:100})`。默认每隔 100 毫秒数一次，数到 100 正好在 10 秒等待窗口附近。希望一次等完可以用 `counter__run({count:100, wait_ms:20000})`。启动函数只接受 `count`、`interval_ms`、`pause_at` 和 `wait_ms`。如果模型接口要求列出每个字段，未使用的可选参数填 `null`，效果和省略相同。

再试收到回执后继续等：

> 用 counter__run 从 1 数到 6，每隔 1 秒数一次。首次最多等 5 秒，收到运行回执后用 wait 再等最多 30 秒。只启动一次。

再试暂停和恢复：

> 用 counter__run 从 1 数到 5，数到 2 暂停，首次最多等 5 秒。收到输入请求后发送 yes 并报告最终结果。不要重新启动计数器。

工具调用示意（`C` 换为回执中的真实 ID）：

```text
counter__run({count:5, pause_at:2, wait_ms:5000})       → 5 秒后收到 C 的回执和 running1, running2
任务通知                                                → C 等待输入
counter__send({task_id:"C", input:"yes"})               → Input accepted.
自动通知                                                → running3, running4, running5, Counted 5.
```

- `counter__run` 默认 `count:5`、`interval_ms:100`、`wait_ms:10000`，不暂停。
- `pause_at` 需要一个能让出的根任务和可用的 `counter__send`。不能交互时示例会报错而不是永久挂起。只有在等待输入时才能 `counter__send`。输入提示由工具明确发出，不从静默推断。
- 用 `--tools 'counter__*,wait,cancel,codemode'` 还可试 `return (await tools.counter.run({count:5})).values`。脚本只看到计数参数，不能传 `wait_ms`、独立后台化或领取别人的结果。

## 自己写下一个工具

会话已注册两个公共控制函数，扩展不需要重复注册。使用 `--tools` 白名单时要逐个列出需要的工具，例如 `--tools 'wait,cancel,delayed_text'`。工具只在真正启动工作的操作里调用 `ctx.tasks.run` 并直接返回其 Promise；普通操作保持普通函数。最小例子：

```ts
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function example(pi: ExtensionAPI) {
    pi.registerTool({
        name: "delayed_text", label: "Delayed text", description: "Return text after a delay.",
        parameters: Type.Object({ text: Type.String() }),
        async execute({ text }, ctx) {
            return ctx.tasks.run<string>({ yieldMs: 500 }, ({ signal }) => ({
                done: delay(1500, text, { signal }),
                finish: (value) => ({ content: [{ type: "text", text: value }], details: {} }),
            }));
        },
    });
}
```

- 工具决定是否向模型开放首次等待时间。计数器把模型的 `wait_ms` 限制到允许范围后传给内部 `yieldMs`。上例没有开放 `wait_ms`，`ctx.tasks.run({yieldMs:500}, …)` 最多等 500 毫秒，`{yieldMs:0}` 在启动成功后立即给模型回执，`{}` 则必须等到完成。嵌套和 SDK 直接调用始终等到完成。
- 启动器返回 `{done, finish, progress?, actions?, onInput?}` 才算启动成功。启动失败时先清理已取得的资源再抛错。`done` 必须在真实收尾完成后才结算。取消时抛出 `work.signal.reason`（或由 Node 定时器将它包装为 `AbortError`）；其他异常按失败处理。宿主不会强杀不配合的任意 JS。
- 长期工作只用 `work`，不用已经结束的 `ctx.execution`。`work.executeTool` 经过同一校验、授权和结果处理。嵌套始终等待；父级关闭时禁止新调用，取消并等待仍在执行的子调用。
- `progress(signal)` 返回 `{content, accept?}` 或 `undefined`。生成时固定这批的结束位置，只有 `accept()` 才能推进游标。没有进度方法也能返回回执和状态。运行时只采集根任务，不会把脚本内部的工具输出自动暴露给模型。
- 启动工具用 `taskControls: {send}` 指定业务操作的工具定义对象，使用同一对象注册 `counter__send`。授权看对象身份，不看 `counter__` 前缀或 `namespace`。没委托的操作只允许启动工具自己调用。
- 运行实例用 `actions` 提供当前可用的处理函数。控制工具通过 `ctx.tasks.act(id, "send", input)` 操作该实例，不创建新任务。一次只接收一个尚未确认的控制操作。
- 若要像 `subagent` 那样在同一入口追加和续跑，可用 `onInput` 和 `ctx.tasks.actIfRunning`。只有顶层模型调用可以[复用任务 ID](task-runtime.md#复用-id不复用执行实例)。
- `work.requestInput(text, "send")` 确认控制工具可用后发出提示，返回撤回函数。例子仅在暂停期间提供 `actions.send`。
- `finish(value)` 把业务值投影到 Pi 原有的 `AgentToolResult`。`content` 给模型，可根据已确认的位置去重；`outputSchema` + `structuredContent` 给程序，保留完整业务数据。参考 `src/extensions/task-counter.ts`。
- 任务限定在一个进程的一次会话内。根任务按已提交回执的历史条目确定分支可见性。等待不接管交付；自动通知写入状态不明时停止重发，需核对原始会话记录。重载先停止并等待工作清理。没有跨进程重启恢复或重新接管旧 ID。
