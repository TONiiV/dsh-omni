/**
 * MCP server bridge plugin: serves the tool view of the agent that owns this
 * plugin's context to an external MCP client over stdio, so a product driving
 * the harness can call dsh tools through the same registry pipeline a native
 * call uses.
 *
 * Namespace plugin (named exports, no default export). The plugin MUST be
 * mounted under an agent's scoped context (`CreateAgentOptions.setup`, or
 * `agent.ctx.plugin(...)`): the served catalog and every call it dispatches
 * are that agent's, never a merge across agents. Lifecycle is effect-scoped —
 * disposal closes the server and releases the stdio transport's listeners.
 *
 * Stdio serves a dsh process an MCP client spawned. A product the harness
 * spawned cannot reach the harness that way, so it uses `startToolEndpoint`
 * instead — the loopback HTTP deployment of the same server.
 *
 * @module @deepseek-ai/dsh-mcp-server
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { createToolServer } from './server.ts'
// Side-effect type imports: declaration-merge `ctx.tools` and `ctx.agent` onto Context.
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-agent'

export { createToolServer } from './server.ts'
export type { ServerIdentity } from './server.ts'
export { startToolEndpoint } from './http.ts'
export type { ToolEndpoint } from './http.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'mcp-server'

/** Services required by this plugin. */
export const inject = ['tools', 'agents']

/** Configuration for the MCP server this plugin exposes. */
export interface Config {
  /** MCP `Implementation.name` the connecting client sees. */
  serverName: string
  /** MCP `Implementation.version` the connecting client sees. */
  serverVersion: string
}

export const Config: z<Config> = z.object({
  serverName: z.string().required(),
  serverVersion: z.string().required(),
})

/**
 * Serve the owning agent's tool view over the process's stdin/stdout.
 *
 * Explicitly `async`: Cordis treats a prototype-bearing ordinary function as a
 * constructor, whose returned Promise would not be awaited as startup work.
 * @param ctx - agent-scoped plugin context carrying the tool registry.
 * @param config - the advertised server identity.
 * @returns startup readiness once the transport is listening.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const agent = ctx.agent
  if (agent === undefined) {
    throw new Error(
      'mcp-server: no owning agent — mount this plugin on an agent scope (CreateAgentOptions.setup or agent.ctx.plugin), not on a plain or preset context',
    )
  }

  const server = createToolServer(ctx, agent, config)
  ctx.effect(() => () => void server.close(), 'mcp-server.server')

  await server.connect(new StdioServerTransport())
}
