# Agent Note: MCP server plugin

Status: implemented

English | [中文](2026-08-18-mcp-server-plugin.zh.md)

## Problem

`packages/mcp/` held only [`mcp-client`](2026-07-07-mcp-client-plugin.md): the harness consumed external MCP servers and served nothing. The [session harness seam](../../proposed/architecture/2026-08-18-session-harness-seam.md) needs the reverse direction — a CLI product driven as a harness runs its own tool loop, so the deployment's `ctx.tools` can only reach it as an MCP server the product connects to. Without that, a product turn is a differently-equipped turn rather than a dsh turn.

## Decision

A single package `@deepseek-ai/dsh-mcp-server` at `packages/mcp/mcp-server/`, mirroring `mcp-client`'s topology: no capability-seam split, and `@modelcontextprotocol/sdk`'s server half rather than a hand-rolled protocol. `createToolServer()` builds one agent's server; two deployments attach transports to it.

**It serves one agent, and the agent reaches it through the mount site.** `ctx.tools` is scope-layered, and `ToolRuntime.execute()` routes both catalog resolution and scoped listeners off `exec.agent`. A server that listed a scope's tools but executed without that scope would offer tools it cannot run, so the served agent must be an `Agent`, not any `ScopeKey`. The plugin reads `ctx.agent` — the own property `Agent.ctx` carries and every context derived from it inherits — and rejects at load when there is none. The supported mount sites are therefore `CreateAgentOptions.setup(agentCtx)` and `agent.ctx.plugin()`. An agent preset's standing mount is deliberately not one: its registrations land in the preset's layer, whose key is not an agent.

**A served call enters `ctx.tools.execute()`, the same entry the loop uses.** Reading definitions out of the registry and invoking `execute` on them would skip `tools/pre-execute`, registered guards, `tools/execute`, `tools/post-execute`, and the content finalizer — the whole sandbox, permission, and plan-mode plane. Enforcement lives in the operation that makes the decision, so the bridge makes no decision of its own.

**Nothing is cached.** `tools/list` projects `ctx.tools.schemas(agent)` per request. The bridge advertises no `listChanged` capability, because sending no notification while claiming the capability is worse than a client that lists again.

**Two transports, because who spawned whom decides which one can work.** MCP stdio means the client spawns the server, so stdio serves a dsh process an MCP client started — the `mcp-server` plugin, bound to the process's own stdin/stdout. It cannot serve the harness-turn direction at all: there the harness spawns the product, so the product is the child and can only reach the harness by URL. `startToolEndpoint()` is that deployment, and it is the answer for a harness turn rather than a placeholder for one. holaOS is the prior art: `runtime/harnesses/src/harness-mcp.ts` configures its own tools for the CLI as `{ type: "remote", url, headers }`, for exactly this reason.

**The HTTP endpoint is loopback-only on an OS-assigned port, with a per-listener bearer token.** It executes the deployment's tools, so being unreachable off the machine is a security invariant and stays fixed rather than becoming a `Config` field. Loopback is not authorization on its own — any local process could otherwise POST tool calls into the session — so each listener mints 32 random bytes at start, never persists them, and compares the `Authorization` header in constant time. holaOS passes `headers` for the same reason. `startToolEndpoint()` returns `{ url, token }`: the whole of what a provider writes into the product's config and nothing more. Its lifetime is the calling fiber's, through `ctx.effect`, so the endpoint unwinds with the turn that opened it instead of being kept alive by a handle someone forgot.

The endpoint deliberately does not use `ctx.webServer`. A headless or CLI deployment runs no product web server, and a turn-scoped tool endpoint must not require one to exist — nor share the origin the browser client talks to.

The served `callId` is `mcp:<serverName>:<JSON-RPC request id>`, which is unique within a connection and correlates a harness call back to the wire request. `serverName` and `serverVersion` are both required config: the identity a product records for this server is a deployment fact.

## Alternatives considered

**Serve the global registry layer when mounted without an agent.** Rejected. It is the smaller change and it keeps the plugin loadable from an ordinary `cordis.yml`, but the global view and an agentless execution scope agree only when no agent-scoped tool exists — exactly the composition an agent preset produces. Failing at load names the mount mistake instead of shipping a catalog whose calls resolve differently from its listing.

