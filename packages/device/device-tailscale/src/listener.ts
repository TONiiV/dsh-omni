/**
 * The master-side device provider: a TCP listener bound to a tailnet address,
 * one {@link JsonRpcLineTransport} per accepted socket, and the registry and
 * lease bookkeeping behind `ctx.devices`.
 *
 * Only the SDK's framing layer is reused. `HarnessClient` is deliberately not:
 * it fuses `spawn`, a stderr tail, an exit code, and an EOF→SIGTERM→SIGKILL
 * dispose ladder onto the transport, and none of those exist for a socket
 * whose peer is a different machine.
 *
 * The worker dials in, never the other way around: workers sit behind NAT,
 * while the master needs exactly one listening port on its own Tailscale
 * address — which is also the address `whois` can answer for.
 *
 * @module @deepseek-ai/dsh-device-tailscale/listener
 */

import { randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import type { Server, Socket } from 'node:net'
import type { Context } from '@deepseek-ai/cordis'
import { assertNever } from '@deepseek-ai/dsh-llm'
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'
import {
  DeviceError,
  PROTOCOL_VERSION,
  applyDeviceTransition,
  decideRegistration,
  deviceId as brandDeviceId,
  harnessDeclarationProblem,
  leaseId as brandLeaseId,
  reportedFactsFrom,
  revealReported,
} from '@deepseek-ai/dsh-device'
import type {
  DeviceErrorCode,
  DeviceId,
  DeviceLease,
  DeviceLeaseEndParams,
  DeviceLeaseSpec,
  DeviceProvider,
  DeviceRecord,
  DeviceRegisterParams,
  DeviceRegisterResult,
  DeviceSelectRequest,
  DeviceSelection,
  DeviceSessionEventParams,
  HarnessDeclaration,
  LeaseId,
  RegistrationIdentity,
  RejectedHarness,
} from '@deepseek-ai/dsh-device'
import { EnrollmentCodes } from './enrollment.ts'
import { DeviceRegistry } from './registry.ts'
import { WhoisResolver, isTailnetAddress, normalizePeerAddress } from './whois.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * A worker completed the handshake and its device is now dispatchable.
     * Emitted after the lifecycle transition is committed, so a listener that
     * reads the registry sees the admitted state.
     * @param record - the device's record as admitted.
     * @mode emit
     */
    'device-tailscale/connected'(record: DeviceRecord): void
    /**
     * A registered connection ended, whether by disconnect, heartbeat
     * timeout, or handshake refusal after admission.
     * @param deviceId - the device that no longer has a live connection.
     * @mode emit
     */
    'device-tailscale/disconnected'(deviceId: DeviceId): void
  }
}

/** Deployment parameters the provider needs; every one is a Config field of the plugin. */
export interface ListenerOptions {
  /** Provider name on `ctx.devices`. */
  readonly providerName: string
  /** Tailnet address to bind. */
  readonly listenAddress: string
  /** Port to bind on that address. */
  readonly listenPort: number
  /** Interval the master requires between worker heartbeats. */
  readonly heartbeatIntervalMs: number
  /** Missed heartbeats tolerated before the device is treated as offline. */
  readonly missTolerance: number
  /** Master's cap on lease lifetime; a caller asking for longer gets this. */
  readonly leaseTtlMs: number
  /** Concurrent leases a freshly enrolled device is allowed. */
  readonly defaultConcurrencyLimit: number
  /** Harness ids this master will dispatch; empty accepts every declared harness. */
  readonly dispatchableHarnesses: readonly string[]
}

/**
 * Format a refusal so its contract code survives the JSON-RPC error frame.
 * The framing layer's error object carries only `code` (a JSON-RPC number) and
 * `message`, with no `data`, so the device error code rides in the message
 * under this fixed `CODE: detail` prefix and the worker routes on the prefix.
 * @param code - the device error code from the registration contract.
 * @param detail - the human-readable reason.
 * @returns the message text placed in the JSON-RPC error response.
 */
export function registrationErrorMessage(code: DeviceErrorCode, detail: string): string {
  return `${code}: ${detail}`
}

