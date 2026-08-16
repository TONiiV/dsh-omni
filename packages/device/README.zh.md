# device/：设备能力家族

[English](README.md) | 中文

本家族让一台主控 harness 把工作派发给同一 Tailscale tailnet 内的 worker 机器。对端的密码学身份直接采信 Tailscale；而「哪些对端属于本部署的 worker」是主控台自己维护的白名单。

| 包 | 职责 | ctx 键 |
|---|---|---|
| [`device/`](device/README.md) | 定义线缆协议、设备记录、生命周期与提供方注册 | `ctx.devices` |

计划中但尚未编写的同级包：主控台侧提供方（tailnet 监听、`tailscale whois` 校验、注册表持久化、一次性配对码），以及 worker 侧 agent（外拨、能力探测、lease 执行）连同一个让设备派工对模型可见的 `ctx.subagents` 提供方。

## 信任模型

tailnet 对端在任何字节抵达主控台之前，就已用自己的私钥完成了 WireGuard 握手，因此协议不再引入 nonce、挑战-应答、mTLS 或 bearer token——那些只是重复隧道已经证明的事。Tailscale **不**回答的问题是：某个节点究竟是 worker，还是运维者的手机。所以主控台维护一份以控制面 `StableID` 为键的白名单——这是唯一在 node key 轮换后仍保持不变、且节点无法自选的标识符。一次性配对码只在首次入册时出现一次。

worker 关于自身的一切自述都单独存放，并在类型上与证据区分开来。自报 hostname 确实毫无价值：同一 tailnet 上的 iPhone 与 iPad 都自报为 `localhost`。
