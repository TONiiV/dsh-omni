# Agent Note: MCP 服务端插件

Status: implemented

[English](2026-08-18-mcp-server-plugin.md) | 中文

## Problem

`packages/mcp/` 此前只有 [`mcp-client`](2026-07-07-mcp-client-plugin.md)：harness 消费外部 MCP 服务器，却不对外提供任何服务。[session harness seam](../../proposed/architecture/2026-08-18-session-harness-seam.md) 需要反方向的能力——被当作 harness 驱动的 CLI 产品运行自己的工具循环，因此部署的 `ctx.tools` 只能以产品所连接的 MCP 服务器形式抵达它。缺少这一环，产品回合就只是装备不同的回合，而不是 dsh 回合。

## Decision

单个包 `@deepseek-ai/dsh-mcp-server`，位于 `packages/mcp/mcp-server/`，与 `mcp-client` 的拓扑对称：不做能力 seam 拆分，使用 `@modelcontextprotocol/sdk` 的服务端半边，而不是手写协议。`createToolServer()` 为单个 agent 构建服务端；两种部署形态各自为它接入传输。

**它服务单个 agent，而该 agent 通过挂载点抵达插件。** `ctx.tools` 按 scope 分层，`ToolRuntime.execute()` 的目录解析与 scope 过滤事件都以 `exec.agent` 为路由键。若服务端列出某个 scope 的工具却在该 scope 之外执行，就会提供自己无法运行的工具，因此被服务对象必须是 `Agent` 而非任意 `ScopeKey`。插件读取 `ctx.agent`——`Agent.ctx` 自带、且由其派生的每个上下文继承的自有属性——并在缺失时于加载期拒绝。因此受支持的挂载点是 `CreateAgentOptions.setup(agentCtx)` 与 `agent.ctx.plugin()`。agent preset 的常驻挂载刻意不在其列：它的注册落在 preset 层，而该层的 key 不是 agent。

**服务调用进入 `ctx.tools.execute()`，与 loop 使用的入口相同。** 从注册表取出 definition 再直接调用其 `execute` 会跳过 `tools/pre-execute`、已注册的 guard、`tools/execute`、`tools/post-execute` 以及内容 finalizer——也就是整个 sandbox、权限与 plan mode 平面。强制执行属于做出该决定的操作，因此桥接本身不做任何决定。

**不做缓存。** `tools/list` 每次请求都投影 `ctx.tools.schemas(agent)`。桥接不声明 `listChanged` 能力，因为声明了能力却不发送通知，比让客户端重新列举更糟。

**两种传输，因为「谁派生了谁」决定哪一种能用。** MCP 的 stdio 意味着客户端派生服务端，因此 stdio 服务的是由 MCP 客户端启动的 dsh 进程——即绑定进程自身 stdin/stdout 的 `mcp-server` 插件。它根本无法服务 harness 回合这个方向：那里是 harness 派生产品，产品是子进程，只能通过 URL 连接 harness。`startToolEndpoint()` 就是这一部署形态，它是 harness 回合的确定答案，而非占位方案。holaOS 是先例：`runtime/harnesses/src/harness-mcp.ts` 正是以 `{ type: "remote", url, headers }` 把自身工具配置给 CLI，理由完全相同。

**HTTP 端点仅绑定回环、端口由操作系统分配，并使用逐监听器的 bearer 令牌。** 它会执行部署的工具，因此「无法从机器外访问」是安全不变量，保持固定而不作为 `Config` 字段。仅有回环并不构成授权——否则任何本地进程都能向会话 POST 工具调用——因此每个监听器在启动时铸造 32 个随机字节，从不持久化，并以常数时间比较 `Authorization` 头。holaOS 传 `headers` 出于同样的理由。`startToolEndpoint()` 返回 `{ url, token }`：provider 写入产品配置所需的全部内容，不多不少。它的生命周期属于调用方 fiber，通过 `ctx.effect` 绑定，因此端点随开启它的回合一起解绕，而不是被某个被遗忘的句柄一直续命。

该端点刻意不使用 `ctx.webServer`。headless 或 CLI 部署不运行产品 Web 服务器，回合级工具端点不得要求它存在——也不应与浏览器客户端所用的同源共享。

服务调用的 `callId` 为 `mcp:<serverName>:<JSON-RPC 请求 id>`，在连接内唯一，并把 harness 调用关联回线上请求。`serverName` 与 `serverVersion` 均为必填配置：产品为该服务端记录的身份是部署事实。

## Alternatives considered

**没有 agent 时服务全局注册层。** 否决。这是更小的改动，也让插件能从普通 `cordis.yml` 加载，但只有在不存在 agent scope 工具时，全局视图与无 agent 的执行 scope 才一致——而那恰恰是 agent preset 产生的组合之外的情形。加载期失败会指出挂载错误，而不是交付一份「列举与调用解析结果不同」的目录。

