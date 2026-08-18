# Agent Note: 会话 harness seam

Status: proposed

[English](2026-08-18-session-harness-seam.md) | 中文

## 问题

用户无法让一次 dsh 对话跑在 Codex 或 Claude Code 上。这两个产品目前只能经由 [`ctx.subagents`](../../implemented/feature/2026-08-17-cli-product-provider-model-selection-and-probes.md) 触达 —— 那是一个由模型自行决定调用的工具，其子任务所做的一切在父转录里只留下一条不透明的结果。holaOS 提供的是另一种东西：一个按对话生效的开关。它自己的循环（`pi`）与两个 CLI 产品是平级的 **harness**，由输入框决定这一轮由谁来跑。

现有的两个 seam 都够不到那个位置。`ctx.llm` 是推理路由，而配套 Note 已经记录了为何在这两个二进制之上做适配器行不通：它们各自运行自己的工具循环，适配器要么丢掉工具调用，要么嵌进一个会话日志无法重建的 agent。Agent 预设组装的是一个 agent 的工具与提示词段落；`agent-loop` 属于宿主平面、不出现在任何预设里，因此预设改不了"由谁来跑这一轮"。[`dsh-agent-loop`](../../../../packages/core/agent-loop/README.md) 把剩下的事实说得很直接：它是整个 harness 中唯一含具体循环逻辑的包。

也就是说，holaOS 用来切换的那一层在这里并不存在，而补上这一层就是本提议的全部内容。

## 提议

**新增 `SessionHarness` 能力 seam，其 provider 拥有一整轮。** Service Definition 声明一个具名 harness 的注册表；provider 拿到已打开的 turn 和已认领的用户消息，驱动自己的产品，并追加这一轮产生的会话事件。`agent-loop` 是 Consumer，它自己的 react 循环以保留名 `dsh` 继续作为默认 provider。Codex 是第一个产品 provider，Claude Code 是第二个 —— 这个顺序的理由是 Codex 应答的是一套带生成式 schema 的 JSON-RPC 协议，而 Claude Code 只发布一串 JSON 行。

**选择走 `AgentOptions`，它本来就是 merge-extensible 的。** 新增的 `harness?: string` 与 `provider`、`model` 并列。`ctx.agents.create()` 只解析一次，此后一个 agent 的 harness 在其生命周期内固定。这是"恢复产品自身 thread 而非重喂历史"的后果：产品持有的是它自己跑过的那些轮次的上下文，对 dsh 自有循环产生的前缀一无所知，中途切换等于交给它一段它无法继续的对话。用户在**开启一次对话时**选择 harness，且 picker 与 seam 一同交付 —— 一个只能从 `cordis.yml` 触达的 harness，回答不了促成它的那个诉求。`session.create` 本来就携带 `agentPreset`，`harness` 以同样方式携带。

**替换 turn 的躯体，而不是替换 `Agent`。** `ReactLoopAgent` 已经拥有 inbox 及其 splice 事件、turn 边界、唯一的取消信号、`agent/status`，以及 `turn/end` 的中止归因。再写一个 `Agent` 实现就要把这些全部重做一遍，而它们恰恰是只在取消与恢复路径上才暴露缺陷的部分。因此对 `agent-loop` 的改动是 step 边界上的一个分支：当选中了非默认 harness 时，循环把这一轮交给 provider，并跳过 `ctx.llm` 请求与 dsh 的工具管线。由于这动了循环，`docs/architecture.md` 在同一次改动中一并更新。

**provider 的义务就是那三个 surface 事件。** `SurfaceEventType` 恰好三个成员 —— `user/message`、`assistant/message`、`tool/result`（[持久化目录](../../../../docs/persistence-catalog.md)）—— 日志里其余一切都是非 surface 的。当产品自身的转录被表达为这三者时，这一轮就算完整投影；派生历史、压缩和浏览器转录无需知道这一轮出自 harness 即可照常工作。

**溯源不需要新词汇。** `AssistantMessage.source` 是 `{ kind: 'model', provider, model }`。一次 Codex 轮次记为 `provider: 'codex'` 加解析后的模型 id，这正是它与部署自有路由所产生的轮次的区别所在。只想要 dsh 自己执行的工作的读者按该字段过滤；一条来自外部的 `tool/result` 由调用它的那条助手消息来标识。

### dsh 发给产品的东西

部署自身的配置要抵达产品，而不是被产品的默认值取代 —— 这正是让一次 harness 轮次仍然算作 dsh 轮次的原因：

