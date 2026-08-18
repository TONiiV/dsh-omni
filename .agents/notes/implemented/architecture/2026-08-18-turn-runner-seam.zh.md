# Agent Note: Turn-runner seam

Status: implemented

[English](2026-08-18-turn-runner-seam.md) | 中文

## Problem

harness 里没有任何东西能回答"谁来执行这个轮次？"。`ctx.llm` 是推理路由；agent preset 组合 agent 的提示词与工具，却够不到宿主平面的驱动器；而 [`dsh-agent-loop`](../../../../packages/core/agent-loop/README.md) 是唯一包含具体循环逻辑的包，其模型请求与工具流水线焊死在驱动器里。因此一次会话无法跑在自带工具循环的 CLI agent 产品上——而这正是 [session-harness 提案](../../proposed/architecture/2026-08-18-session-harness-seam.md)想要实现的。

## Decision

`ctx.turnRunners`（[`packages/core/turn-runner`](../../../../packages/core/turn-runner/README.md)）是一个具名 runner 注册表。`AgentOptions.turnRunner` 选择其一，`AgentLoop` 在所有路径都会经过的 create/resume 汇聚点解析一次，agent 终生保持它。`dsh-agent-loop` 把自己的步骤主体移入 `DshTurnRunner`，并以保留名 `dsh` 注册，于是驱动器的步骤边界是一次无条件的 `runTurn()` 调用，而不是带特权默认分支的判断。

驱动器保留提案中列为"重新实现代价过高"的一切：inbox 及其 splice 事件、两侧边界、唯一的取消信号、`agent/status`、以及 `turn/end` 的中止归因。runner 回答 `completed`、`max-tokens` 或 `continue`；轮次结束的其他所有方式都留在驱动器手里。

注册表是通过 `ctx.get('turnRunners')` 读取的可选依赖。只提供 harness 循环的部署根本不加载它，`AgentLoop` 直接使用内置 runner；加载它则让 `dsh` 成为可列出、可解析的名称。两种情况下，选择未注册的名称都会在创建时抛错，因此默认值绝不会成为静默回落。

### turn 与 step 编号只有一个写入者

这是最难的部分。runner 追加的每个 surface 事件（`assistant/message`、`tool/result`）以及与结果配对的 `tool/call`，其 data 里都带 `turn` 与 `step`。自行追加这些事件的 runner 会成为该编号的第二个写入者，由此产生的缺陷只在 compaction 或恢复时才显现——这正是提案否决"插件短路 `agent/pre-step`"的原因。

答案是：驱动器保持唯一分配者，runner 永远不亲手写下任何编号。`createTurnEventWriter(session, turn, step)` 闭包持有打开的位置，并暴露三个参数类型已剔除位置字段（`Omit<SessionEventMap[...], 'turn' | 'step'>`）的追加方法。写入器同时拥有外部实现者本来必须自行摸索的两条规则：每个锚点与结果都带 `surfaceOp: 'append'`，每个结果都在 `sourceEventSeqs` 中引用其调用的 seq。`dsh-agent-loop` 的工具调度器改为接收写入器而非 `session, turn, step`，因此 harness runner 与外部 runner 通过同一个能力追加事件。

写入器刻意不含 `user/message`。驱动器在步骤打开前追加认领批次，因此产品回显这些提示词时回显被丢弃，而不是记两遍——这也正是提案的 Codex 条目映射对 `userMessage` 的既定处理。

### 命名

该能力叫 `TurnRunner`，而不是 `SessionHarness`。产品本身就叫 DeepSeek Harness，因此在 harness 内部写 `harness: 'codex'` 读起来就是"harness 的 harness"；而[命名已存在的角色](../../../../docs/cookbook/adding-a-package.md#name-the-role-that-exists)要求命名稳定的当前职责。这个角色是"执行一个步骤的东西"，注册表键用复数，因为它拥有多个具名成员。

## Alternatives considered

**在 `ctx.agents.create()` 之后再做一个 `Agent` 实现。** 否决，理由与提案一致：它会重复实现 inbox splice、取消收敛、状态跃迁和轮次归因——恰恰是那些只在取消与恢复时才暴露缺陷的机制。

**用插件短路 `agent/pre-step`。** 否决。它不需要改动循环，但插件在驱动器旁边追加自己的事件，会让 turn 与 step 编号变成两个写入者的产物。

**把 harness 循环排除在注册表之外，对 `undefined` runner 做分支。** 否决。diff 更小，但会让默认路径成为特例，而接缝的任何测试都不会覆盖它；同时选择器无法列出大多数会话实际使用的那个 runner。

**只把 `turn` 与 `step` 传给 runner，不提供写入器。** 否决。runner 仍可追加错误的组合或漏掉 `surfaceOp`，而把结果与调用关联起来的引用规则只能停留在文字说明里。把调度器已有的私有追加函数复用为写入器是在删代码，而不是加抽象。

**把 Service Definition 放进 `dsh-agent`。** 否决。`dsh-agent` 是每个插件都已依赖的 agent 平面接口，把第二个注册表折进去会让驱动器可替换的步骤主体与 `Agent` 契约本身难以区分。独立包也让 provider 包只依赖一个恰好命名其实现内容的包。

**把注册表设为 `AgentLoop` 的硬注入。** 否决。那样每个既有组合与测试上下文都必须先加载它，agent 才能启动——只为一个多数部署根本不会选择的能力。

## Consequences

步骤主体现在可以按会话替换，这正是 Codex 或 Claude Code provider 所需，而这些 provider 只是兄弟包中的普通注册。代价是核心主干多了一个包，驱动器与它自己的模型请求之间多了一层间接。

harness 的策略平面只覆盖它亲自执行的那部分步骤。sandbox、`tools/pre-execute` 与 plan 模式管控的是 harness 的工具流水线，而驱动自身产品的 runner 从不进入它，因此依赖这种隔离的部署不得提供自己不信任的 runner。压缩自身线程的 runner 同样对 `ctx.compaction` 不可见。两点都记录在该包的限制中。

来源信息挂在 `AssistantMessage.source` 上，它记录产出该步骤的 provider 与 model。只读 `tool/result` 的消费者仍无法判断是哪个 runner 执行了它；把这一事实移到 `tool/call` 上，要等到确实需要它的消费者出现。

选择在创建时固定，因为持有自己会话线程的 runner 无法接续另一个 runner 产生的前缀。目前不支持会话中途切换，也没有相应设计。

## Testing

`packages/core/turn-runner/tests/service.spec.ts` 覆盖注册、重名拒绝、随 fiber 移除、解析失败，以及写入器的位置标记。`tests/invariant.spec.ts` 覆盖伴生插件：拒绝位置不等于打开步骤的 surface 事件，并豁免替换。

`packages/core/agent-loop/tests/turn-runner.spec.ts` 覆盖有无注册表时的选择拒绝、外部 runner 接过打开步骤并跳过 `ctx.llm` 与工具流水线、`continue` 结果再开一步、以及取消归因。最后一个用例把一次默认工具调用轮次的完整durable 日志钉成 inline snapshot，且该快照**是对照本次改动之前的循环录制的**，这就是字节一致性的证据：接缝在默认路径上没有移动任何事件、字段或 seq。

## Related

[session-harness 提案](../../proposed/architecture/2026-08-18-session-harness-seam.md)保持 proposed 状态。本记录只实现了其中的接缝与默认 provider；Codex 与 Claude Code provider、dsh MCP 服务器、受管产品 home、以及浏览器选择器均未构建，而提案中的 `harness` 字段名基于上文记录的理由由 `turnRunner` 取代。