**从 `ctx.agents.currentInitiator()` 取被服务 agent。** 否决。initiator scope 通过异步驱动链携带 agent；MCP 请求来自没有继承异步链的传输，读到的要么是空，要么更糟——是恰好在驱动的那个 agent。

**用 `scopeOf(ctx)` 解析视图，使 preset 挂载也可用。** 否决。它把被服务身份定型为 `ScopeKey`，而 `execute()` 不接受该类型——列举来自 preset 层，执行却来自全局层。

**拆成 definition／provider／consumer 三包的能力 seam。** 出于与 `mcp-client` 相同的理由否决：目前看不到「以 MCP 提供 dsh 工具」的第二种实现，且约定是不做预防性拆分。

**只做 stdio。** 在消费方明确后否决。它看起来是更小的包，却无法服务该 seam 存在的那个场景，因为那里的父进程是 harness 而不是产品。

**经由 `ctx.webServer` 提供该端点。** 否决。headless 或 CLI 部署不组合产品 Web 服务器，回合级工具端点会因此依赖一个本不必存在的表面；它还会落在浏览器客户端使用的同源上，扩大浏览器可达宿主的暴露面。

**可配置的绑定主机或端口。** 否决。两者都是安全不变量，而 `AGENTS.md` 要求安全不变量保持固定而非可配置。由操作系统分配端口还消除了固定端口在并发回合之间造成的冲突。

**只有回环、不带令牌。** 否决。那恰恰让端点看起来安全，而任何本地进程都能驱动部署的工具；holaOS 发送 `headers` 出于同样的理由。

**返回可关闭句柄，而不是把监听器绑定到调用方 fiber。** 否决。句柄让端口的生命周期取决于有人记得调用它，而 `ctx.effect` 把它绑定到本就随回合结束的 scope 上——同时给了 HMR 测试一个可释放的 fiber。

## Consequences

harness 得以把恰好属于单个 agent 的工具目录交给外部产品，并在恰好该 agent 的策略下执行。代价是两个入口都无法由普通 `cordis.yml` 条目组合——每次挂载都是程序化的、经由 agent 的 setup——因此真实组合覆盖是一个创建 agent scope 的测试，而非测试专用的配置树。

HTTP 监听器以会话模式运行 SDK 的 Streamable HTTP 传输，并采用 JSON 响应。启用会话出于机械原因而非设计考量：省略 `sessionIdGenerator` 时，该版本 SDK 对每个客户端在 `initialize` 之后立即发送的纯通知 POST 返回 500。因此「每个监听器一个传输」意味着「每个监听器一个 MCP 会话」，与「每回合一个产品」相符；第二个并发客户端需要第二个监听器。

有两条限制是固有的，而非推迟。dsh 的策略平面只覆盖跨过该桥的部分：产品自有的原生工具从不进入 harness 流水线，因此依赖 dsh sandbox 的部署不得把该服务端交给它不信任的产品。拥有自有审批协议的产品会独立于 `tools/pre-execute` 对服务调用把关，用户可能被提示两次；代替用户回答产品的审批会静默丢掉两道关卡之一，因此不予采用。

非文本内容跨该边界有损：harness 的 image 块指向一个附件而不携带字节，因此降级为占位符而非 MCP image 内容。

## Testing

`packages/mcp/mcp-server/tests/mcp-server.spec.ts` 用真实 MCP `Client` 通过 SDK 的成对内存传输，对接为一个铸造出的 agent scope 构建的服务端：列举包含全局工具与该 agent scope 的工具、排除另一个 agent 的工具，连接后注册的工具在下一次列举中出现，调用被携带被服务 agent 的 `tools/pre-execute` 监听器观察到，pre-execute 拒绝与未知名称都返回 `isError` 结果而非协议失败，非文本块变为其占位符。生命周期用例覆盖无 agent 时的加载拒绝，以及真实 stdio 传输上的 HMR 路径：激活挂上 stdin 监听器，释放解除它，重新加载的实例重新取得它。真实加载路径守卫与 `mcp-client` 的相同，因为多余的 default export 会让 Loader 的 `unwrapExports` 丢掉 `inject`。

HTTP 用例以真实 MCP `Client` 通过 `StreamableHTTPClientTransport` 携带产品会发送的 bearer 头进行驱动：URL 为回环且端口是操作系统分配的非零值，所服务的列举与调用与该 agent 的视图一致，两个监听器铸造出不同的令牌和不同的端口，缺失令牌、另一个监听器的令牌以及长度不符的凭据都得到 401，非端点路径得到 404，释放归属 fiber 会释放端口——以重新绑定该端口为证——此后旧令牌再也无法抵达任何东西。

不做快照：本包既不参与 harness 的模型请求，也不参与产品用户可见的输出，且没有任何交付组合挂载它。做这件事的 seam 将拥有该覆盖。
