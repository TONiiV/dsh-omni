# Agent Note: Devices 层骨架

Status: implemented

[English](2026-08-16-device-layer-skeleton.md) | 中文

## 问题

harness 早已能把一整个子运行时放到进程外：[TypeScript SDK subagent 后端](../feature/2026-07-27-typescript-sdk-and-sdk-subagent-backend.md)用 stdio JSON-RPC 驱动它，并把它的事件折回派发方的这一轮。但这样的子运行时始终跑在派生它的那台机器上，于是「需要另一个操作系统、另一个已装好的 harness 可执行文件、或者另一台机器的空闲算力」的工作在产品里无路可走。

要打通这条路，必须回答现有 seam 都没回答的五个问题：代码落在哪个仓库、凭什么认定连上来的机器是我们自己的、机器自报的哪些事实可以进入授权判定、主控台消失时在途工作怎么办、以及远端运行时的会话身份与父会话日志是什么关系。

## 决策

跨机派工是一个横跨四个包的 [capability seam](2026-06-13-capability-seams.md)，沿用 [subagent seam](../feature/2026-06-21-subagent-capability-seam.md) 的多 Provider 注册表先例。

| 包 | 角色 |
|---|---|
| `packages/device/device` | Service Definition：`ctx.devices`、报文类型表、`PROTOCOL_VERSION`、封闭错误码清单、状态机 |
| `packages/device/device-tailscale` | 主控台侧 Provider：tailnet 监听、whois 校验、注册表、配对码 |
| `packages/device/device-agent` | worker 侧 agent：外拨、注册、harness 探测、lease 执行、TTL 自杀 |
| `packages/subagent/subagent-device` | Consumer：注册进 `ctx.subagents` 的 Provider，把一次派发变成一次 lease |

worker 主动外拨到主控台绑在自己 tailnet 地址上的 TCP 端口，两端都用 `packages/sdk/protocol/src/transport.ts` 的 `JsonRpcLineTransport` 分帧。`HarnessClient` 不复用：它的 spawn、stderr tail、exit code 与 EOF/SIGTERM/SIGKILL 阶梯（`packages/sdk/client/src/client.ts`）描述的全是子进程，对 socket 毫无意义。

### 落地仓库：dsh-omni，不是 hola-Omni

dsh 除了一跳之外全都现成。`subagent-dsh-sdk` 就是「整个运行时在别处、由 JSON-RPC 驱动、事件转发回父轮次」的可用实现。`JsonRpcLineTransport`（`packages/sdk/protocol/src/transport.ts:62`）与介质无关——构造函数只吃一个 `Readable` 和一个 `Writable`（`transport.ts:70-73`）。唯一的缺口是 `packages/sdk/client/src/client.ts:206` 写死了 `spawn`，那是一个连接建立函数的工作量，不是一套协议的工作量。

hola-Omni 没有可以插入网络的边界。认领（`runtime/api-server/src/queue-worker.ts:239`）与本机 `child_process.spawn`（`runtime/api-server/src/runner-worker.ts:990`）处在同一条同步调用链上，中间不存在序列化点；它的状态存储是进程本地的 `better-sqlite3`，上面没有任何可远程访问的层。

### 密码学信任根直接采信 Tailscale，allowlist 自己做

流量能从某个 tailnet 地址到达，前提是对端已用对应私钥完成 WireGuard/Noise 握手，而 `StableID` 与 node 公钥由控制面签发。因此协议里**没有 nonce、没有挑战-应答、没有 mTLS、也没有 bearer token**：每一样都是在重新推导隧道已经保证的东西。`tsStableID` 是唯一的 allowlist 主键，因为它在 node key 轮换后仍然不变；`tsNodeKey` 只作审计留痕，永远不作比对键。

Tailscale 不回答第二个问题——某个 node 是不是*我们的 worker*。本 tailnet 没有配任何 ACL tag，所有设备同属一个 user，只凭「同 tailnet + 同 user」会把操作者的手机和平板一起放进来。StableID allowlist 加一次性配对码补上这个缺口；配对码只出现在首次入册这一跳，且在建行之前先核销，因此两台设备无法抢同一个码。

「自报事实撑不起这个重量」的实锤就在本机：本 tailnet 上的 iPhone 与 iPad 都把 `Hostinfo.Hostname` 报成 `localhost`。`displayName` 由人填写，绝不从自报 hostname 派生；`Hostinfo` 整块按可伪造处理，`OS` 也在内。

### 注册表分成两半，并做类型隔离

`DeviceRecord`（`packages/device/device/src/types.ts`）分成主控台写入的 `verified` 半区与 worker 写入的 `reported` 半区，只有 verified 半区可以进入授权、路由或去重判定。这层隔离发生在编译期：

```ts ignore-check
declare const REPORTED: unique symbol
export type Reported<T> = { readonly [REPORTED]: T }
```

