# dsh-device

[English](README.md) | 中文

设备能力 seam（`ctx.devices`）的 Service Definition：面向 tailnet 工作机的具名提供方注册表、双方使用的 wire 协议、设备记录、生命周期状态机，以及全部错误码。提供方与消费方位于独立的包中；本包不贡献任何传输、持久化或可调参数。

## Seam

```ts
import type { Context } from '@deepseek-ai/cordis'
import type { DeviceLeaseSpec, DeviceProvider } from '@deepseek-ai/dsh-device'

declare const ctx: Context
declare const provider: DeviceProvider
declare const spec: DeviceLeaseSpec

const disposer = ctx.devices.registerProvider(provider)   // effect-scoped, HMR safe
const selection = ctx.devices.select({ requiredHarness: 'claude-code' })
const lease = await ctx.devices.startLease(selection, spec)
```

选择与派发是两次独立调用，因为这一设计中的每一种拒绝都发生在工作被发送*之前*。这里没有队列、没有回退设备、也没有迁移：一台离线、被隔离、被撤销、已达并发上限、或不具备所需 harness 的设备，会产生一个由消费方转发给模型的类型化失败。悄悄改到另一台机器重试，会在第二台机器上重复真实的副作用。

## 两半设备记录

`DeviceRecord.verified` 只由 master 写入，来源是 Tailscale 控制面或 master 自身的观测。`DeviceRecord.reported` 是 worker 对自己的一切声明，其中每个字段都被类型化为 `Reported<T>`——一个在运行时被擦除（持久化行仍是扁平 JSON）、但被刻意设计为**不可**赋值给 `T` 的包装器。

```ts ignore-check
decideRegistration({ identity: { tsStableID: reported.reportedAgentVersion, ... } })
//                                            ^ does not compile
```

读取一项声明需要显式调用 `revealReported`，这样每一次使用不可验证数据都是一次可 grep 到的调用点，而不是一次没人注意的属性访问。主机名就是具体理由：同一 tailnet 上的一台 iPhone 和一台 iPad 都会报告 `localhost`，按主机名匹配会悄悄配对到错误的设备。

busy/idle 不是一个字段。它是活跃 lease 数量与 `concurrencyLimit` 的函数；单独存储只会让它与 lease 表逐渐脱节。

## 生命周期

`DEVICE_TRANSITIONS` 是数据，而非分支代码，因为三个包读取同一份生命周期，而某个迁移存在于一个包的 `if` 链中、却不存在于另一个包中，正是这一层承受不起的失败。`applyDeviceTransition` 是移动设备状态的唯一方式，对表中不存在的组合，它会抛出 `E_ILLEGAL_TRANSITION`。

`quarantined` 与 `revoked` 都没有自动的退出路径。两种状态都意味着必须有人来查看，而重新注册一个已撤销的节点需要一个新的配对码。

## 注册裁决

`decideRegistration` 返回一次准入或拒绝，以及它蕴含的生命周期触发器，这样 master 就不会应用表中禁止的迁移。它把控制面身份和 worker 的 payload 作为两个独立参数：只有前者可以决定准入。

能力校验运行在两条准入分支*之前*。如果放在它们之后，这段代码将不可达，一台已在允许列表中的设备就能不经检查地推送一份格式错误的声明。声明被整体校验——一条坏条目会使整次注册失败，而不是被跳过。

## 协议

`PROTOCOL_VERSION` 要求精确匹配：版本不一致会终止握手。`DeviceRequestMap` 与 `DeviceNotificationMap` 是封闭的对象类型，而不是 SDK 那种可合并扩展的接口，因为插件新增一个方法应当是一次协议变更，而不是一次扩展；`DEVICE_MESSAGE_DIRECTIONS` 是覆盖整个方法联合类型的完全 `Record`，因此新增的消息在声明其方向之前无法通过编译。

握手的第 0 步与第 1 步不携带任何消息，也绝不能获得一个：TCP 连接必须源自 `TAILNET_IPV4_CIDR` 或 `TAILNET_IPV6_PREFIX` 内部，随后 master 通过 `tailscale whois` 解析该对端地址。整个信任模型都建立在这个对端地址已经由某条 WireGuard 认证过之上，因此这两步都不能由任何消息替代。`session.event` 原样复用 SDK 的 payload，只额外添加了 lease 关联。

## 模型体验

### 被拒绝或丢失的派发

#### 模型看到什么

本包不注册任何工具，也不贡献任何提示词文本，因此它唯一面向模型的词汇，是派发消费方作为失败工具结果转达的 `DeviceErrorCode`——`E_NO_CAPABLE_DEVICE`、`E_DEVICE_OFFLINE`、`E_DEVICE_LACKS_HARNESS`、`E_DEVICE_UNAVAILABLE` 或 `E_DEVICE_BUSY`。seam 的记录、状态、线协议方法，以及它的两个会话事件（`device/state-changed`、`device/capability-retracted`）都不会进入模型请求；这两个事件是读取时必需的日志记录，因为设备状态决定了可以委派什么，所以重放日志必须能够重现它。

#### Token 影响

它本身没有影响。每次被拒绝或丢失的派发，转达一个错误码只产生一条简短失败文本，在压缩之前保留在父上下文中。

#### KV Cache 影响

只追加；失败结果跟在可复用的请求前缀之后，不使任何既有条目失效。

## 已知限制与暂缓事项

- **`DeviceRuntime.select` 尚无测试。** 它的提供方扇出行为还没有自己的测试套件；目前只有协议模块和生命周期模块被覆盖。
- **没有 lease 队列、没有重新派发、没有能力重新探测定时器。** `E_DEVICE_BUSY` 会立即失败，失联的 worker 会使其 lease 直接失败，能力只在注册或一次显式请求时刷新。每一项都需要真实的负载数据，才值得选定一项策略。