/** Read a wire string field, treating any other JSON value as absent. */
function wireString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * Check a `device.register` payload far enough that the adjudication and the
 * reported half cannot be corrupted by wire input. Fields that only decide
 * admission are checked strictly; fields that are display or scheduling hints
 * collapse to their absent form, because a forged hint is already the expected
 * case for everything a worker reports.
 * @param raw - the JSON-RPC params object as received.
 * @returns the payload as the registration types describe it.
 * @throws {DeviceError} `E_PROTOCOL_VERSION` or `E_CAPABILITY_INVALID` when a
 *   decision-bearing field is missing or of the wrong JSON type.
 */
export function checkedRegisterParams(raw: Record<string, unknown>): DeviceRegisterParams {
  if (typeof raw.protocolVersion !== 'number') {
    throw new DeviceError(
      registrationErrorMessage('E_PROTOCOL_VERSION', 'device.register carried no numeric protocolVersion'),
      'E_PROTOCOL_VERSION',
    )
  }
  if (!Array.isArray(raw.harnesses)) {
    throw new DeviceError(
      registrationErrorMessage('E_CAPABILITY_INVALID', 'device.register carried no harnesses array'),
      'E_CAPABILITY_INVALID',
    )
  }
  for (const harness of raw.harnesses as readonly unknown[]) {
    const entry = harness as Partial<HarnessDeclaration> | null
    if (typeof entry?.id !== 'string' || typeof entry.detection !== 'string') {
      throw new DeviceError(
        registrationErrorMessage('E_CAPABILITY_INVALID', 'every harness declaration needs a string id and detection'),
        'E_CAPABILITY_INVALID',
      )
    }
  }
  return {
    protocolVersion: raw.protocolVersion,
    agentVersion: wireString(raw.agentVersion),
    reportedHostname: wireString(raw.reportedHostname),
    os: wireString(raw.os),
    arch: wireString(raw.arch),
    harnesses: raw.harnesses as readonly HarnessDeclaration[],
    suggestedConcurrency: typeof raw.suggestedConcurrency === 'number' ? raw.suggestedConcurrency : 0,
    ...typeof raw.enrollmentCode === 'string' ? { enrollmentCode: raw.enrollmentCode } : {},
    resumeLeases: Array.isArray(raw.resumeLeases) ? raw.resumeLeases as readonly LeaseId[] : [],
  }
}

/** One dispatched lease still awaiting its terminal outcome. */
interface ActiveLease {
  readonly harnessId: string
  readonly onEvent: (event: DeviceSessionEventParams) => void
  readonly settle: (end: DeviceLeaseEndParams) => void
}

/** One accepted socket and everything the master tracks for it. */
interface Connection {
  readonly socket: Socket
  readonly transport: JsonRpcLineTransport
  readonly identity: RegistrationIdentity
  deviceId: DeviceId | null
  accepted: Set<string>
  readonly leases: Map<LeaseId, ActiveLease>
  liveness: NodeJS.Timeout | null
}

/**
 * A tailnet listener presented as one `ctx.devices` provider. It owns the
 * connections, the whois verification, the registry rows, and the enrollment
 * codes; the wire types, error codes, and lifecycle table come from the
 * Service Definition.
 */
export class TailscaleDeviceProvider implements DeviceProvider {
  readonly name: string
  private readonly connections = new Map<DeviceId, Connection>()
  private readonly pending = new Set<Connection>()
  private readonly masterInstanceId = randomUUID()
  private server: Server | null = null

  /**
   * @param ctx - the Cordis context used for lifecycle events and logging.
   * @param registry - the durable allowlist.
   * @param whois - the control-plane identity resolver.
   * @param codes - the outstanding one-time pairing codes.
   * @param options - the deployment parameters, already validated at load.
   */
  constructor(
    private readonly ctx: Context,
    private readonly registry: DeviceRegistry,
    private readonly whois: WhoisResolver,
    private readonly codes: EnrollmentCodes,
    private readonly options: ListenerOptions,
  ) {
    this.name = options.providerName
  }