| dsh 拥有 | 以何种形式抵达 Codex |
|---|---|
| 组装好的系统提示词 —— 运行规则、权限、`AGENTS.md`、Skills 索引 | `thread/start` 上的 `developerInstructions`，同时 `baseInstructions: null`，让产品自己的 harness 提示词留在下层 |
| `ctx.tools` 与部署配置的 MCP 服务端 | 受管 `CODEX_HOME/config.toml` 里的 `[mcp_servers.*]` 表，其中之一是新增的 dsh MCP 服务端 |
| 工作区与 cwd | 该 thread 的 `cwd` |
| 对话历史 | 产品自己的 thread，恢复即可 —— 不重新发送 |

**dsh 需要新增一个 MCP 服务端。** [`packages/mcp/`](../../../../packages/mcp/README.md) 今天只有 `mcp-client`：harness 消费外部服务端，自己不提供任何服务。要让产品 provider 够到 `ctx.tools`，方向就得反过来，因此该组新增一个服务端包，其生命周期就是这次 harness 轮次。正是这一件事让一次 Codex 轮次与一次 dsh 轮次能力相当，而不是"装备不同"。

**发提示词和发工具是同一个决定，不是两个。** 组装好的提示词描述的是 dsh 的工具目录。只发提示词不发工具，等于向模型错误描述了这次会话；只发工具不发提示词，则部署的规则不生效。要么都过去，要么都不过去。

### 受管的产品 home

Codex 从 `$CODEX_HOME` 读取凭证与 thread 历史，因此一个要写自己 `config.toml` 的 provider 必须接管这个目录，而不能指向用户自己的。holaOS 的实现记下了裸 home 的代价：auth 文件必须链回去，否则产品处于未登录状态；上一次运行的 session 文件必须仍然存在，否则 `thread/resume` 失败。因此 provider 建立一个 home，放入自己生成的 `config.toml`，并把 `auth.json` 与 `sessions/` 链回用户自己的那份，同时以 `persistExtendedHistory: true` 起 thread。

### resume 对版本敏感

在本地生成的 schema 上，`thread/resume` 接受 `threadId` 以及 `cwd`、`model`、`sandbox`、`approvalPolicy`、`baseInstructions`、`developerInstructions`。holaOS 带着一道来自更早版本的伤疤：那个版本在 resume 上拒绝了指令类字段，于是每一次 resume 都被静默降级为新起 thread，跨轮次上下文全部丢失。因此 provider 只发送由已安装二进制生成的 schema 所声明的字段，且一次退化为新 thread 的 resume 必须被报告、绝不吞掉 —— 持续性的 resume 失败意味着每一轮都在丢上下文，而这件事不记录就看不见。

### Codex item 映射

`codex app-server generate-json-schema` 声明了 18 种 `ThreadItem`。每一种都有归属，因为一个未被映射又被静默丢弃的变体，会让日志声称某件已经发生的事没有发生：

| Codex item | dsh 事件 |
|---|---|
| `agentMessage` | `assistant/message`，text block |
| `reasoning` | 同一条 `assistant/message` 上的 thinking block |
| `commandExecution` | `tool/call` + `tool/result` |
| `fileChange` | `tool/call` + `tool/result` |
| `mcpToolCall`、`dynamicToolCall` | `tool/call` + `tool/result`，名称保留命名空间 |
| `webSearch`、`imageView`、`imageGeneration`、`sleep` | `tool/call` + `tool/result` |
| `plan` | `tool/call` + `tool/result` |
| `userMessage` | 丢弃 —— 会话在这一轮打开之前已经追加过它 |
| `contextCompaction` | log-only；压缩的是 Codex 自己的上下文，不是 dsh 的 |
| `hookPrompt`、`subAgentActivity`、`collabAgentToolCall`、`enteredReviewMode`、`exitedReviewMode` | log-only |

## 考虑过的替代方案

**在 `ctx.agents.create()` 背后再写一个 `Agent` 实现。** 否决。它会重复 inbox splice、取消收敛、状态迁移与轮次归因 —— 正是那些缺陷只在取消和恢复时才现身的机制。

**用插件短路 `agent/pre-step`。** 尽管它不需要改循环，仍然否决。循环会在每次成功的 provider 调用后追加**恰好一个** `assistant/message` 锚点并记录其 `sourceEventSeqs`；插件在旁边追加自己的事件，会让 turn 与 step 编号由两个写入方共同决定，而由此产生的缺陷只在压缩或恢复会话时才浮现。

