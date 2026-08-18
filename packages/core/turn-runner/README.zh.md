# @deepseek-ai/dsh-turn-runner

[English](README.md) | 中文

**`TurnRunnerRegistry`**（`ctx.turnRunners`）定义谁来执行一个 agent 步骤。runner 接过驱动器已经打开的步骤，产出这一步的内容，并追加该步骤产生的 session 事件；它不决定一个 turn 何时打开、何时关闭，也不决定位置编号。

本包承担 turn-runner 能力接缝的 Service Definition 角色：

| 包 | 角色 |
|---|---|
| `@deepseek-ai/dsh-turn-runner`（本包） | Service Definition：具名 runner 注册表、交给 runner 的请求、以及绑定位置的事件写入器 |
| `@deepseek-ai/dsh-agent-loop` | Service Provider `dsh`：一次 `ctx.llm` 请求加上 harness 的工具流水线——同时是 Consumer，其步骤边界调用选中的 runner |

外部 runner（自带工具循环的 CLI agent 产品）就是兄弟包里的一次普通注册。这正是接缝存在的位置：`ctx.llm` 是推理路由，无法承载一个自行派发工具的产品；而 agent preset 只组合 agent 的提示词与工具，够不到宿主平面的驱动器。

与 compaction 接缝一样，这个 Service Definition 直接命名 `Session`、`Agent` 和提示词装配结果：runner 的全部契约就是"驱动这个 agent 打开的步骤"，离开这些类型无法表述。

## 选择

`AgentOptions.turnRunner` 指定 runner 名称，默认取保留名 `DEFAULT_TURN_RUNNER`（`'dsh'`）。`ctx.agents.create()` 与 `ctx.agents.resume()` 只解析一次，此后该 agent 终生使用这个 runner：持有自己会话线程的 runner 无法接续另一个 runner 产生的前缀。未注册的名称在创建时被拒绝，而不是回落到默认值。

注册表是可选的。只提供 harness 自身循环的部署根本不加载这个服务，此时 `dsh-agent-loop` 直接运行内置 runner；在这种部署里选择任何其他名称都会以同样的方式响亮失败。

## 服务 API（`ctx.turnRunners`）

| 成员 | 语义 |
|---|---|
| `register(name, runner)` | 以唯一名称注册一个 runner。注册是 effect 作用域且 HMR 安全；重名抛错，移除只阻止后续选择，不影响已经绑定该 runner 的 agent。 |
| `get(name)` | 返回 runner，或 `undefined`。 |
| `names()` | 按插入顺序返回已注册名称——会话创建前，选择器据此列出可选项。 |
| `resolve(name)` | 返回 runner，或抛出一个列明可选项的错误。部署配置错误在此暴露。 |

## 执行一个步骤

`TurnRunner.runTurn(request)` 收到已打开的 `turn` 与 `step`、其 session 日志构成durable 记录的 `agent`、驱动器已认领并已作为 `user/message` 追加的 `messages`、该步骤的 `assembly`（提示词片段与可见工具 schema）、本 turn 的取消 `signal`，以及绑定该位置的 `write` 能力。

它返回三种结果之一：`completed`（模型不再欠任何输出）、`max-tokens`（输出上限终结了该步骤）、`continue`（该步骤产生了模型仍需看到结果的工作，驱动器再开一步）。turn 结束的其他所有原因——拒绝、steering、取消、插件失败——都留在驱动器手里。

一次注册服务于所有 agent，因此按 agent 区分的状态（恢复的产品线程、按实例记录的请求锚点）应由 runner 以 `request.agent` 为键自行保存。

## turn 与 step 编号只有一个写入者

驱动器分配 `turn` 与 `step`，并追加 `turn/start`、`step/start`、`step/end`、`turn/end`。runner 只接收这些数字，绝不自行编造：同一套编号出现两个写入者，会让 compaction、恢复与 transcript 失步，而这类缺陷只会在很久之后才显现。

`createTurnEventWriter(session, turn, step)` 是保持这一点成立的手段：写入器闭包持有位置，并暴露 runner 需要执行的三种追加操作，每种操作的参数类型都已剔除位置字段。

| 方法 | 追加内容 |
|---|---|
| `assistantMessage(data, sourceEventSeqs?)` | 该步骤的 `assistant/message` 完成锚点，带 `surfaceOp: 'append'`。每次成功的 runner 调用恰好欠一条，包括无内容的收尾。 |
| `toolCall(data)` | 一条仅记录日志的 `tool/call`，返回其结果必须引用的 seq。 |
| `toolResult(data, callSeq)` | 配对的 `tool/result`，带 `surfaceOp: 'append'` 与 `sourceEventSeqs: [callSeq]`。 |

写入器刻意不含 `user/message`。驱动器在步骤打开前就追加了认领批次，因此产品把这些提示词回显给 runner 时，runner 丢弃回显而不是把同一条提示词记两遍。需要其他durable 状态的 runner 直接追加自己的仅日志事件；只有三种 surface 事件带有必须由写入器强制的规则。

## 不变量伴生插件

`@deepseek-ai/dsh-turn-runner/invariant` 向 `ctx.invariants` 注册单一位置检查：每条 append 来源的 `assistant/message` 与 `tool/result`、以及每条 `tool/call`，都必须携带日志当前打开的 turn 与 step。surface 替换不在此列——compaction 与结果裁剪携带的是被遮蔽节点的坐标，此时并无步骤打开。

## Model Experience

间接地，通过选中的 runner——它拥有请求、工具，以及一个步骤消耗的每一个 token。

#### KV Cache effect

与本包无关。选择在 agent 生命周期内固定，因此不会因接缝而改变任何请求前缀；驱动外部产品的 runner 持有自己的缓存，harness 既不共享也不使其失效。

## Known Limitations and Deferred Work

- **harness 的策略平面只覆盖它亲自执行的那部分步骤** —— sandbox、`tools/pre-execute` 与 plan 模式管控的是 harness 的工具流水线。自行派发工具的 runner 只受该产品自身的隔离约束，因此依赖 harness sandbox 的部署不得提供自己不信任的 runner。
- **两个上下文管理者，互不可见** —— 压缩自身线程的 runner 对 `ctx.compaction` 不可见，反之亦然。长会话运行在这类 runner 上时，transcript 与模型实际看到的内容可能发散。
- **来源信息挂在 assistant 消息上** —— `AssistantMessage.source` 记录产出该步骤的 provider 与 model，因此只读 `tool/result` 的消费者无法判断是哪个 runner 执行了它。把这一事实移到 `tool/call` 上，要等到确实需要它的消费者出现。
- **不支持会话中途切换** —— 选择在创建时固定。提供切换意味着必须决定 runner 如何接管并非自己产生的前缀，而当前没有任何 provider 能做到。