  /**
   * Bind the listening socket and start accepting workers.
   * @returns a disposer that stops the listener and drops every connection.
   * @throws {Error} when the address or port cannot be bound.
   */
  async listen(): Promise<() => void> {
    const server = createServer((socket) => { this.accept(socket) })
    this.server = server
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen({ host: this.options.listenAddress, port: this.options.listenPort }, () => {
        server.off('error', reject)
        resolve()
      })
    })
    server.on('error', (error) => { this.ctx.logger.warn(`device-tailscale listener error: ${error.message}`) })
    return () => { this.close() }
  }

  devices(): readonly DeviceRecord[] {
    return this.registry.list()
  }

  select(request: DeviceSelectRequest): DeviceSelection {
    if (request.deviceId !== undefined) return this.selectNamed(request.deviceId, request.requiredHarness)
    for (const record of this.registry.list()) {
      const connection = this.connections.get(record.verified.deviceId)
      if (connection === undefined || record.verified.state !== 'ready') continue
      if (!connection.accepted.has(request.requiredHarness)) continue
      if (connection.leases.size >= record.verified.concurrencyLimit) continue
      return { provider: this.name, deviceId: record.verified.deviceId, harnessId: request.requiredHarness }
    }
    throw new DeviceError(
      `No online device provides harness ${JSON.stringify(request.requiredHarness)}. Known devices: ${this.inventory()}`,
      'E_NO_CAPABLE_DEVICE',
    )
  }

  async startLease(selection: DeviceSelection, spec: DeviceLeaseSpec): Promise<DeviceLease> {
    const connection = this.connections.get(selection.deviceId)
    if (connection === undefined) {
      throw new DeviceError(`device ${selection.deviceId} is no longer connected`, 'E_DEVICE_OFFLINE')
    }
    const id = brandLeaseId(randomUUID())
    const ended = Promise.withResolvers<DeviceLeaseEndParams>()
    connection.leases.set(id, {
      harnessId: selection.harnessId,
      onEvent: spec.onEvent.bind(spec),
      settle: ended.resolve,
    })
    try {
      await connection.transport.request('device.lease.start', {
        leaseId: id,
        harnessId: selection.harnessId,
        task: spec.task,
        ...spec.cwd === undefined ? {} : { cwd: spec.cwd },
        ttlMs: Math.min(spec.ttlMs, this.options.leaseTtlMs),
      })
    } catch (error) {
      connection.leases.delete(id)
      throw error
    }
    return {
      leaseId: id,
      deviceId: selection.deviceId,
      ended: ended.promise,
      cancel: (reason: string) => {
        connection.transport.request('device.lease.cancel', { leaseId: id, reason }).catch((error: unknown) => {
          this.ctx.logger.warn(`device-tailscale: cancelling lease ${id} failed: ${error instanceof Error ? error.message : String(error)}`)
        })
      },
    }
  }

  /**
   * Issue a pairing code an operator hands to one new worker.
   * @returns the code and its expiry.
   */
  issueEnrollmentCode(): ReturnType<EnrollmentCodes['issue']> {
    return this.codes.issue()
  }

  /** Adjudicate a dispatch that named one device, per the refusal contract. */
  private selectNamed(deviceId: DeviceId, requiredHarness: string): DeviceSelection {
    const record = this.registry.byDeviceId(deviceId)
    if (record === undefined) {
      throw new DeviceError(`device ${deviceId} is not enrolled. Known devices: ${this.inventory()}`, 'E_NO_CAPABLE_DEVICE')
    }
    const { state, stateChangedAt, lastSeenAt, concurrencyLimit, displayName } = record.verified
    if (state === 'quarantined' || state === 'revoked') {
      throw new DeviceError(
        `Device ${displayName} is ${state} since ${stateChangedAt}. An operator must clear it; retrying will not help.`,
        'E_DEVICE_UNAVAILABLE',
      )
    }
    const connection = this.connections.get(deviceId)
    if (connection === undefined || state !== 'ready') {
      throw new DeviceError(
        `Device ${displayName} is ${state}, last seen ${lastSeenAt ?? 'never'}.`,
        'E_DEVICE_OFFLINE',
      )
    }
    if (!connection.accepted.has(requiredHarness)) {
      throw new DeviceError(
        `Device ${displayName} does not provide harness ${JSON.stringify(requiredHarness)}; it has: ${[...connection.accepted].join(', ') || 'none'}.`,
        'E_DEVICE_LACKS_HARNESS',
      )
    }
    if (connection.leases.size >= concurrencyLimit) {
      throw new DeviceError(
        `Device ${displayName} is at its concurrency limit (${String(connection.leases.size)} of ${String(concurrencyLimit)}).`,
        'E_DEVICE_BUSY',
      )
    }
    return { provider: this.name, deviceId, harnessId: requiredHarness }
  }

  /**
   * Render the device inventory a refused selection reports. The harness list
   * of a device with no live connection comes from its last declaration —
   * unverifiable, which is why it appears only in diagnostics.
   */
  private inventory(): string {
    const rows = this.registry.list().map((record) => {
      const connection = this.connections.get(record.verified.deviceId)
      const harnesses = connection === undefined ? lastDeclaredHarnesses(record) : [...connection.accepted]
      return `${record.verified.displayName} (${record.verified.state}, has: ${harnesses.join(', ') || 'none'})`
    })
    return rows.length === 0 ? 'none enrolled' : rows.join(', ')
  }

  /** Step 0 and step 1: admit the address, identify the node, then start framing. */
  private accept(socket: Socket): void {
    const peer = normalizePeerAddress(socket.remoteAddress)
    if (peer === null || !isTailnetAddress(peer)) {
      socket.destroy()
      return
    }
    socket.on('error', () => {
      // Peer resets are ordinary here and are handled by the 'close' listener
      // installed once the connection is registered; nothing else observes
      // this socket's errors, so an unhandled 'error' would crash the process.
    })
    this.whois.resolve(peer).then((identity) => {
      if (socket.destroyed) return
      this.greet(socket, identity)
    }).catch((error: unknown) => {
      this.ctx.logger.warn(`device-tailscale: refusing ${peer}, whois failed: ${error instanceof Error ? error.message : String(error)}`)
      socket.destroy()
    })
  }

  /** Step 2: frame the socket and greet the verified peer. */
  private greet(socket: Socket, identity: RegistrationIdentity): void {
    const transport = new JsonRpcLineTransport(socket, socket)
    const connection: Connection = {
      socket,
      transport,
      identity,
      deviceId: null,
      accepted: new Set(),
      leases: new Map(),
      liveness: null,
    }
    this.pending.add(connection)
    transport.onRequest(async (method, params) => {
      if (method !== 'device.register') throw new Error(`unexpected worker request ${method}`)
      return await this.register(connection, params)
    })
    transport.onNotification((method, params) => { this.notified(connection, method, params) })
    socket.on('close', () => { this.forget(connection) })
    transport.start()
    transport.notify('device.hello', {
      protocolVersion: PROTOCOL_VERSION,
      masterInstanceId: this.masterInstanceId,
      serverTime: new Date().toISOString(),
    })
  }

  /** Steps 3 and 4: adjudicate the registration and answer it. */
  private async register(connection: Connection, raw: Record<string, unknown>): Promise<DeviceRegisterResult> {
    const outcome = await adjudicateRegistration({
      registry: this.registry,
      codes: this.codes,
      options: this.options,
      retire: (deviceId, at) => this.retire(deviceId, at),
    }, connection.identity, raw, new Date().toISOString())
    if (outcome.kind === 'reject') {
      if (outcome.evictWhois) this.whois.invalidate(connection.identity.remoteAddr)
      this.closeAfterResponse(connection)
      throw new DeviceError(outcome.message, outcome.code)
    }
    connection.deviceId = outcome.record.verified.deviceId
    connection.accepted = new Set(outcome.result.acceptedHarnesses)
    this.pending.delete(connection)
    this.connections.set(connection.deviceId, connection)
    this.armLiveness(connection)
    this.ctx.emit('device-tailscale/connected', outcome.record)
    return outcome.result
  }

  /**
   * Drop the previous connection of a device that is registering again. The
   * old connection is detached from its device id first, so its own close
   * handler cannot record a second disconnect over the new one.
   */
  private async retire(deviceId: DeviceId, at: string): Promise<void> {
    const previous = this.connections.get(deviceId)
    if (previous === undefined) return
    this.connections.delete(deviceId)
    previous.deviceId = null
    previous.socket.destroy()
    this.ctx.emit('device-tailscale/disconnected', deviceId)
    await this.registry.transition(deviceId, 'connection-lost', at)
  }

  /** Steps 5, 7, 8, 10, and 12: everything a worker reports without expecting an answer. */
  private notified(connection: Connection, method: string, params: Record<string, unknown>): void {
    switch (method) {
      case 'device.heartbeat':
        if (connection.deviceId !== null) {
          this.registry.touch(connection.deviceId, new Date().toISOString())
          this.armLiveness(connection)
        }
        return
      case 'session.event': {
        const event = params as unknown as DeviceSessionEventParams
        connection.leases.get(event.leaseId)?.onEvent(event)
        return
      }
      case 'device.lease.end':
        this.endLease(connection, params as unknown as DeviceLeaseEndParams)
        return
      case 'device.capabilities':
        void this.recapabilitate(connection, params)
        return
      case 'device.goodbye':
        void this.goodbye(connection, wireString(params.reason))
        return
      default:
        this.ctx.logger.warn(`device-tailscale: ignoring unknown worker notification ${method}`)
    }
  }

  /** Step 8, plus the capability retraction a declared-but-unlaunchable harness earns. */
  private endLease(connection: Connection, end: DeviceLeaseEndParams): void {
    const lease = connection.leases.get(end.leaseId)
    if (lease === undefined) return
    connection.leases.delete(end.leaseId)
    if (end.error?.code === 'E_HARNESS_MISSING') {
      connection.accepted.delete(lease.harnessId)
      this.ctx.logger.warn(
        `device-tailscale: retracting harness ${lease.harnessId} from device ${String(connection.deviceId)}: ${end.error.message}`,
      )
    }
    lease.settle(end)
  }

  /** Step 10: replace the accepted set, or quarantine a worker that declares nonsense. */
  private async recapabilitate(connection: Connection, params: Record<string, unknown>): Promise<void> {
    const declared = Array.isArray(params.harnesses) ? params.harnesses as readonly HarnessDeclaration[] : null
    const problem = declared === null
      ? 'device.capabilities carried no harnesses array'
      : harnessDeclarationProblem(declared)
    if (problem !== null || declared === null) {
      await this.quarantine(connection, problem ?? 'device.capabilities carried no harnesses array')
      return
    }
    connection.accepted = new Set(partitionHarnesses(this.options.dispatchableHarnesses, declared).accepted)
  }

  /** Step 12: a draining worker stops receiving work; a shutting-down one just leaves. */
  private async goodbye(connection: Connection, reason: string): Promise<void> {
    if (connection.deviceId === null || reason !== 'drain') {
      connection.socket.end()
      return
    }
    await this.registry.transition(connection.deviceId, 'drain-requested', new Date().toISOString())
  }

  /** Quarantine an admitted device and drop its connection; only an operator clears it. */
  private async quarantine(connection: Connection, detail: string): Promise<void> {
    this.ctx.logger.warn(`device-tailscale: quarantining ${connection.identity.tsStableID}: ${detail}`)
    if (connection.deviceId !== null) {
      await this.registry.transition(connection.deviceId, 'handshake-rejected', new Date().toISOString())
    }
    connection.socket.destroy()
  }

  /** Restart the miss-tolerance window; a device that misses it is offline. */
  private armLiveness(connection: Connection): void {
    if (connection.liveness !== null) clearTimeout(connection.liveness)
    const deadline = this.options.heartbeatIntervalMs * this.options.missTolerance
    connection.liveness = setTimeout(() => {
      void this.expire(connection)
    }, deadline)
    connection.liveness.unref()
  }

  /** Heartbeats stopped arriving: the master's own clock is the only liveness evidence. */
  private async expire(connection: Connection): Promise<void> {
    const deviceId = connection.deviceId
    // Record the timeout before dropping the socket: the close handler skips a
    // device that is already offline, so this ordering keeps one transition.
    if (deviceId !== null) await this.registry.transition(deviceId, 'heartbeat-timeout', new Date().toISOString())
    connection.socket.destroy()
  }

  /** Let the JSON-RPC error frame reach the wire, then hang up. */
  private closeAfterResponse(connection: Connection): void {
    setImmediate(() => { connection.socket.end() })
  }

  /** Tear down one connection's bookkeeping and settle whatever it was running. */
  private forget(connection: Connection): void {
    if (connection.liveness !== null) clearTimeout(connection.liveness)
    connection.liveness = null
    connection.transport.close()
    this.pending.delete(connection)
    for (const [id, lease] of connection.leases) {
      lease.settle({
        leaseId: id,
        outcome: 'failed',
        error: {
          code: 'E_DEVICE_OFFLINE',
          message: `device ${String(connection.deviceId)} disconnected while lease ${id} was running; it is not re-dispatched`,
        },
      })
    }
    connection.leases.clear()
    const deviceId = connection.deviceId
    if (deviceId === null || this.connections.get(deviceId) !== connection) return
    this.connections.delete(deviceId)
    this.ctx.emit('device-tailscale/disconnected', deviceId)
    const state = this.registry.byDeviceId(deviceId)?.verified.state
    if (state !== 'ready' && state !== 'draining') return
    this.registry.transition(deviceId, 'connection-lost', new Date().toISOString()).catch((error: unknown) => {
      this.ctx.logger.warn(`device-tailscale: recording disconnect of ${deviceId} failed: ${error instanceof Error ? error.message : String(error)}`)
    })
  }

  /** Stop listening and drop every connection; leases settle through {@link forget}. */
  private close(): void {
    this.server?.close()
    this.server = null
    for (const connection of [...this.pending, ...this.connections.values()]) connection.socket.destroy()
  }
}