**Take the served agent from `ctx.agents.currentInitiator()`.** Rejected. The initiator scope carries an agent through asynchronous driver work; an MCP request arrives on a transport with no inherited async chain, so it would read as absent or, worse, as whatever agent happened to be driving.

**Resolve the view from `scopeOf(ctx)` so a preset mount also works.** Rejected. It types the served identity as `ScopeKey`, which `execute()` cannot accept — the listing would come from the preset layer and the execution from the global one.

**A capability seam split into definition, provider, and consumer packages.** Rejected for the same reason `mcp-client` rejected it: there is no second implementation of "serve dsh's tools over MCP" in view, and the convention is not to split preemptively.

**Stdio alone.** Rejected once the consumer was clear. It reads as the smaller package, but it cannot serve the case the seam exists for, because the harness — not the product — is the parent there.

**Serving the endpoint through `ctx.webServer`.** Rejected. A headless or CLI deployment composes no product web server, so a turn-scoped tool endpoint would acquire a dependency on a surface that need not exist; it would also sit on the origin the browser client uses, widening what a browser-reachable host exposes.

**A configurable bind host or port.** Rejected. Both are the security invariant, and `AGENTS.md` keeps those fixed rather than configurable. An OS-assigned port also removes the collision a fixed one would create between concurrent turns.

**Loopback without a token.** Rejected. It is what makes the endpoint look safe while any local process can drive the deployment's tools; holaOS sends `headers` for the same reason.

**Returning a closable handle instead of binding the listener to the caller's fiber.** Rejected. A handle makes the port's lifetime depend on someone remembering to call it, while `ctx.effect` ties it to the scope that already ends with the turn — and gives the HMR test a fiber to dispose.

## Consequences

The harness can hand a foreign product a tool catalog that is exactly one agent's, executed under exactly that agent's policy. The cost is that neither entry can be composed from an ordinary `cordis.yml` row — every mount is programmatic, through an agent's setup — so real-composition coverage is a test that creates the agent scope rather than a test-only config tree.

The HTTP listener runs the SDK's Streamable HTTP transport in session mode with JSON responses. Sessions are on for a mechanical reason, not a design one: this SDK version answers the notification-only POST every client sends right after `initialize` with 500 when `sessionIdGenerator` is omitted. One transport per listener therefore means one MCP session per listener, which fits one product per turn; a second concurrent client needs a second listener.

Two limits are inherent rather than deferred. dsh's policy plane covers only what crosses this bridge: a product's own native tools never enter the harness pipeline, so a deployment relying on the dsh sandbox must not offer this server to a product it does not trust. And a product with its own approval protocol gates a served call independently of `tools/pre-execute`, so a user may be prompted twice; answering the product's approval on the user's behalf would silently drop one of the two gates and is not done.

Non-text content is lossy across the boundary: a harness image block names an attachment rather than carrying bytes, so it degrades to a placeholder instead of MCP image content.

## Testing

`packages/mcp/mcp-server/tests/mcp-server.spec.ts` drives a real MCP `Client` over the SDK's linked in-memory transports against a server built for a minted agent scope: the listing carries global and agent-scoped tools and excludes another agent's, a tool registered after connect appears on the next listing, a call is observed by a `tools/pre-execute` listener with the serving agent attached, a pre-execute denial and an unknown name both return `isError` results rather than protocol failures, and a non-text block becomes its placeholder. The lifecycle suite covers the agentless load rejection and the HMR path over the real stdio transport: activation attaches the stdin listener, disposal releases it, and a reloaded instance reclaims it. The real-load-path guard mirrors `mcp-client`'s, because a stray default export would drop `inject` through the Loader's `unwrapExports`.

The HTTP suite drives a real MCP `Client` over `StreamableHTTPClientTransport` with the bearer header a product would send: the URL is loopback on a nonzero OS-assigned port, the served listing and call match the agent's view, two listeners mint different tokens and different ports, a missing token and another listener's token and a wrong-length credential all get 401, a non-endpoint path gets 404, and disposing the owning fiber frees the port — proven by rebinding it — after which the old token no longer reaches anything.

No snapshot: the package contributes nothing to a harness model request or to product-user-visible output, and no shipped composition mounts it. The seam that does will own that coverage.
