/**
 * Loopback HTTP deployment of the tool server: a `node:http` listener whose
 * single endpoint speaks MCP Streamable HTTP, so a product the harness spawned
 * can reach the harness's own tools. Stdio cannot serve that direction — the
 * MCP client is the stdio parent, and here the harness is.
 *
 * The listener is not a general web surface. It binds loopback on an
 * OS-assigned port and answers one path, and every request must carry the
 * per-listener bearer token minted at start. Neither the host nor the token is
 * configurable: loopback and per-listener authorization are what keep an
 * endpoint that executes the deployment's tools out of reach of the network
 * and of unrelated local processes.
 *
 * @module
 */

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createToolServer } from './server.ts'
import type { ServerIdentity } from './server.ts'

/** Security invariant, not a tunable: the endpoint executes the deployment's tools. */
const LOOPBACK_HOST = '127.0.0.1'

/** The only path the listener answers. */
const ENDPOINT_PATH = '/mcp'

/** Bytes of entropy in the per-listener bearer token. */
const TOKEN_BYTES = 32

/** Everything a provider needs to point a product's MCP configuration at this listener, and nothing else. */
export interface ToolEndpoint {
  /** Absolute loopback URL of the MCP endpoint. */
  url: string
  /** Bearer token this listener requires; minted per listener and never persisted. */
  token: string
}

/**
 * Constant-time `Authorization` check.
 *
 * Length is compared first because `timingSafeEqual` rejects unequal lengths;
 * a token's length is fixed and public, so that comparison leaks nothing.
 */
function authorized(header: string | undefined, expected: Buffer): boolean {
  if (header === undefined) return false
  const offered = Buffer.from(header)
  return offered.length === expected.length && timingSafeEqual(offered, expected)
}

/**
 * Start a loopback MCP endpoint serving one agent's tool view.
 *
 * The listener's lifetime is the calling fiber's: disposal closes the MCP
 * server, drops every live connection, and releases the port, so the token
 * stops being accepted at the same moment the socket goes away.
 *
 * @param ctx - agent-scoped context carrying the tool registry; its fiber owns the listener.
 * @param agent - the agent whose registry view and execution scope are served.
 * @param identity - the name and version advertised to the client.
 * @returns the endpoint URL and the bearer token a provider writes into the product's configuration.
 */
export async function startToolEndpoint(ctx: Context, agent: Agent, identity: ServerIdentity): Promise<ToolEndpoint> {
  const token = randomBytes(TOKEN_BYTES).toString('base64url')
  const expected = Buffer.from(`Bearer ${token}`)
  const server = createToolServer(ctx, agent, identity)
  // Session mode, one session per listener: this SDK version answers a
  // notification-only POST — which every client sends right after
  // `initialize` — with 500 unless sessions are enabled. `enableJsonResponse`
  // keeps every exchange a plain request/response, since the served catalog
  // announces no changes and the server initiates nothing.
  const transport = new StreamableHTTPServerTransport({
    enableJsonResponse: true,
    sessionIdGenerator: () => randomUUID(),
  })

  const listener = createServer((request: IncomingMessage, response: ServerResponse) => {
    void respond(request, response)
  })

  async function respond(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!authorized(request.headers.authorization, expected)) {
      response.writeHead(401).end()
      return
    }
    // `String` covers the type's absent case: a request carrying no path is
    // not this endpoint either, and takes the same 404.
    if (new URL(String(request.url), `http://${LOOPBACK_HOST}`).pathname !== ENDPOINT_PATH) {
      response.writeHead(404).end()
      return
    }
    await transport.handleRequest(request, response)
  }

  // Registered before the listener binds so a rollback covers a socket that
  // came up while a later step of this start failed.
  ctx.effect(() => async () => {
    await server.close()
    listener.closeAllConnections()
    await new Promise<void>((resolve) => {
      // A not-yet-listening server reports ERR_SERVER_NOT_RUNNING here; either
      // way the port is not held once this settles.
      listener.close(() => { resolve() })
    })
  }, 'mcp-server.httpEndpoint')

  // The SDK's transport declares its optional callbacks without `| undefined`,
  // which `exactOptionalPropertyTypes` reads as incompatible with `Transport`;
  // the SDK constructed the object, so the cast records only that widening.
  await server.connect(transport as Transport)
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject)
    listener.listen(0, LOOPBACK_HOST, resolve)
  })

  // Node reports an `AddressInfo` for a TCP server that has finished listening;
  // the union's other arms belong to pipe servers and to a server not yet bound.
  const { port } = listener.address() as AddressInfo
  return { url: `http://${LOOPBACK_HOST}:${port}${ENDPOINT_PATH}`, token }
}