/** Everything one registration decision reads and writes, minus the socket. */
export interface RegistrationContext {
  /** The durable allowlist this decision consults and updates. */
  readonly registry: DeviceRegistry
  /** The outstanding one-time pairing codes. */
  readonly codes: EnrollmentCodes
  /** The master's operating parameters, handed to an admitted worker. */
  readonly options: ListenerOptions
  /**
   * Drop any connection still held for a device that is registering again, so
   * the lifecycle sees `offline` rather than a second entry into `ready`.
   * @param deviceId - the device about to be re-admitted.
   * @param at - ISO timestamp for the retirement transition.
   */
  retire(deviceId: DeviceId, at: string): Promise<void>
}

/** What the master does with one `device.register`. */
export type RegistrationOutcome =
  /** Admitted: the row is already committed and the result is ready to return. */
  | { readonly kind: 'admit'; readonly record: DeviceRecord; readonly result: DeviceRegisterResult }
  /**
   * Refused: no admission happened, and for an unknown node no row was
   * created at all. Any quarantine the refusal implies is already committed.
   */
  | {
    readonly kind: 'reject'
    readonly code: DeviceErrorCode
    readonly message: string
    /** Whether the cached whois answer for this peer should be dropped. */
    readonly evictWhois: boolean
  }

/**
 * Adjudicate one registration and commit whatever it implies for the
 * registry. Separated from the connection so the decision that grants or
 * refuses access to this master is reachable without a socket.
 *
 * The identity comes from the control plane and the payload from the worker;
 * only the former decides admission. A refusal never creates a row for an
 * unknown node, which is what keeps a stranger's connection attempt from
 * leaving state behind.
 * @param context - the registry, pairing codes, operating parameters, and connection retirement hook.
 * @param identity - the whois answer for this connection's peer address.
 * @param raw - the `device.register` params as received.
 * @param at - ISO timestamp used for every record this registration writes.
 * @returns the admission with its committed record, or the refusal to report.
 * @throws {DeviceError} `E_PROTOCOL_VERSION` or `E_CAPABILITY_INVALID` when
 *   the payload is too malformed to adjudicate.
 */
