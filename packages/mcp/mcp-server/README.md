# @deepseek-ai/dsh-mcp-server

English | [中文](README.zh.md)

MCP server bridge: serves one agent's `ctx.tools` view to an external [Model Context Protocol](https://modelcontextprotocol.io/) client. It is the mirror of [`dsh-mcp-client`](../mcp-client/README.md) — where the client makes foreign tools callable by the harness model, this server makes harness tools callable by a foreign product.

One server, two deployments. Which one applies follows from who spawned whom:

| Deployment | Entry | Use when |
|---|---|---|
| stdio | the `mcp-server` plugin | an MCP client spawned this dsh process and owns its stdin/stdout |
| loopback HTTP | `startToolEndpoint()` | the harness spawned the product, so the product cannot be the stdio parent |

## Usage — stdio

The plugin serves the agent that owns its context, so it is mounted on an agent scope rather than on the composition root:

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

`ctx.agent` supplies that agent. Mounted on a plain or preset context there is no owning agent and the plugin rejects at load, because a server with no agent would answer from the global registry layer while executing outside any agent's scope — a catalog and an execution scope that disagree.

The transport is the process's own stdin/stdout, which is how an MCP client reaches a server it spawned. Stdout therefore carries protocol frames only.

## Usage — loopback HTTP

A product the harness started is the child, so it cannot be the stdio parent; it reaches the harness by URL instead. `startToolEndpoint()` binds a listener and hands back exactly what a provider writes into the product's own MCP configuration — for Codex, a `[mcp_servers.NAME]` table with `url` and a `[mcp_servers.NAME.headers]` sub-table:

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

The listener binds `127.0.0.1` on an OS-assigned port and answers `/mcp` only. Neither the host nor the token is configurable. This endpoint executes the deployment's tools, so reaching it off the machine must be impossible rather than merely unconfigured, and loopback by itself authorizes nothing — any local process could otherwise POST tool calls into the session. The bearer token is minted per listener from 32 random bytes, never written to disk, and compared in constant time; a request without it, or with another listener's, gets 401 before the path is even considered.

The listener's lifetime is the calling fiber's: disposal closes the MCP server, drops live connections, and releases the port, which is also the moment the token stops being accepted. Mount it on the turn-scoped context that owns the product run.

## Config

| Field | Required | Description |
|---|---|---|
| `serverName` | yes | MCP `Implementation.name` the client sees; also the prefix of the `callId` each served call carries |
| `serverVersion` | yes | MCP `Implementation.version` the client sees |

Both are explicit because the identity a product records for this server is a deployment fact, not a harness constant. `startToolEndpoint()` takes the same two fields as its `identity` argument. There is no host, port, or token field: those are the security invariants below, not configuration.

## Public API

- `createToolServer(ctx, agent, identity): McpServer` builds the configured, unconnected SDK `McpServer` for one agent's view. Both deployments below are built on it, and a caller with a transport of its own attaches one itself and owns closing it.
- `startToolEndpoint(ctx, agent, identity): Promise<ToolEndpoint>` starts the loopback HTTP deployment and returns `{ url, token }` — the whole of what a provider needs to point a product at it. Disposal is the calling fiber's, not a returned handle's, so the endpoint unwinds with the turn that opened it.

## Behavior

- `tools/list` projects `ctx.tools.schemas(agent)` at request time. Nothing is cached, so a tool registered, shadowed, or restricted after the connection opened is answered correctly on the next request. Tool `listChanged` is deliberately not advertised: the bridge sends no notification, so a client must not wait for one.
- `tools/call` runs `ctx.tools.execute()` with that agent, which is the same entry the agent loop uses. Every call therefore passes `tools/pre-execute`, registered guards, `tools/execute`, `tools/post-execute`, and the definition-owned content finalizer. Sandbox, permission, and plan-mode policy apply exactly as they do to a native call, and a denial returns as an MCP error result rather than a protocol failure.
- Each served call's `callId` is `mcp:<serverName>:<JSON-RPC request id>`, unique within the connection and correlating the harness call back to the wire request.
- The MCP request's cancellation signal is the execution signal, so a client cancellation reaches the tool body cooperatively.
- Result content maps block by block: a text block passes through, and every other block type becomes `[<type> content not representable over MCP]`.
- Disposal closes the server, which closes its transport and releases the stdin listeners or the loopback port; a reloaded instance reclaims them.
- The HTTP deployment runs the Streamable HTTP transport in session mode with JSON responses. Sessions are on because this SDK version answers the notification-only POST every client sends after `initialize` with 500 when they are off; JSON responses are enough because the server announces nothing and initiates nothing.

## Services consumed

| Service | Usage |
|---|---|
| `ctx.tools` | Project the served catalog and execute each served call |
| `ctx.agents` | Provides the `ctx.agent` accessor that identifies the owning agent |

## Model Experience

### The served tool catalog

#### What the model sees

Nothing reaches the harness's own model. The connected MCP client's model sees one entry per tool visible to the served agent, carrying the harness tool's name, description, and parameter JSON Schema unchanged — the catalogued schemas in [docs/tool-catalog.md](../../../docs/tool-catalog.md) for the tools the deployment composed, plus that agent's scoped additions.

#### Token effect

Zero direct effect on harness requests. The foreign model pays for the served catalog on each of its own requests, so the cost tracks how many tools the served agent can see.

#### KV Cache effect

Independent of harness requests, which this package never assembles. The served list is prefix-stable for the foreign model while the agent's visible tool set is unchanged; a registration or restriction during the connection changes the next `tools/list` answer and may invalidate that model's reuse.

### Served tool results

#### What the model sees

Nothing reaches the harness's own model directly. The foreign model sees the same rendered content a native call would produce, except that non-text blocks are replaced by a `[<type> content not representable over MCP]` placeholder. A denied or failed call arrives as an MCP result carrying the harness's own failure text with `isError` set.

#### Token effect

Zero direct effect on harness requests. Executing a served call still appends the ordinary `tool/call` and `tool/result` session events, so the work enters harness context through the session log rather than through this package.

#### KV Cache effect

Independent of harness requests. The session events a served call produces are appended by the registry and the loop, which own their own prefix behavior.

## Known Limitations and Deferred Work

- **Only tools are served** — Resources, Prompts, and Completions have no harness source and are not advertised.
- **Non-text results are lossy** — an image block names an attachment rather than carrying bytes, so it degrades to a placeholder instead of MCP image content; resolving attachments across this boundary is deferred.
- **No `tools/list_changed` notification** — a client that connects for a long-lived session and caches the catalog will not learn about a later registration until it lists again.
- **dsh policy covers only what crosses this bridge** — a product driving the harness also runs its own native tools, which never enter the harness pipeline. A deployment relying on dsh's sandbox must not hand this server to a product it does not trust.
- **One MCP session per HTTP listener** — the listener owns a single transport, so it serves the one product the turn started. A second concurrent client needs a second listener.
- **A served call is gated twice when the product also asks** — the product's own approval protocol and `tools/pre-execute` are independent, so a user may be prompted by both. Answering the product's approval on the user's behalf to suppress the second prompt is deliberately not done.
