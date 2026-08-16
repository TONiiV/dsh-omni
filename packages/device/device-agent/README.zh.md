# @deepseek-ai/dsh-device-agent

[English](README.md) | 中文

[Devices 层](../device/README.md)的 worker 一侧。挂载在一个普通的 DeepSeek Harness 运行时里，它把这台机器变成主控台可以派工的设备：向主控台的 tailnet 地址**外拨**、申报本机真正能找到的 harness、发送心跳、执行 lease 并把其 session 事件流回。主控台一侧的 Service Provider 和面向模型的 Consumer（[`subagent-device`](../../subagent/subagent-device/README.md)）是各自独立的包；本包不是 Cordis 服务，也不向模型暴露任何东西。

选择外拨是因为 worker 常在 NAT 后，而主控台只需在一个 tailnet 端口上监听——那个端口也正是主控台执行 `whois` 反查的对端地址。信任在那一端建立，不在这里：本包不发送任何 token、nonce 或凭据，因为 WireGuard 已经完成了连接认证。

## 连接生命周期

`apply` 在插件生命周期内只拥有一条外拨连接，并以指数退避重连（`reconnectInitialDelayMs` 翻倍至 `reconnectMaxDelayMs`，注册成功后重置）。socket 上跑的是 SDK 的换行分隔 JSON-RPC 传输层；SDK 的 `HarnessClient` **刻意不复用**，因为它的 spawn、stderr 收尾、退出码和信号阶梯对 socket 毫无意义。

连接建立后，agent 等待 `handshakeTimeoutMs` 以收到 `device.hello`。协议版本不一致属于部署错误而非瞬时故障：agent 记录双方版本、关闭连接并停止重连，而不是对着一个必然拒绝每次注册的主控台空转。否则它会探测本机、发送 `device.register`（`resumeLeases` 列出所有仍握在手里的终态报告）、投递这些报告，并以 `min(heartbeatIntervalMs, 主控台下发的间隔)` 开始心跳。

与主控台失联不会终止在跑的 lease。它们继续执行，仅受 TTL 约束，其终态报告一直保留到下次注册时投递。worker 在失联期间绝不认领新工作——本地没有队列。

释放（dispose）时会停止全部 lease、发送 `device.goodbye` 并关闭连接。

## 能力探测

`probeHarnesses` 按 `which` 语义遍历 Config 的 `harnesses` 清单：按平台分隔符切分 `PATH`，Windows 上逐个尝试 `PATHEXT` 后缀，要求是普通文件，非 Windows 还要求可执行位。找不到的 harness 直接不申报。存在 `versionArgs` 时，在 `probeTimeoutMs` 约束下执行一次找到的可执行文件，取 stdout 首行原文——不解析 semver、不做兼容性判断，读取失败即 `null` 而不是错误。

清单是 Config 数据，本包内不存在任何写死的表。探测在注册前执行一次，收到 `device.capabilities.refresh` 时再执行一次；没有任何定时器。

## Lease

一个 lease 通过 [SDK 客户端](../../sdk/client/README.md) 把探测到的 harness 作为子 harness 运行时启动，并把它的 `session.event` 通知附上 leaseId 转发给主控台。实际生效的生命周期是 `min(主控台的 ttlMs, leaseTtlMs)`，无论主控台是否可达都由本 worker 强制执行——无人监督却持续产生真实副作用的 agent，正是这个上限存在的理由。

每个 lease 恰好上报一条 `device.lease.end`。已取消或已超时的 lease 保持该结果，即使其执行体在收尾时又失败。执行体抛出的错误带 `code` 时保留该码（起不来的 harness 报 `E_HARNESS_MISSING`，这正是主控台回收该条申报的依据）；其余一律报 `E_LEASE_FAILED`。

### 跨边界的会话身份

worker 是一个拥有自己会话的完整运行时，因此这里有两套 id 空间相遇。本包的规则是：

- 为 lease 启动的子运行时会生成自己的 sessionId。它随 `session.event` 载荷原样转发，作为证据存在，主控台一侧绝不把它当作身份采用。
- **leaseId 是线缆上唯一的关联键**。每条转发事件都带它，主控台的 Consumer 仅凭它做路由、折叠与结算。
- 一次委派在父侧的 run id 就是同一个 leaseId（见 [`subagent-device`](../../subagent/subagent-device/README.md)），因此从工具调用到 worker 的报告，一次委派只有一个身份。
- 事件本身不重新编号也不改写，所以 `SESSION_FORMAT_VERSION` 的兼容性仍然只是 worker 运行时与它自己日志之间的问题——主控台把这些事件当作不透明载荷消费，绝不追加进父会话日志。

## 凭据