export async function adjudicateRegistration(
  context: RegistrationContext,
  identity: RegistrationIdentity,
  raw: Record<string, unknown>,
  at: string,
): Promise<RegistrationOutcome> {
  const { registry, codes } = context
  const params = checkedRegisterParams(raw)
  const known = registry.byStableId(identity.tsStableID)
  const decision = decideRegistration({
    identity,
    params,
    known: known?.verified,
    enrollmentValid: codes.isValid(params.enrollmentCode),
  })
  switch (decision.kind) {
    case 'reject': {
      if (decision.trigger !== null && known !== undefined) {
        await registry.transition(known.verified.deviceId, decision.trigger, at)
      }
      return {
        kind: 'reject',
        code: decision.code,
        message: registrationErrorMessage(decision.code, decision.detail),
        evictWhois: decision.code === 'E_DEVICE_IDENTITY_CHANGED',
      }
    }
    case 'authorize':
      return await admit(context, identity, params, decision.deviceId, at)
    case 'enroll':
      // isValid() gated this branch; redeem before the row exists so two
      // workers racing one code cannot both enroll.
      codes.redeem(params.enrollmentCode as string)
      return await admit(context, identity, params, brandDeviceId(randomUUID()), at)
    default:
      return assertNever(decision, 'adjudicateRegistration')
  }
}

