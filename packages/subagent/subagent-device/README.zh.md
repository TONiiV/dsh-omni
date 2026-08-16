# @deepseek-ai/dsh-subagent-device

[English](README.md) | 中文

把一个任务派到另一台机器的、面向模型的入口。本提供方注册在 `ctx.subagents` 上，因此一份普通的 [`dsh-tool-subagent`](../tool-subagent/README.md) 部署即可把一轮对话委派给 tailnet 内的 worker 设备，而不是本机子进程。它是继 [`subagent-acp`](../subagent-acp/README.md) 和 [`subagent-dsh-sdk`](../subagent-dsh-sdk/README.md) 之后的第三个进程外后端，差别在于子进程住在哪里：不是另一个进程，而是另一台计算机，经由 [device seam](../../device/device/README.md) 触达。

## 派工前先拒绝

设备契约中的每一种拒绝都发生在任何工作离开本机之前。没有队列、没有备用设备、没有任务迁移，因此 `start` 先裁决、再租用：

| 情形 | 错误码 | 调用方看到什么 |
|---|---|---|
| 无在线设备提供该 harness | `E_NO_CAPABLE_DEVICE` | 所需 harness，以及每台已知设备的名称、状态与其申报内容。 |
| 指名设备离线或正在收尾 | `E_DEVICE_OFFLINE` | 它的状态、最后一次心跳时间及其申报内容。 |
| 指名设备未申报该 harness | `E_DEVICE_LACKS_HARNESS` | 它**实际**申报了什么。 |
| 指名设备被隔离或已撤销 | `E_DEVICE_UNAVAILABLE` | 它的状态、状态变更时间，以及需要人工清除——重试没有用。 |
| 设备已达并发上限 | `E_DEVICE_BUSY` | 由掌握活跃 lease 计数的设备提供方在 `select` 中抛出。 |

`refuseDispatch(devices, request)` 是前四行背后的导出纯函数。它返回错误码、这次拒绝所涉及的 harness id 列表以及那句话——**绝不只给一个码**。什么都没申报的设备会如实说明；空机队也会如实说明。拒绝以失败的工具结果到达模型，由工具层记录，因此模型可见与已记录两个视图始终一致。

读取设备申报的 harness 一律经过 `revealReported`：那是设备的自报值，可用于调度与诊断，绝不可用于授权。

## 租用与结算

裁决通过后，`start` 调用 `ctx.devices.select`（它仍可能拒绝），随后 `startLease`，只有 worker 接受后才 resolve。提供方用 seam 的规范折叠器 `AssistantOutputFold` 折叠 worker 流回的事件，因此这次委派的答案与其他所有后端按同一规则选取，且取消或失败后仍保留部分输出。

worker 的终态结果按 `ok` → `completed`、`cancelled` → `aborted`、`expired`/`failed` → `error` 映射进 seam 词汇，因此非正常停止绝不会报告为成功。租用后的传输失败通过 `ctx.logger.warn` 压平为 `stopReason: 'error'`；seam 约定禁止 `result` 被拒绝。

`dispose()` 取消 lease 后直接返回。按契约，取消是「发出即返回」——结果仍然经由 lease 抵达——因为正在释放的父级不该等待一台可能已经消失的机器。lease 执行途中 worker 掉线是一种要明确告知模型的失败；骨架绝不改派到另一台设备。

### 跨边界的会话身份

worker 是一个拥有自己会话的完整运行时，因此本 seam 上有两套 id 空间相遇。本包的规则是：

- **leaseId 就是身份**。它是线缆上唯一的关联键，同时也是本提供方在父级命名空间中发布的 run id（`SubagentRun.id`），因此从工具调用到 worker 的报告，一次委派只有一个身份。
- worker 子会话自己的 sessionId 随每条转发事件抵达，被当作证据而非身份对待。它绝不被采用、绝不映射进父级 id 空间、绝不用于路由；leaseId 不属于本次 lease 的事件会被丢弃。
- 转发的事件只用于提取输出，绝不追加进父会话日志，因此 `SESSION_FORMAT_VERSION` 不同的 worker 无法破坏父侧日志——父侧折叠不了的事件形状只是没有贡献，而不会污染日志。

## 配置

| 键 | 默认值 | 含义 |
|---|---|---|
| `providerName` | `device` | `ctx.subagents` 上的注册名。 |
| `harnessId` | 必填 | 被租用设备必须提供的 harness。 |
| `deviceId` | 无 | 把所有委派限制到某一台设备。 |
| `deviceProvider` | 无 | 把所有委派限制到某一个已注册的设备提供方。 |
| `ttlMs` | `1800000` | 请求的 lease 生命周期；worker 与自身上限取较小值执行。 |
| `cwd` | 无 | **worker 上**的工作目录；省略则用 worker 自己配置的默认值。 |

```yaml
- id: subagent-device
  name: '@deepseek-ai/dsh-subagent-device'
  config: { providerName: device, harnessId: dsh, ttlMs: 900000 }
- id: tool-subagent
  name: '@deepseek-ai/dsh-tool-subagent'
  config: { provider: device, toolName: delegate_to_device, maxDepth: 'provider-managed' }
```

误配置在加载时失败：`harnessId` 为空，或 `ttlMs` 不是正有限数。

本包没有默认导出。否则 Cordis 加载器的解包会隐藏具名的 `inject` 元数据；见 [postmortem 0001](../../../docs/postmortem/0001-acp-default-export-drops-inject.md)。

## 能力与上下文

本提供方不申明任何启动期能力（`outputSchema`/`depthLimit`/`toolFilter`/`persona` 全为 false），且 `inheritsParentContext: false`：子进程是另一台机器上的全新运行时，跨过去的只有任务文本。基于本提供方的部署设置 `maxDepth: 'provider-managed'`——递归预算由 worker 自己掌握。

## 模型体验（Model Experience）

### 委派工具调用

#### 模型看到什么

经由 `dsh-tool-subagent`，模型写下一个独立任务。它收到的是 worker 的最终助手文本，或一条指明失败码、设备以及该设备申报内容的拒绝。

#### Token 影响

父侧输入增加折叠后的结果或那句拒绝，直到压缩前一直保留。拒绝的长度以机队规模为界，因为它会列出已知设备。

#### KV 缓存影响

仅追加；结果位于可复用的请求前缀之后，不会使已有条目失效。

### worker 侧请求

#### 模型看到什么

worker 的模型只收到任务字符串，外加 worker 运行时自身的组合。父会话对话不跨越 tailnet。

#### Token 影响

一份独立的完整上下文，记在 worker 自己的凭据上。

#### KV 缓存影响

与父级请求缓存互不相干。

## 已知限制与推迟事项

- **不排队、不迁移** —— 繁忙或掉线的设备直接让本次委派失败；模型会被告知，不会有任何静默的异地重试。
- **只支持文本任务** —— 一个 lease 只携带一个提示词字符串，因此委派中的非文本内容块会被丢弃，全为非文本的提示词直接失败。不存在文件或工作区传输。
- **`E_DEVICE_BUSY` 由设备提供方判定** —— 本包无法预检并发，因为活跃 lease 计数是拥有该设备的提供方自己的状态。
- **worker 的事件不进入父会话日志** —— 父侧只记录委派的工具调用与结果，因此 worker 的中间步骤无法从父会话回放。
- **暂无 `cordis.yml` 层级的回归** —— 拒绝路径与结果映射目前由单测覆盖；整装 transcript 会在把主控台与 worker 两半组装进 bundle 的集成轮次里补上。