`Reported<T>` 是不透明 wrapper，刻意**不是**交叉类型：`T & { reported: true }` 仍可赋给 `T`，起不到任何隔离作用。存下去的值原样是 `T`，因此持久化记录仍是扁平 JSON，但读取必须显式调用 `revealReported()`。于是每一次使用不可信值都成为一处可 grep 的声明，而不是没人注意到的属性访问——这把「hostname 可伪造」从开发者必须记住的事，变成编译器会拒绝的事。

### 主控台掉线则暂停派工，绝不把队列交给 worker

主控台不可达期间 worker 不认领任何新工作。已在跑的 lease 允许跑完，但结果要等重连才回传，并受 `leaseTtlMs` 封顶：超过 TTL，worker 自行 abort 该 lease、杀掉子进程、把失败记在本地，重连后再上报。

自持要么需要跨机队列，要么需要分布式租约，而两个仓库都没有可以承载它的共享权威。反向的代价同样不对称：persona worker 的产出是对文件系统和外部世界的真实副作用，而失联期间没有人能叫停一个跑偏的 agent。允许在途 lease 跑完则是对等的让步——每次主控台重启就丢光所有在途工作同样不可接受，而单个 lease 的敞口被 TTL 封住了。

### worker 的会话 id 是证据，不是身份

worker 的子运行时自己 mint `sessionId`，它原样装在 `SessionEventNotification` 里过线，但主控台既不采用、不映射、也不路由它。`leaseId` 是唯一的关联依据：`subagent-device` 丢弃 `leaseId` 不匹配的事件，只把 `event.event` 喂给 `AssistantOutputFold` 做输出提取，父命名空间的 run 命名为 `SessionId(lease.leaseId)`。

这四个包里没有任何一处往父会话日志追加事件。这就把 `SESSION_FORMAT_VERSION` 的兼容性（[机制](2026-08-10-session-log-version-mechanism.md)）分别限制在线缆两侧：父侧折叠不了的事件形状是「没有贡献」，而不是往父日志里写下一条它自己的构建拒绝读取的记录。

## 实现暴露出的契约缺陷

以下是契约草案本身的性质，不是实现走样；同样写法的协议每次都会重犯。

**判定顺序会让某条分支永不可达。** 草案把注册判定里的 `E_CAPABILITY_INVALID` 排在最后、位于授权分支与入册分支之后，同时规定「第一条命中即结束」——而那两条分支已经穷尽，于是能力校验永远轮不到。实现里 `decideRegistration`（`packages/device/device/src/state.ts`）把申报校验提到它们之前。有序判定表在写下来的时候就要检查可达性，而不是等评审复现。

**错误码必须与它的载体一起定义。** `JsonRpcLineTransport` 的错误帧只带一个数字 `code` 和一个 `message`，别无其他——`writeError`（`packages/sdk/protocol/src/transport.ts:255`）不发 `data` 成员。契约定义了设备错误码却没说它怎么过线，于是 Provider 现场发明了固定的 `CODE: detail` 消息前缀（`registrationErrorMessage`），而 Service Definition 自己的模块 JSDoc 仍然告诉读者按 `code` 路由、永不解析 `message`。这类跨包线缆格式必须在 Service Definition 里定死；留给 Provider 现场发明，链子就会在远端断掉——这里确实断了，worker 从不解析该前缀（见「后果」）。

**session event 需要有一个会话可以落。** `device/state-changed` 与 `device/capability-retracted` 声明在 `SessionEventMap` 里却从未 emit，因为设备的连接、超时与 drain 全部发生在任何会话之外，而 Provider 不持有 `Session`。本仓的「模型可见 ⟺ 已记录」没有被破坏——设备状态本身不进模型请求，真正进模型请求的拒绝文案由 tool 层作为工具结果落日志——但在出现一个持有 Session 的 Consumer 把它们 emit 出来之前，这两条声明都是推测性的。

## 备选方案

**落在 hola-Omni。** 队列与 persona 界面都归 hola，工作看上去离家更近。但它没有可以插入网络的边界：认领与本机 spawn 共用一条调用链，状态存储是进程本地 SQLite 且上面什么都没有，runner 不回流任何事件流，device 概念更是零。唯一值得从它那里拿走的是 `findOnPath()` 的探测语义（含 Windows 下的 `PATHEXT`），那是一个函数，已移植进 `packages/device/device-agent/src/probe.ts`。

**自建设备认证握手。** nonce 挑战、mTLS 或每设备一个 bearer token 都能让协议自成一体。但它们无一例外是在重新证明 WireGuard 握手已经证明过的「对端持有私钥」，而其中引入密钥的那些还要连带做轮换、撤销与存储。Tailnet Lock 未开启，因此残余风险是信任根就是 Tailscale 账号本身；allowlist 能挡住非 worker 设备，挡不住被攻破的控制面，这条限制写进文档而不是掩盖过去。

**用 ACL tag 表达角色信任。** `tag:worker` 是「这个 node 是不是 worker」在 Tailscale 里的地道答案。但打 tag 需要 tailnet admin 权限，而本 tailnet 一个 tag 都没配，allowlist 是代价更低的等价物，且不依赖部署方未必能控制的网络状态。

