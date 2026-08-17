# Agent Note：CLI 产品提供方的模型选择与探测

状态：已实现

[English](2026-08-17-cli-product-provider-model-selection-and-probes.md) | 中文

## 问题

`subagent-codex` 与 `subagent-claude-code` 早已能把工作委派给真实的 Codex 和 Claude Code 产品，但部署方无法选择子任务运行哪个模型，无法得知某个安装提供哪些模型，无法在不发起一次委派的前提下区分「未登录的 CLI」与「可用的 CLI」，也始终不知道子任务花掉了多少。两个包的 README 都把这些记在了已知限制里：插件「不安装 Codex、不选择模型、不创建 `CODEX_HOME`、不执行登录，也不探测版本」，而用量「仅保留在产品内部」。于是配置界面无法像对待 LLM 路由那样对待这两个产品——而在 LLM 一侧，`llm.discoverModels` 自 seam 建成起就已全线打通。

看似显而易见的另一条路——把两个 CLI 包装成 `ctx.llm` 适配器，从而复用现有的 LLM 配置路径——行不通：这两个二进制各自运行自己的工具循环，因此适配器要么彻底失去工具调用能力，要么嵌套出第二个 agent，而后者的工作无法从会话日志中重建，违反 **模型可见 ⟺ 有日志**。

## 决策

**这项能力属于 subagent seam，而不是 LLM seam。** 这些产品拥有自己的循环；正因如此它们是 subagent 提供方而非推理路由。`SubagentProvider` 新增两个可选方法 `listModels` 与 `checkConnection`，沿用 `prepareContinuable` 已确立的先例：**方法存在本身即为能力声明**。`SubagentRuntime` 暴露 `listProviderModels()` 与 `checkProviderConnection()`，`packages/host/apiproxy` 将其镜像为 `subagent.discoverModels` 与 `subagent.testProvider`——正是 `llm.discoverModels` 已验证过的 Service Definition → RPC → 客户端路径。

**没有目录是一种答案，无法验证则不是。** 对已注册但不具备该能力的提供方，`listProviderModels` 返回空，因为「该产品不公布目录」是配置界面应渲染为手工输入的正常状态。`checkProviderConnection` 则改为抛出，因为提供检查功能的界面绝不能汇报它从未测量过的健康状态。同理，两个提供方都把「轮次完成却没有输出」判为失败——已安装但未登录的 CLI 正是这种表现。

**两个 RPC 方法都被钉死在 loopback。** 它们比 `llm.discoverModels` 权限更高：它们会让宿主以自身账户启动一个本地产品进程，而每次探测都消耗该账户的 token。掌握这两个方法的匿名局域网调用方，将同时获得一个进程启动原语和一条烧掉运维人员配额的途径。

**Codex 读取真实目录，Claude Code 靠探测得到目录。** `codex app-server` 在本包已经发送的握手下即可应答 `model/list`——不涉及 `experimentalApi` 能力——而 `ThreadStartParams.model` 是有据可查的模型控制项，这一点是对照 `codex app-server generate-json-schema` 确认的，而非推断得来：app-server 会静默接受无法识别的模型 ID，因此「没有报错」并不构成证据。Claude Code 则完全不公布目录，所以它的 `listModels` 会为每个已配置候选项运行一个极简轮次，从 SDK 结果的分模型计费信息中读回解析后的 ID 与容量，只保留账户确实有权使用的那些。于是已配置列表既是候选集合，也是一次刷新开销的上界。

**用量以互不重叠的计数跨越 seam。** `SubagentResult` 新增可选字段 `usage`，`settleRunResult` 新增 `collectUsage`，使被取消或失败的运行仍能汇报其已花费的部分。两个产品在「是否嵌套」上并不一致，而这个差异是实测出来而非假设的：在 0.147.0 上运行的两个真实 Codex 轮次均满足 `totalTokens === inputTokens + outputTokens`，同时 `cachedInputTokens` 是其中一个较大的非零子集，因此 Codex 的缓存读取会被减出去；Anthropic 本就把未命中缓存的输入与缓存读取、缓存写入分开汇报，因此那一侧原样透传。

## 考虑过的替代方案

**把 CLI 包装成 `ctx.llm` 适配器。** 因上文所述的嵌套循环问题而否决。这条路本可白白继承 `llm-retry`、`token-meter` 以及未来任何 base failover 列表，这确实是实打实的损失，但代价是让子任务的工具调用无法从会话日志中重建。

**新建一个 `dsh-harness-cli` 包。** 在读完现有提供方之后否决：它们已经完成了这些工作，而它们自己的已知限制恰好点名了本 Note 所填补的空缺。在它们旁边另起炉灶，只会重复两个包早已拥有的生命周期、拆卸与审批处理逻辑。

**为 subagent 路径复用 `model-discovery-failed`。** 否决，因为该错误码的 details 字段指向一个设置命名空间和一个 endpoint，而产品提供方两者皆无。改为新增两个以提供方为作用域的错误码。

**从各 CLI 自己的配置文件中读取模型。** 因实测结果而否决：在一个可正常工作的安装上，`~/.claude.json` 的 `modelAccessCache` 是空的，而 Codex 一侧也只暴露了寥寥几个不相关的键。两者都是私有格式，随时可能在没有任何通知的情况下失效。

**在这两个包内缓存或限流探测。** 推迟。刷新由运维人员主动触发，而缓存条目的失效取决于 harness 无法观测的账户变更，因而会汇报过期的权限信息。改为在两个 README 的已知限制中记录其开销。

## 后果

部署方现在可以在任一提供方上固定 `model`，提供一个能如实汇报「账户到底能用哪些模型」的 Refresh，以及一个失败结论能区分「产品缺失」与「未登录」的 Test。父会话首次能拿到子任务的 token 用量，且在成功、取消与失败三种情况下均可获得。

这些探测诚实但不免费：Claude Code 每次刷新都会为每个已配置候选项各消耗一个轮次并串行执行，而任一提供方的每次连通性检查都消耗一个轮次。本次改动没有任何缓存，因此轮询式的界面会反复向运维人员计费——把两个方法钉死在 loopback 限制的是「谁能这么做」，而不是「能做多频繁」。

把这些用量接入 `token-meter` 与 OTel 的 `gen_ai.*` 约定，刻意不属于本次改动；用量现在能跨越 seam，这是前置条件。chunk 级吞吐（TTFT、每秒 token 数）若不对两个产品的事件流自行打时间戳，仍然无法取得，不过 Claude Code 的结果消息已经自带按次运行的 `ttft_ms`。
