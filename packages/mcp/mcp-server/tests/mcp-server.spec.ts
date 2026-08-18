/**
 * Behavior of the MCP server bridge: what an external MCP client sees of one
 * agent's tool view, and that a call it makes travels the same registry
 * pipeline a native call does.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { Context } from '@deepseek-ai/cordis'
import { createServer } from 'node:http'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { CallToolResult, ListToolsResult } from '@modelcontextprotocol/sdk/types.js'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolEndpoint } from '@deepseek-ai/dsh-mcp-server'
import * as mcpServer from '@deepseek-ai/dsh-mcp-server'
import { apply, Config as ConfigSchema, createToolServer, inject, name, startToolEndpoint } from '@deepseek-ai/dsh-mcp-server/src/index.ts'

const identity = { serverName: 'dsh', serverVersion: '0.0.0-test' }

/** One agent-scoped world: the registry, an Agent-like scope key, and its `Agent.ctx` equivalent. */
interface AgentWorld {
  ctx: Context
  agent: Agent
  agentCtx: Context
}

/**
 * Mount the registry and mint an agent scope the way the loop does: a scope
 * whose key IS the agent, plus the `ctx.agent` own property `Agent.ctx` carries.
 */
async function mountAgent(id = 'a1'): Promise<AgentWorld> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  const agent = { id: id as SessionId } as Agent
  let scopeCtx!: Context
  await ctx.plugin(Object.assign(
    (inner: Context) => { scopeCtx = createScope(inner, agent).ctx },
    { inject: ['tools', 'systemPrompt', 'agents'] },
  ))
  return { ctx, agent, agentCtx: scopeCtx.extend({ agent }) }
}

function tool(toolName: string, reply = `ran:${toolName}`): ToolDefinition {
  return {
    name: toolName,
    description: `tool ${toolName}`,
    parameters: { type: 'object', properties: { q: { type: 'string' } } },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value as string }],
    },
    execute: (): Promise<string> => Promise.resolve(reply),
  }
}

/** Connect a real MCP client to a server serving `agent`'s view. */
async function connect(world: AgentWorld): Promise<{ client: Client; close: () => Promise<void> }> {
  const server = createToolServer(world.ctx, world.agent, identity)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test-client', version: '0.0.0' })
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  return { client, close: () => server.close() }
}

describe('dsh-mcp-server real-load-path guard', () => {
  it('has no default export and keeps name/inject/Config through unwrapExports', () => {
    expect('default' in mcpServer).toBe(false)

    const loader = Object.create(Loader.prototype) as Loader
    const unwrapped = loader.unwrapExports(mcpServer) as Record<string, unknown>
    expect(unwrapped).toBe(mcpServer)
    expect(unwrapped.name).toBe('mcp-server')
    expect(unwrapped.inject).toEqual(['tools', 'agents'])
    expect(typeof unwrapped.apply).toBe('function')
    expect(unwrapped.Config).toBeDefined()
  })

  it('requires both identity fields', () => {
    expect(() => ConfigSchema({ serverName: 'dsh', serverVersion: '1' })).not.toThrow()
    expect(() => ConfigSchema({ serverVersion: '1' } as never)).toThrow()
    expect(() => ConfigSchema({ serverName: 'dsh' } as never)).toThrow()
  })
})