/** Commit the row of an admitted device and build the parameters it is handed. */
async function admit(
  context: RegistrationContext,
  identity: RegistrationIdentity,
  params: DeviceRegisterParams,
  deviceId: DeviceId,
  at: string,
): Promise<RegistrationOutcome> {
  const { registry, options } = context
  await context.retire(deviceId, at)
  const known = registry.byDeviceId(deviceId)
  const state = applyDeviceTransition(known?.verified.state ?? 'unregistered', 'register-accepted')
  const { accepted, rejected } = partitionHarnesses(options.dispatchableHarnesses, params.harnesses)
  const record: DeviceRecord = {
    verified: {
      ...known?.verified ?? {
        // A display name is an operator's to set. Until then the MagicDNS name
        // is the only human-readable identifier the control plane vouches for;
        // the worker's own hostname is never used, because a phone and a
        // tablet on one tailnet both call themselves `localhost`.
        displayName: identity.tsDnsName ?? identity.tsStableID,
        concurrencyLimit: options.defaultConcurrencyLimit,
        pairedAt: at,
        pairedBy: null,
        revokedAt: null,
        revokeReason: null,
      },
      deviceId,
      tsStableID: identity.tsStableID,
      tsUserLogin: identity.tsUserLogin,
      tsNodeKey: identity.tsNodeKey,
      tsDnsName: identity.tsDnsName,
      lastVerifiedAddr: identity.remoteAddr,
      state,
      stateChangedAt: at,
      lastSeenAt: at,
    },
    reported: reportedFactsFrom(params, at),
  }
  await registry.put(record)
  return {
    kind: 'admit',
    record,
    result: {
      deviceId,
      sessionEpoch: randomUUID(),
      heartbeatIntervalMs: options.heartbeatIntervalMs,
      missTolerance: options.missTolerance,
      leaseTtlMs: options.leaseTtlMs,
      acceptedHarnesses: accepted,
      rejected,
    },
  }
}