主控台发送的是提示词，不是密钥。lease 子进程的环境是 [`dsh-subprocess`](../../subprocess/README.md) seam 的 `scrubbedParentEnv()` 底座叠加本 worker 自己的按 harness `env`——与 [`subagent-dsh-sdk`](../../subagent/subagent-dsh-sdk/README.md) 同一形状。本包不读取任何自有凭据，也不持久化任何东西。

## 配置

| 键 | 默认值 | 含义 |
|---|---|---|
| `masterHost` | 必填 | 要拨的主控台 tailnet 地址。 |
| `masterPort` | 必填 | 主控台监听端口。 |
| `agentVersion` | 必填 | 本 agent 的版本串，注册时上报。 |
| `enrollmentCode` | 无 | 一次性配对码，仅在本节点入册前需要。 |
| `suggestedConcurrency` | `1` | 并发建议值；以主控台自身上限为准。 |
| `harnesses` | `[]` | 待探测与启动的 `{ id, binary?, versionArgs?, args?, env? }` 清单。 |
| `probeTimeoutMs` | `5000` | 单次 harness 版本读取的上限。 |
| `handshakeTimeoutMs` | `10000` | socket 建立后等待 `device.hello` 的上限。 |
| `heartbeatIntervalMs` | `15000` | 本 worker 的心跳周期；主控台更短时以主控台为准。 |
| `reconnectInitialDelayMs` | `1000` | 首次重连延迟。 |
| `reconnectMaxDelayMs` | `60000` | 延迟翻倍的上限。 |
| `leaseTtlMs` | `1800000` | 本 worker 的 lease 生命周期上限；与主控台取较小值。 |
| `cwd` | 必填 | lease 子进程的工作目录。 |
| `provider` | `deepseek-official` | lease 子进程初始化时的 provider 路由。 |
| `model` | `deepseek-v4-flash` | lease 子进程初始化时的模型。 |
| `shutdownTimeoutMs` | `1000` | lease 子进程 `shutdown` 交互的上限。 |
| `disposeEofGraceMs` | `6000` | stdin EOF 后进入终止流程前的宽限。 |
| `disposeGraceMs` | `3000` | 终止后确认退出的宽限。 |

```yaml
- id: device-agent
  name: '@deepseek-ai/dsh-device-agent'
  config:
    masterHost: 100.64.0.1
    masterPort: 7777
    agentVersion: 0.1.0
    cwd: /Users/worker/projects
    harnesses:
      - id: dsh
        binary: dsh
        versionArgs: ['--version']
        env:
          DEEPSEEK_API_KEY: !!js process.env.DEEPSEEK_API_KEY
```

误配置在加载时失败：harness id 重复或为空，以及任何不是正有限数的时间上限。

本包没有默认导出。否则 Cordis 加载器的解包会隐藏具名的 `inject` 元数据；见 [postmortem 0001](../../../docs/postmortem/0001-acp-default-export-drops-inject.md)。

## 模型体验（Model Experience）

### worker 侧的模型请求

#### 模型看到什么

被租用的子运行时，其模型收到主控台的 `task` 字符串作为用户消息，外加该运行时自身的系统提示词、工具与全新会话。父会话对话、主控台状态、其他 lease 的内容都不会到达它。

#### Token 影响

lease 子进程按一份独立的完整上下文计费。这些 token 记在 worker 自己的凭据上，绝不进入主控台的上下文。

#### KV 缓存影响

与主控台无关。每个 lease 子进程只能复用在它自己的 provider、模型与组合下完全一致的前缀。

### 主控台侧的可见性

#### 模型看到什么

本包不直接产生任何模型可见内容。转发的事件只有经主控台的 Consumer 折叠为一条工具结果后才对模型可见，而那条结果由工具层记录。

#### Token 影响

worker 侧为零；主控台侧的增长就是那一条折叠后的结果。

#### KV 缓存影响

worker 侧无影响。

## 已知限制与推迟事项

- **lease 子进程必须说 harness SDK 协议** —— 纯 CLI harness（`claude`、`codex`）可以被探测和申报，但要作为 lease 子进程启动，还需要一层提供 SDK JSON-RPC 运行时的包装。
- **没有本地队列** —— 不可达或已达上限的设备直接拒绝；lease 不会被缓冲、重试或迁移到另一台设备。
- **执行体在中止后永不收尾的 lease 不会上报** —— TTL 会触发、子进程会被拆除，但终态报告要等执行体结算。
- **不做定时重探测** —— 能力只在注册时和主控台显式请求时刷新。
- **暂无 `cordis.yml` 层级的回归** —— 连接部分目前由 lease 表与探测的单测覆盖；worker/主控台的整装 transcript 会在把两半组装进 bundle 的集成轮次里补上。
