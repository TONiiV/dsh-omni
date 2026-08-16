# @deepseek-ai/dsh-device-tailscale

[English](README.md) | 中文

[设备 seam](../device/README.md) 的主控台侧 Service Provider。它在一个 tailnet 地址上绑定一个 TCP 监听端口，通过 Tailscale 控制面识别每一个对端，按 StableID allowlist 或一次性配对码决定是否接纳，并把结果原子写入注册表文件。worker 侧 agent 与面向模型的派工 Consumer 是另外的包。

## 信任是怎么建立的

协议里没有 nonce、没有挑战-应答、没有 mTLS、没有 bearer token，因为每一样都是在重复 WireGuard 已经保证的事情。流量能从一个 tailnet 地址到达主控台，前提是对端用该地址背后的私钥完成了 WireGuard 握手——所以这个地址**本身**就是密码学证据。

因此有两步完全不含报文：

1. **连接本身。** 落在 `100.64.0.0/10` 与 `fd7a:115c:a1e0::/48` 之外的对端在读到任何一个字节之前就被销毁。地址段取自 Service Definition 的 `TAILNET_IPV4_CIDR` 与 `TAILNET_IPV6_PREFIX`，用 Node 自带的 `net.BlockList` 判定。
2. **whois 反查。** 主控台问本机 Tailscale 守护进程这个地址属于谁，读出 `Node.StableID`、`Node.Key`、`Node.Name` 与 `UserProfile.LoginName`。

任何从 `Node.Hostinfo` 派生的东西都不读。`OS` 与 `Hostname` 是设备自报、控制面从不校验的字段——在实测的那个 tailnet 里，iPhone 和 iPad 都把自己叫作 `localhost`。而 Tailscale 回答不了的是「这个 node 该不该当 worker」：那个 tailnet 上所有设备同属一个 user、没有任何 ACL tag，一部手机满足「同 tailnet、同账号」的程度和一台 worker 完全一样。StableID allowlist 就是为此存在的，配对码的唯一用途是把一个 StableID 一次性写进去。

## whois 缓存

每个入站连接 fork 一次 `tailscale` 子进程，恰恰在代价最高的时刻表现最差：主控台一重启，所有 worker 会同时重连。因此答案按对端地址缓存，同一地址的并发查询共用一次调用。

条目按 `whoisCacheTtlMs` 过期，此外一直保留。tailnet 地址由控制面分配，在一个 node 的生命周期内始终跟着它，所以缓存答案变旧的唯一路径是某个 node 被删除、其地址随后被重新分配——那是运维操作，且被 TTL 封顶。对端发送的任何内容都无法刷新或延长一个条目。以 `E_DEVICE_IDENTITY_CHANGED` 拒绝的注册会立即驱逐该条目，这样运维改完某台设备的 Tailscale 账号后不必干等 TTL。

## 帧层

每个被接纳的 socket 都套进 SDK 的 `JsonRpcLineTransport`，它的构造函数只要一个 `Readable` 和一个 `Writable`。SDK 的 `HarnessClient` **刻意不复用**：它把 spawn、stderr tail、exit code 以及 EOF→SIGTERM→SIGKILL 的 dispose 阶梯全部焊在传输层上，而对端在另一台机器上的 socket 一样都不具备。

由 worker 主动外拨，主控台从不外拨。worker 常在 NAT 后面，而主控台只需要在自己的 Tailscale 地址上监听一个端口——那也正是 `whois` 能回答的地址。

帧层的 error 对象只带一个 JSON-RPC 数字 `code` 和一条 `message`，没有 `data`。因此被拒绝的注册把契约错误码放在 message 里，走固定的 `CODE: detail` 前缀（`registrationErrorMessage`），由 worker 按前缀路由。

## 注册

`adjudicateRegistration` 是那个判定，与 socket 分离，因此不需要一个 socket 就能到达。它调用 Service Definition 的 `decideRegistration`——协议版本、撤销、账号变更、能力申报合法性，然后才是按 allowlist 或按配对码的两条准入分支——并提交该判定蕴含的一切。生命周期迁移一律走 `applyDeviceTransition` 查表，不走本地分支。

被拒绝的未知 node **不留**任何注册表行，所以陌生设备无法靠反复连接让主控台记住自己。会导致隔离的拒绝在写出错误之前就提交该隔离，且只有人工能清除。

在主控台还没察觉旧 socket 已死时又拨进来的 worker，其陈旧连接会先被退役，使生命周期看到的是 `offline → ready`，而不是再次进入 `ready`。同理，加载注册表时会把上一次主控台停止时遗留在 `ready` 或 `draining` 的行拉回 `offline`：一个没有任何连接支撑的持久化状态否则会拒绝每一次重连。

## 注册表文件

文件是 `{ formatVersion, devices[] }`，用 `writeFileAtomic` 以 `0600` 权限写在 `0700` 目录里替换。读者看到的要么是上一份、要么是下一份完整的 allowlist。加载是持久化边界，因此逐项校验而不是强制转型：无法解析的 JSON、另一个 `formatVersion`、缺失的 `devices` 数组，或某一行缺少可用的 `deviceId`、`tsStableID`、`tsUserLogin`、`state`，都会指名该行并 fail loud——退化成空 allowlist 会拒绝掉每一台已入册的设备。

心跳到达时间是例外。`lastSeenAt` 的变化频率远高于其他任何字段，且不参与任何准入判定，因此它只更新在内存里、随下一次状态变更一起提交，而不是每次心跳驱动一次文件写；主控台异常停止时只丢失最后一次 `lastSeenAt`，而设备在下次启动时无论如何都是 offline。