/**
 * Split a valid declaration into what this master dispatches and what it will
 * not. A harness outside the master's list is reported back rather than
 * dropped, so the two ends' configurations can be compared from the worker's
 * own log.
 * @param allowed - the master's dispatchable harness ids; empty accepts everything declared.
 * @param harnesses - the worker's validated declaration.
 * @returns the accepted ids and the refused ones with their reason.
 */
export function partitionHarnesses(
  allowed: readonly string[],
  harnesses: readonly HarnessDeclaration[],
): { accepted: readonly string[]; rejected: readonly RejectedHarness[] } {
  const accepted: string[] = []
  const rejected: RejectedHarness[] = []
  for (const harness of harnesses) {
    if (allowed.length === 0 || allowed.includes(harness.id)) accepted.push(harness.id)
    else rejected.push({ id: harness.id, reason: 'not in this master\'s dispatchableHarnesses' })
  }
  return { accepted, rejected }
}

/**
 * The harness ids a device last claimed, for the diagnostics of a refused
 * selection. This is one of the few legitimate reads of the reported half:
 * the value is shown to a human, never matched against anything.
 * @param record - a device with no live connection.
 * @returns the ids it claimed at its last registration.
 */
function lastDeclaredHarnesses(record: DeviceRecord): readonly string[] {
  if (record.reported === null) return []
  return revealReported(record.reported.reportedHarnesses).map(harness => harness.id)
}
