/**
 * Bridge from the harness tool registry to one MCP server: `tools/list`
 * projects the serving agent's live registry view, and `tools/call` runs the
 * complete `ctx.tools.execute` pipeline for that agent.
 *
 * The bridge holds no copy of the catalog. Every request reads
 * `ctx.tools.schemas(agent)` again, so a tool registered or restricted after
 * the connection opened is answered correctly without a resynchronization
 * protocol.
 *
 * @module
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { CallToolResult, ListToolsResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { CallId } from '@deepseek-ai/dsh-llm'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
// Side-effect type import: declaration-merges `ctx.tools` onto Context.
import type {} from '@deepseek-ai/dsh-tools'

/** Identity this server advertises to the connecting MCP client. */
export interface ServerIdentity {
  /** MCP `Implementation.name` the client sees. */
  serverName: string
  /** MCP `Implementation.version` the client sees. */
  serverVersion: string
}

/**
 * Project one harness content block onto MCP content.
 *
 * `ContentBlock` is merge-extensible, so the switch falls through to a text
 * placeholder rather than an exhaustiveness assertion: a block type added
 * later must degrade to something the external model can read instead of
 * failing the whole call. Non-text blocks carry harness-internal references
 * (an image block names an attachment, not bytes), which do not survive this
 * boundary.
 */
function toMcpContent(block: ContentBlock): CallToolResult['content'][number] {
  if (block.type === 'text') return { type: 'text', text: block.text }
  return { type: 'text', text: `[${block.type} content not representable over MCP]` }
}

/**
 * Build an MCP server that serves one agent's tool view.
 *
 * The returned server is not connected; the caller owns attaching a transport
 * and closing it. `close()` on the returned server also closes its transport.
 *
 * @param ctx - context carrying the tool registry.
 * @param agent - the agent whose registry view and execution scope are served.
 * @param identity - the name and version advertised to the client.
 * @returns the configured, unconnected MCP server.
 */
export function createToolServer(ctx: Context, agent: Agent, identity: ServerIdentity): McpServer {
  const server = new McpServer(
    { name: identity.serverName, version: identity.serverVersion },
    { capabilities: { tools: {} } },
  )

  // The request handlers are installed on the low-level protocol object rather
  // than through `registerTool`: the catalog is the harness registry's, read
  // per request, so there is nothing to mirror into the SDK's own tool table.
  server.server.setRequestHandler(ListToolsRequestSchema, (): ListToolsResult => ({
    tools: ctx.tools.schemas(agent).map((schema): Tool => ({
      name: schema.name,
      description: schema.description,
      // The registry already validated this as a JSON Schema object; the SDK
      // types it as its own narrower object-schema record.
      inputSchema: schema.parameters as Tool['inputSchema'],
    })),
  }))

  server.server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
    const result = await ctx.tools.execute({
      // The JSON-RPC request id is unique within this connection and is what
      // correlates the harness call back to the wire request that made it.
      callId: CallId(`mcp:${identity.serverName}:${String(extra.requestId)}`),
      name: request.params.name,
      arguments: request.params.arguments ?? {},
      agent,
      signal: extra.signal,
    })
    return {
      content: result.content.map(toMcpContent),
      isError: result.isError,
    }
  })

  return server
}