一个主控台拥有一个注册表文件：本 Provider 把整份 allowlist 持在内存里，所以第二个写入者对同一路径只会覆盖，不会合并。

## 选择

`select` 在发出任何报文之前完成裁决，且从不排队、从不改派。拒绝遵循 seam 的契约：`E_NO_CAPABLE_DEVICE`（附完整设备清单）、`E_DEVICE_OFFLINE`（附 `lastSeenAt` 与当前状态）、`E_DEVICE_LACKS_HARNESS`（列出该设备实际拥有的）、`E_DEVICE_UNAVAILABLE`（明确指出需要人工处理、重试无用）、`E_DEVICE_BUSY`（附当前 lease 数与上限）。

某个 lease 上报 `E_HARNESS_MISSING` 的 worker，会立刻被从其 accepted 集合中移除该 harness；只有下一次注册或能力刷新才可能恢复。

## 配置

| 键 | 默认值 | 含义 |
|---|---|---|
| `providerName` | `tailscale` | 在 `ctx.devices` 上的注册名。 |
| `listenAddress` | 必填 | 要绑定的 tailnet 地址。落在 Tailscale 地址段之外时在 load 期被拒。 |
| `listenPort` | 必填 | 在该地址上绑定的端口。 |
| `registryPath` | 必填 | 存放 allowlist 与全部设备记录的注册表文件。 |
| `whoisTransport` | `cli` | `cli` 走 `tailscale whois --json` 子进程；`local-api` 走守护进程 Unix socket 上的 HTTP。 |
| `whoisCommand` | `tailscale` | `cli` 方式使用的可执行文件。 |
| `whoisLocalApiSocket` | — | 守护进程 socket；仅 `local-api` 使用，且该方式下必填。 |
| `whoisTimeoutMs` | `5000` | 单次 whois 查询的上限。 |
| `whoisCacheTtlMs` | `300000` | 一条「地址 → node」答案的缓存时长。 |
| `heartbeatIntervalMs` | `15000` | 要求 worker 心跳之间的间隔。 |
| `missTolerance` | `3` | 判定设备离线前容忍的心跳丢失次数。 |
| `leaseTtlMs` | `1800000` | 主控台的 lease 寿命上限；worker 取它与自身配置中较小的一个。 |
| `enrollmentCodeTtlMs` | `900000` | 已签发配对码的有效期。 |
| `defaultConcurrencyLimit` | `1` | 新入册设备允许的并发 lease 数。 |
| `dispatchableHarnesses` | `[]` | 本主控台允许派发的 harness id；为空表示接受设备申报的全部。 |

```yaml
- id: device-tailscale
  name: '@deepseek-ai/dsh-device-tailscale'
  config:
    listenAddress: 100.107.200.24
    listenPort: 7717
    registryPath: ./.dsh/devices/registry.json
    dispatchableHarnesses: [claude-code, codex]
```

`local-api` 却没有 `whoisLocalApiSocket`，以及 `listenAddress` 不在 tailnet 内，两者都在 load 期失败。后者不是值得留到第一次连接才发现的错误：这个监听只接纳 tailnet 对端，绑到别处等于把端口公开给该网卡可达的一切。

本包没有 default export。否则 Cordis loader 的解包会隐藏具名的 `inject` 元数据，见 [postmortem 0001](../../../docs/postmortem/0001-acp-default-export-drops-inject.md)。

## Model Experience

### 被拒绝的选择

#### 模型看到什么

本包不注册任何工具与提示词，模型只能经由派工 Consumer 通过 `ctx.devices` 到达设备，而该 Consumer 把本 Provider 的拒绝消息原样作为失败的 tool result 转达——例如 `No online device provides harness "claude-code". Known devices: win-box (offline, has: codex)`。文本只出现设备名、状态与 harness id；没有地址、socket 或注册表文件的词汇到达模型。

#### Token 影响

每次被拒的派工产生一条简短失败文本，在压缩之前保留在父上下文中。

#### KV Cache 影响

只追加；拒绝文本跟在可复用的请求前缀之后，不使任何既有条目失效。

## Known Limitations and Deferred Work

- **配对码不跨重启存活** —— 它们只在内存里。这个方向是安全的（再签发一个），但在签发配对码与 worker 首次连接之间重启主控台的运维需要重新签发。
- **丢失的 lease 报为 `failed` 而非 `lost`** —— seam 的 `DeviceLease.ended` 以 `DeviceLeaseEndParams` 结算，其 `outcome` 联合没有 `lost` 成员，尽管主控台的记录词汇里有。lease 执行途中掉线的 worker 以 `failed` + `E_DEVICE_OFFLINE` 结算。
- **状态变更没有在这里落成 session event** —— seam 在 `SessionEventMap` 里定义了 `device/state-changed` 与 `device/capability-retracted`，但设备的连接、超时与 drain 都发生在任何会话之外，而本 Provider 不持有会话。能力回收的**动作**在这里发生；把这两条事件写进日志需要一个持有会话的 Consumer。
- **`resumeLeases` 被接收但被忽略** —— worker 可以上报在主控台失联期间跑完的 lease，但重新投递它们的结果需要 worker 侧 agent，那部分单独落地。
- **每个主控台一个注册表文件** —— 没有共享或多写入者的存储；第二个主控台必须用自己的路径。
- **没有运维入口** —— 显示名、并发覆盖、撤销、清除隔离、签发配对码都以代码形式存在（`issueEnrollmentCode`、注册表的迁移方法），但还没有命令或界面。