describe('tools/list serves the owning agent view', () => {
  it('lists global and agent-scoped tools, live at request time', async () => {
    const world = await mountAgent()
    world.ctx.tools.register(tool('global_tool'))
    world.agentCtx.tools.register(tool('agent_tool'))
    const { client, close } = await connect(world)

    const first: ListToolsResult = await client.listTools()
    expect(first.tools.map(entry => entry.name).sort()).toEqual(['agent_tool', 'global_tool'])
    expect(first.tools.find(entry => entry.name === 'agent_tool')?.inputSchema)
      .toEqual({ type: 'object', properties: { q: { type: 'string' } } })

    // The catalog is read per request, not snapshotted at connect.
    world.agentCtx.tools.register(tool('late_tool'))
    const second: ListToolsResult = await client.listTools()
    expect(second.tools.map(entry => entry.name)).toContain('late_tool')

    await close()
  })

  it('excludes another agent\'s scoped tools', async () => {
    const world = await mountAgent()
    const other = { id: 'a2' as SessionId } as Agent
    let otherCtx!: Context
    await world.ctx.plugin(Object.assign(
      (inner: Context) => { otherCtx = createScope(inner, other).ctx },
      { inject: ['tools', 'systemPrompt', 'agents'] },
    ))
    otherCtx.tools.register(tool('other_tool'))
    world.agentCtx.tools.register(tool('agent_tool'))

    const { client, close } = await connect(world)
    const listed: ListToolsResult = await client.listTools()
    expect(listed.tools.map(entry => entry.name)).toEqual(['agent_tool'])
    await close()
  })
})

describe('tools/call runs the harness pipeline', () => {
  it('dispatches through tools/pre-execute and returns the rendered content', async () => {
    const world = await mountAgent()
    world.agentCtx.tools.register(tool('agent_tool'))
    const observed = vi.fn()
    world.ctx.on('tools/pre-execute', (exec, next) => {
      observed(exec.name, exec.agent?.id, exec.arguments)
      return next()
    })

    const { client, close } = await connect(world)
    const result = await client.callTool({ name: 'agent_tool', arguments: { q: 'x' } }) as CallToolResult
    expect(observed).toHaveBeenCalledWith('agent_tool', 'a1', { q: 'x' })
    expect(result.content).toEqual([{ type: 'text', text: 'ran:agent_tool' }])
    expect(result.isError).toBe(false)
    await close()
  })

  it('reports a pre-execute denial as an MCP error result', async () => {
    const world = await mountAgent()
    world.agentCtx.tools.register(tool('agent_tool'))
    world.ctx.on('tools/pre-execute', () => Promise.resolve({ kind: 'deny' as const, reason: 'blocked by policy' }))

    const { client, close } = await connect(world)
    const result = await client.callTool({ name: 'agent_tool' }) as CallToolResult
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('blocked by policy')
    await close()
  })

  it('reports an unknown tool as an error result rather than a protocol failure', async () => {
    const world = await mountAgent()
    const { client, close } = await connect(world)
    const result = await client.callTool({ name: 'nope' }) as CallToolResult
    expect(result.isError).toBe(true)
    await close()
  })

  it('replaces a non-text content block with a readable placeholder', async () => {
    const world = await mountAgent()
    world.agentCtx.tools.register({
      ...tool('imaging'),
      output: {
        schema: { type: 'string' },
        render: () => [{ type: 'reasoning', text: 'internal' }],
      },
    })
    const { client, close } = await connect(world)
    const result = await client.callTool({ name: 'imaging' }) as CallToolResult
    expect(result.content).toEqual([{ type: 'text', text: '[reasoning content not representable over MCP]' }])
    await close()
  })
})

describe('plugin lifecycle', () => {
  const baseline = process.stdin.listenerCount('data')

  afterEach(() => {
    expect(process.stdin.listenerCount('data')).toBe(baseline)
  })

  it('refuses to serve without an owning agent', async () => {
    const world = await mountAgent()
    await expect(world.ctx.plugin({ name, inject, apply }, identity))
      .rejects.toThrow('mcp-server: no owning agent')
  })

  it('serves over process stdio and releases the transport when the fiber disposes', async () => {
    const world = await mountAgent()
    const fiber = world.agentCtx.plugin({ name, inject, apply }, identity)
    await fiber
    expect(process.stdin.listenerCount('data')).toBe(baseline + 1)

    await fiber.dispose()
    expect(process.stdin.listenerCount('data')).toBe(baseline)

    // HMR hot-swap: a fresh instance reclaims the transport the old one freed.
    const reloaded = world.agentCtx.plugin({ name, inject, apply }, identity)
    await reloaded
    expect(process.stdin.listenerCount('data')).toBe(baseline + 1)
    await reloaded.dispose()
  })
})

