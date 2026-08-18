# @deepseek-ai/dsh-mcp-server

[English](README.md) | 中文

MCP 服务端桥接：将单个 agent 的 `ctx.tools` 视图提供给外部 [Model Context Protocol](https://modelcontextprotocol.io/) 客户端。它是 [`dsh-mcp-client`](../mcp-client/README.md) 的镜像——客户端让 harness 模型能调用外部工具，而本服务端让外部产品能调用 harness 工具。

同一个服务端，两种部署形态。选哪一种取决于谁派生了谁：

| 部署形态 | 入口 | 适用场景 |
|---|---|---|
| stdio | `mcp-server` 插件 | MCP 客户端派生了本 dsh 进程并拥有其 stdin/stdout |
| 回环 HTTP | `startToolEndpoint()` | harness 派生了产品，因此产品不可能是 stdio 的父进程 |

## 用法——stdio

插件服务于拥有其上下文的那个 agent，因此挂载在 agent scope 上，而不是组合根上：

```ts
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-agent'
import * as mcpServer from '@deepseek-ai/dsh-mcp-server'

declare const ctx: Context
declare const sessionId: SessionId

await ctx.agents.create({
  sessionId,
  setup: agentCtx => void agentCtx.plugin(mcpServer, { serverName: 'dsh', serverVersion: '0.1.0' }),
})
```

`ctx.agent` 提供该 agent。挂载在普通上下文或 preset 上下文时不存在归属 agent，插件在加载时拒绝：没有 agent 的服务端会按全局注册层作答，却在任何 agent scope 之外执行——目录与执行 scope 互相矛盾。

传输使用进程自身的 stdin/stdout，这正是 MCP 客户端连接其派生服务端的方式。因此 stdout 只承载协议帧。

## 用法——回环 HTTP

由 harness 启动的产品是子进程，不可能成为 stdio 的父进程；它改为通过 URL 连接 harness。`startToolEndpoint()` 绑定监听器，并恰好返回 provider 需要写入产品自身 MCP 配置的内容——对 Codex 而言，就是带 `url` 的 `[mcp_servers.NAME]` 表和 `[mcp_servers.NAME.headers]` 子表：

```ts
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { startToolEndpoint } from '@deepseek-ai/dsh-mcp-server'

declare const turnCtx: Context
declare const agent: Agent

const { url, token } = await startToolEndpoint(turnCtx, agent, { serverName: 'dsh', serverVersion: '0.1.0' })
// [mcp_servers.dsh]                  url = "<url>"
// [mcp_servers.dsh.headers]  authorization = "Bearer <token>"
```

监听器绑定 `127.0.0.1`，端口由操作系统分配，且只应答 `/mcp`。主机与令牌均不可配置。该端点会执行部署的工具，因此「无法从机器外访问」必须是不可能，而不只是「没配置成那样」；而仅有回环并不构成授权——否则任何本地进程都能向会话 POST 工具调用。bearer 令牌按监听器由 32 个随机字节铸造，不落盘，并以常数时间比较；缺少令牌、或携带另一个监听器令牌的请求，在检查路径之前就会得到 401。

监听器的生命周期属于调用方 fiber：释放会关闭 MCP 服务端、丢弃活动连接并释放端口，令牌也在同一时刻不再被接受。请把它挂载在拥有该产品运行的回合级上下文上。

## 配置

| 字段 | 必填 | 说明 |
|---|---|---|
| `serverName` | 是 | 客户端看到的 MCP `Implementation.name`；同时是每次服务调用 `callId` 的前缀 |
| `serverVersion` | 是 | 客户端看到的 MCP `Implementation.version` |

两者都必须显式给出，因为产品为该服务端记录的身份是部署事实，而非 harness 常量。`startToolEndpoint()` 的 `identity` 参数接受相同的两个字段。不存在 host、port 或 token 字段：它们是上文的安全不变量，而非配置。

## 公共 API

- `createToolServer(ctx, agent, identity): McpServer` 为单个 agent 的视图构建已配置、未连接的 SDK `McpServer`。上述两种部署形态都基于它，拥有自有传输的调用方自行接入并负责关闭。
- `startToolEndpoint(ctx, agent, identity): Promise<ToolEndpoint>` 启动回环 HTTP 部署并返回 `{ url, token }`——provider 把产品指向它所需的全部内容。释放由调用方 fiber 负责，而非返回的句柄，因此端点随开启它的回合一起解绕。

## 行为

- `tools/list` 在请求时投影 `ctx.tools.schemas(agent)`。不做任何缓存，因此连接建立之后注册、遮蔽或限制的工具会在下一次请求中被正确作答。工具 `listChanged` 刻意不予声明：桥接不发送该通知，客户端不应等待它。
- `tools/call` 以该 agent 调用 `ctx.tools.execute()`，与 agent loop 使用的入口相同。因此每次调用都经过 `tools/pre-execute`、已注册的 guard、`tools/execute`、`tools/post-execute` 以及 definition 自有的内容 finalizer。sandbox、权限和 plan mode 策略的作用与原生调用完全一致，被拒绝的调用以 MCP 错误结果返回，而不是协议失败。
- 每次服务调用的 `callId` 为 `mcp:<serverName>:<JSON-RPC 请求 id>`，在该连接内唯一，并把 harness 调用关联回发起它的线上请求。
- MCP 请求的取消信号即执行信号，因此客户端取消能协作式地抵达工具体。
- 结果内容逐块映射：文本块原样透传，其余块类型一律变为 `[<type> content not representable over MCP]`。
- 释放会关闭服务端，从而关闭其传输并释放 stdin 监听器或回环端口；重新加载的实例可重新取得它们。
- HTTP 部署以会话模式运行 Streamable HTTP 传输，并采用 JSON 响应。启用会话是因为该版本 SDK 在关闭会话时，会对每个客户端在 `initialize` 之后发送的纯通知 POST 返回 500；JSON 响应已经够用，因为服务端不发布任何通告，也不主动发起任何消息。

## 消费的服务

| 服务 | 用途 |
|---|---|
| `ctx.tools` | 投影所服务的目录并执行每次服务调用 |
| `ctx.agents` | 提供标识归属 agent 的 `ctx.agent` 访问器 |

## Model Experience

### 所服务的工具目录

#### What the model sees

不会有任何内容抵达 harness 自身的模型。已连接 MCP 客户端的模型会看到每个对被服务 agent 可见的工具各一条目，原样携带 harness 工具的名称、描述与参数 JSON Schema——即部署所组合工具在 [docs/tool-catalog.md](../../../docs/tool-catalog.md) 中的目录化 schema，外加该 agent 的 scope 内追加项。

#### Token effect

对 harness 请求零直接影响。外部模型在其自身的每次请求中为所服务的目录付费，因此开销随被服务 agent 可见的工具数量变化。

#### KV Cache effect

与 harness 请求无关，本包从不组装这些请求。只要 agent 的可见工具集不变，所服务的列表对外部模型即保持前缀稳定；连接期间的注册或限制会改变下一次 `tools/list` 的作答，并可能使该模型的复用失效。

### 所服务的工具结果

#### What the model sees

不会有任何内容直接抵达 harness 自身的模型。外部模型看到的内容与原生调用产生的渲染内容相同，只是非文本块被替换为 `[<type> content not representable over MCP]` 占位符。被拒绝或失败的调用以携带 harness 自身失败文本、并置 `isError` 的 MCP 结果抵达。

#### Token effect

对 harness 请求零直接影响。执行一次服务调用仍会追加常规的 `tool/call` 与 `tool/result` 会话事件，因此这些工作通过会话日志而非本包进入 harness 上下文。

#### KV Cache effect

与 harness 请求无关。服务调用产生的会话事件由注册表和 loop 追加，其前缀行为由它们自己负责。

## Known Limitations and Deferred Work

- **只服务工具** —— Resources、Prompts 和 Completions 在 harness 中没有来源，因此不予声明。
- **非文本结果有损** —— image 块指向一个附件而不携带字节，因此降级为占位符而非 MCP image 内容；跨该边界解析附件的能力被推迟。
- **没有 `tools/list_changed` 通知** —— 为长期会话建立连接并缓存目录的客户端，在下次列举之前不会得知后来的注册。
- **dsh 策略只覆盖跨过该桥的部分** —— 驱动 harness 的产品同时运行自己的原生工具，它们从不进入 harness 流水线。依赖 dsh sandbox 的部署不得把该服务端交给它不信任的产品。
- **每个 HTTP 监听器只有一个 MCP 会话** —— 监听器只拥有一个传输，因此只服务该回合启动的那一个产品。第二个并发客户端需要第二个监听器。
- **产品同样发起询问时会被二次把关** —— 产品自有的审批协议与 `tools/pre-execute` 相互独立，因此用户可能被两者各提示一次。刻意不代替用户回答产品的审批来抑制第二次提示。