**把 reported 字段建模成交叉类型。** `T & { readonly reported: true }` 比不透明 wrapper 更自然，也不需要 reveal 函数。但它可以赋给 `T`，于是自报 hostname 会悄无声息地流进 verified 比对——正是这次拆半区要防的那个失败。

**复用 `HarnessClient` 套 socket。** 它已经持有一条对 harness 的 JSON-RPC 会话。但它的 `start()` 同时持有 spawn、stderr tail、exit code 与信号升级的 dispose 阶梯，这些对 socket 都没有意义；最终只复用 `JsonRpcLineTransport` 与协议报文类型。

**允许 worker 在失联期间自持队列。** 这能让集群在主控台重启时继续产出。但它需要一个不存在的共享权威，而且会让一个无人监督的 agent 继续认领带真实副作用的工作。

**连接一断就杀掉在跑的 lease。** 最好推理，代价是每次主控台重启都摧毁全部在途工作。相反选择的风险被 TTL 封顶在单个 lease 的生命期内。

**把丢失的 lease 自动改派到另一台设备。** 自动故障转移是调度器会做的事。但它要求任务幂等或可回滚，而 persona worker 的产出两样都不是；骨架的选择是让这次派发失败，并说清丢的是哪台设备的哪个 lease。

**把 worker 的会话 id 映射进父会话。** 单一 id 空间能让父侧回放子侧的对话记录。但它会把父日志的格式绑死在子运行时 emit 的事件形状上，让每个子运行时版本都成为 `SESSION_FORMAT_VERSION` 的兼容性输入。

## 测试

八个 spec 文件覆盖了纯函数与两个内存类：协议报文表、状态表、`EnrollmentCodes`、`DeviceRegistry`、`LeaseTable`、`WhoisResolver`、harness 探测，以及 Consumer 的派工前拒绝。

它们不覆盖连接层。`packages/device/device-tailscale/src/listener.ts`、两个插件入口以及 `DeviceSubagentProvider.start` 零测试，因此两端在 CI 里从未通过 socket 交换过一条报文，per-file 100% 覆盖率门禁在这棵树上必挂。全仓没有任何 `cordis.yml` 提到这四个包，Loader 从未把它们装配到一起。

## 后果

- **骨架跑不通一次真实的跨机派工。** 三条阻断任意一条单独就足够，写在这里是为了让下一次改动从它们出发，而不是重新发现它们。
- **没有任何产品面能签发配对码。** `issueEnrollmentCode()`（`packages/device/device-tailscale/src/listener.ts:287`）零生产调用方，`DeviceProvider` 未声明它，`ctx.devices` 也不暴露它。未入册的 node 一律以 `E_DEVICE_NOT_ENROLLED` 拒绝且不建行，因此用已落地的代码无法接纳第一台 worker。
- **四个包从未被 Loader 装配过。** `packages/examples/device-demo`、`examples/device-agent`、`scripts/snapshots/device-dispatch` 都不存在，因此没有可运行的示例 bundle、没有叶子配置、也没有派工记录的无密钥快照。
- **连接层零测试**，如上所记。
- **隔离是永久的，且拒绝会泄漏内部错误。** `DEVICE_TRANSITIONS`（`packages/device/device/src/state.ts`）只给 `quarantined` 留了 `manual-clear` 与 `manual-revoke`；`register-accepted` 与 `handshake-rejected` 都不在表内，于是一台被隔离的设备重连时，`applyDeviceTransition` 会在本该发出的 `E_CAPABILITY_INVALID` 之前抛出 `E_ILLEGAL_TRANSITION`。`manual-clear`、`manual-revoke`、`manual-repair`、`undrain` 全部零生产调用方，没有任何东西能解除隔离。
- **worker 会对永久拒绝无限重拨。** 它从不解析 `CODE: detail` 前缀，因此 `E_DEVICE_NOT_ENROLLED`、`E_DEVICE_REVOKED`、`E_DEVICE_IDENTITY_CHANGED`、`E_PROTOCOL_VERSION` 与瞬时故障无从区分，退避循环永不停止。操作者看不到任何「请入册」的提示，主控台每次重拨都要重跑一遍 whois 查找与判定。
- **lease 失败详情不到模型。** Consumer 只读 `end.outcome`，`end.error.code` 与 `end.error.message` 被丢弃，模型只看到 `stopReason: 'error'`，无从判断该重试、该换设备还是该叫人。
- **`draining` 不可达。** worker 只发 `goodbye{shutdown}`，主控台侧不存在 drain 指令，因此三条迁移与主控台的 drain 分支都进不去。
- **`device/` 包组未登记。** 它既不在 `packages/README.md` 的层级表里，也不在根 `AGENTS.md` 的仓库布局里。
- **拆分买到了什么。** verified/reported 两半让每次使用不可信值都成为可见的调用点；只用 `leaseId` 做关联让父日志独立于 worker 运行时的事件词汇；拒绝排队、拒绝迁移、拒绝改派让每一次失败都是操作者可以据以行动的具名错误，而不是在另一台机器上悄悄重跑。