**由 `llm/stream` 监听器接管调用。** 否决。它替换的是推理调用，之后循环仍然会把工具调用派发进 dsh 的注册表 —— 而一次 Codex 轮次所运行的工具并不在其中。

**在 `ctx.llm` 上做适配器。** 已在[配套 Note](../../implemented/feature/2026-08-17-cli-product-provider-model-selection-and-probes.md) 中以嵌套循环为由否决，本提议不再重开。harness seam 处在另一个位置：它并不声称这两个产品是推理路由。

**从 agent 预设里替换循环。** 否决。预设承载的是 agent 平面；`agent-loop` 属于宿主平面，预设中的一行够不到它。

**让产品跑在它自己的提示词和工具上。** 否决。这是更小的改动，也是本提议的初稿，但它产生的会话，其规则、skills 与工具目录取决于恰好选中了哪个 harness —— 部署的配置会在一部分对话里生效、在另一部分里不生效。

**每轮把 dsh 自己的历史重新喂给产品，而不是恢复 thread。** 否决。这会让 dsh 的压缩成为权威，那确实有价值，但它每一轮都要为整段对话重新计费，并且使产品自身的提示词缓存失效。

## 验收标准

- 以 `harness: 'codex'` 创建的会话能端到端跑完一轮，且其转录仅凭会话日志即可重建，不引用产品自己的存储。
- 部署组装的系统提示词确实抵达该 thread，通过向模型提一个只有该提示词能回答的问题来验证。
- 一个产品原本不具备的 dsh 工具，能在 harness 轮次中经由 dsh MCP 服务端被调用，其结果落为一条 `tool/result`。
- 18 种 `ThreadItem` 变体每一种都落到某个 surface 事件或 log-only 事件；映射不认识的变体必须响亮失败，而不是被丢弃。
- 同一会话的第二轮恢复已记录的 thread 而不是新起一个，且一次退化为新 thread 的 resume 会被报告。
- 受管 home 不修改用户自己的产品 home，且一次轮次无需用户重新登录即可在已认证状态下运行。
- 取消一次 harness 轮次会以 `user` 中止原因关闭 `turn/end`，且产品收到它的中断。
- 产品的审批请求抵达部署的审批能力，其答复回到产品。
- `assistant/message.usage` 携带该轮不相交的 token 计数，按配套 Note 已确立的方式相减。
- 一个无密钥快照通过真实可运行示例重放一次组装好的 harness 会话。
- 使用默认 harness 的会话产生的日志与本次改动之前逐字节一致。
- 从浏览器新建的一次对话可以选中 `codex` 及它报告的某个模型，且所得会话确实跑在该 harness 上。
- 已存在的对话不提供 harness 切换，且 `session.create` 是唯一接受该字段的位置。

## 风险

**两条审批链相遇。** 产品的工具调用由产品自身的审批协议把守，桥接到 `ctx.approvals`。而经由 MCP 服务端调用的 dsh 工具，既由该协议把守，也由产品看不见的 `tools/pre-execute` 把守。provider 不得为了避免第二次询问而代替用户回答产品的审批请求：问两次是可接受的结果，静默自动放行不是。

**dsh 的策略平面只覆盖 harness 轮次的一半。** sandbox、`tools/pre-execute` 和 plan mode 把守的是 dsh 的工具管线，产品的原生工具不会进入它。因此一次 harness 轮次的约束，对产品自带工具而言来自产品自己的 sandbox，对 MCP 工具而言来自 dsh 的。依赖 dsh sandbox 的部署不应提供自己不信任的 harness，README 会写明这一点。

**两个上下文管理者。** 产品压缩它自己的 thread，dsh 压缩自己的会话，彼此都看不见对方。一次长的 harness 会话可能在产品一侧上下文已被截断时，dsh 的日志仍保有完整记录，于是转录与模型实际看到的内容发生分叉。`contextCompaction` 这个 log-only 事件的作用，就是让这种分叉可见而非无声。

**产品协议并不为我们做版本承诺。** 映射与 resume 的参数清单都由某个已知二进制生成，必然漂移。对未知变体响亮失败、以及对 resume 退化的报告，正是把漂移变成可见错误、而不是一份悄悄残缺的转录的手段。

**外来的工具结果看起来和原生的一样。** 溯源承载在外层的助手消息上，而不在结果上。只读 `tool/result` 的消费者无法判断执行者是谁；如果某个消费者确实需要，该字段应当放在 `tool/call` 上，且应在建造那个消费者之前先修订本提议。