describe('loopback HTTP endpoint', () => {
  /** Mount the endpoint on its own fiber so a test can dispose exactly it. */
  async function startEndpoint(world: AgentWorld): Promise<{ endpoint: ToolEndpoint; fiber: ReturnType<Context['plugin']> }> {
    let endpoint!: ToolEndpoint
    const fiber = world.agentCtx.plugin(Object.assign(
      async (inner: Context) => { endpoint = await startToolEndpoint(inner, world.agent, identity) },
      { inject: ['tools'] },
    ))
    await fiber
    return { endpoint, fiber }
  }

  /** A real MCP client over Streamable HTTP, carrying the bearer header a product would send. */
  async function connectHttp(endpoint: ToolEndpoint, token = endpoint.token): Promise<Client> {
    const client = new Client({ name: 'test-client', version: '0.0.0' })
    await client.connect(new StreamableHTTPClientTransport(
      new URL(endpoint.url),
      { requestInit: { headers: { authorization: `Bearer ${token}` } } },
    ) as never)
    return client
  }

  it('binds loopback on an OS-assigned port and serves the agent view to an authorized client', async () => {
    const world = await mountAgent()
    world.agentCtx.tools.register(tool('agent_tool'))
    const { endpoint, fiber } = await startEndpoint(world)

    const url = new URL(endpoint.url)
    expect(url.hostname).toBe('127.0.0.1')
    expect(url.pathname).toBe('/mcp')
    expect(Number(url.port)).toBeGreaterThan(0)
    expect(endpoint.token).not.toBe('')

    const client = await connectHttp(endpoint)
    const listed: ListToolsResult = await client.listTools()
    expect(listed.tools.map(entry => entry.name)).toEqual(['agent_tool'])
    const result = await client.callTool({ name: 'agent_tool' }) as CallToolResult
    expect(result.content).toEqual([{ type: 'text', text: 'ran:agent_tool' }])
    await client.close()
    await fiber.dispose()
  })

  it('mints a distinct token per listener and rejects a missing or wrong one', async () => {
    const world = await mountAgent()
    const first = await startEndpoint(world)
    const second = await startEndpoint(world)
    expect(first.endpoint.token).not.toBe(second.endpoint.token)
    expect(first.endpoint.url).not.toBe(second.endpoint.url)

    expect((await fetch(first.endpoint.url, { method: 'POST' })).status).toBe(401)
    expect((await fetch(first.endpoint.url, {
      method: 'POST',
      headers: { authorization: `Bearer ${second.endpoint.token}` },
    })).status).toBe(401)
    // A wrong-length credential must not reach timingSafeEqual's length throw.
    expect((await fetch(first.endpoint.url, { method: 'POST', headers: { authorization: 'Bearer x' } })).status).toBe(401)

    await first.fiber.dispose()
    await second.fiber.dispose()
  })

  it('answers only the endpoint path', async () => {
    const world = await mountAgent()
    const { endpoint, fiber } = await startEndpoint(world)
    const other = new URL('/other', endpoint.url)
    const response = await fetch(other, {
      method: 'POST',
      headers: { authorization: `Bearer ${endpoint.token}` },
    })
    expect(response.status).toBe(404)
    await fiber.dispose()
  })

  it('releases the port when the owning fiber disposes', async () => {
    const world = await mountAgent()
    const { endpoint, fiber } = await startEndpoint(world)
    const port = Number(new URL(endpoint.url).port)
    const client = await connectHttp(endpoint)
    await client.listTools()

    await fiber.dispose()

    // The port is free again: rebinding it is the observable proof, and the
    // old token is gone with the socket.
    const probe = createServer()
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject)
      probe.listen(port, '127.0.0.1', resolve)
    })
    await new Promise<void>((resolve) => { probe.close(() => { resolve() }) })
    await expect(fetch(endpoint.url, {
      method: 'POST',
      headers: { authorization: `Bearer ${endpoint.token}` },
    })).rejects.toThrow()
  })
})
