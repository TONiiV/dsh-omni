/**
 * The worker half of the Devices layer. This plugin turns an ordinary DeepSeek
 * Harness runtime into a device a master can dispatch to: it dials OUT to the
 * master's tailnet address (workers sit behind NAT; the master only listens),
 * declares the harnesses it can actually find on this machine, heartbeats, and
 * runs the leases it is given while streaming their session events back.
 *
 * It holds no credentials of the master's. A lease launches a harness this
 * worker already has, with the environment this worker's own `cordis.yml`
 * gives it, on top of the subprocess seam's scrubbed parent environment — the
 * master sends a prompt, never a key.
 *
 * Session identity across the boundary: the child runtime this worker starts
 * for a lease mints its own session id, which stays local evidence. The lease
 * id is the ONLY correlation on the wire, and the master's consumer keys
 * everything by it. See the README for the full mapping.
 *
 * Named exports only; a default export would hide the loader metadata (see
 * `docs/postmortem/0001-acp-default-export-drops-inject.md`).
 *
 * @module @deepseek-ai/dsh-device-agent
 */

import { randomUUID } from 'node:crypto'
import { connect } from 'node:net'
import type { Socket } from 'node:net'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { assertNever } from '@deepseek-ai/dsh-llm'
import { runNativeCommand } from '@deepseek-ai/dsh-native-command'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client'
import type { HarnessNotification } from '@deepseek-ai/dsh-sdk-client'
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'
import type { SessionEventNotification } from '@deepseek-ai/dsh-sdk-protocol'
import { PROTOCOL_VERSION, leaseId as brandLeaseId } from '@deepseek-ai/dsh-device'
import type {
  DeviceAck,
  DeviceHelloParams,
  DeviceId,
  DeviceLeaseEndParams,
  DeviceLeaseOutcome,
  DeviceLeaseStartParams,
  DeviceMethod,
  DeviceRegisterParams,
  DeviceRegisterResult,
  DeviceRequestMap,
  DeviceSessionEventParams,
  HarnessDeclaration,
  LeaseId,
} from '@deepseek-ai/dsh-device'
import { firstLine, hostProbeEnvironment, probeHarnesses } from './probe.ts'
import { LeaseTable } from './lease.ts'
import type { LeaseExecutor, LeaseExecutorContext } from './lease.ts'

export { effectiveLeaseTtlMs, LeaseTable, LEASE_FAILURE_CODE, leaseEndParams } from './lease.ts'
export type { LeaseExecutor, LeaseExecutorContext, LeasePhase, LeaseSink, LeaseTableOptions } from './lease.ts'
export { findOnPath, firstLine, hostProbeEnvironment, probeHarnesses } from './probe.ts'
export type { HarnessProbeSpec, ProbeEnvironment, ProbeOptions } from './probe.ts'

export const name = 'device-agent'

/** Grace (ms) for a lease child's EOF-driven quiesce before the signal ladder. */
const DEFAULT_DISPOSE_EOF_GRACE_MS = 6_000

/** Grace (ms) between SIGTERM and SIGKILL when a lease child is torn down. */
const DEFAULT_DISPOSE_GRACE_MS = 3_000

/** Bound (ms) on a lease child's protocol `shutdown` exchange. */
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 1_000

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * This worker accepted one lease and started running it. Paired with
     * `device-agent/lease-ended`; the pairing is what this package's invariant
     * checks, because a lease with two reports or none is the failure the
     * master cannot detect from its side.
     * @param leaseId - the master-issued lease.
     * @param harnessId - the harness the lease launches.
     * @mode emit
     */
    'device-agent/lease-started'(leaseId: LeaseId, harnessId: string): void
    /**
     * This worker produced one lease's single terminal report.
     * @param leaseId - the lease that ended.
     * @param outcome - the reported terminal outcome.
     * @mode emit
     */
    'device-agent/lease-ended'(leaseId: LeaseId, outcome: DeviceLeaseOutcome): void
  }
}

/** One harness this worker offers: how to find it, and how to launch it for a lease. */
export interface HarnessConfig {
  /** The harness id declared to the master, e.g. `claude-code`. */
  id: string
  /** Executable name searched on `PATH`; omitted means the harness runs inside the worker process. */
  binary?: string
  /** Arguments that print the harness version; omitted means no version is read. */
  versionArgs?: string[]
  /** Arguments passed to the found executable (typically its `cordis.yml` path). */
  args?: string[]
  /**
   * Environment entries for the lease child — e.g. THIS worker's own API key.
   * Merged onto the subprocess seam's scrubbed parent environment, so nothing
   * ambient leaks and nothing arrives from the master.
   */
  env?: Record<string, string>
}

/** Config: where the master is, what this worker offers, and every timing bound. */
export interface Config {
  /** Master's tailnet address to dial. */
  masterHost: string
  /** Master's listening port. */
  masterPort: number
  /** This agent's own version string, reported at registration. */
  agentVersion: string
  /** One-time pairing code, needed only until this node is enrolled. */
  enrollmentCode?: string
  /** Concurrency this worker suggests; the master's own limit wins. */
  suggestedConcurrency: number
  /** The harness inventory to probe and to launch from. Never a built-in list. */
  harnesses: HarnessConfig[]
  /** Bound on one harness version read. */
  probeTimeoutMs: number
  /** Bound on the master's `device.hello` after the socket opens. */
  handshakeTimeoutMs: number
  /** This worker's own heartbeat period; the master's requested period wins when it is shorter. */
  heartbeatIntervalMs: number
  /** First reconnect delay after a lost connection. */
  reconnectInitialDelayMs: number
  /** Ceiling the reconnect delay doubles up to. */
  reconnectMaxDelayMs: number
  /** This worker's own maximum lease lifetime; enforced against the master's `ttlMs`, smaller wins. */
  leaseTtlMs: number
  /** Working directory for lease children. */
  cwd: string
  /** Provider route a lease child initializes with. */
  provider: string
  /** Model a lease child initializes with. */
  model: string
  /** Bound on a lease child's `shutdown` exchange. */
  shutdownTimeoutMs: number
  /** Grace for a lease child's EOF quiesce. */
  disposeEofGraceMs: number
  /** Termination confirmation window for a lease child. */
  disposeGraceMs: number
}

export const Config: z<Config> = z.object({
  masterHost: z.string().required(),
  masterPort: z.number().step(1).min(1).max(65_535).required(),
  agentVersion: z.string().required(),
  enrollmentCode: z.string(),
  suggestedConcurrency: z.number().step(1).min(1).default(1),
  harnesses: z.array(z.object({
    id: z.string().required(),
    binary: z.string(),
    versionArgs: z.array(z.string()),
    args: z.array(z.string()).default([]),
    env: z.dict(z.string()).default({}),
  })).default([]),
  probeTimeoutMs: z.number().default(5_000),
  handshakeTimeoutMs: z.number().default(10_000),
  heartbeatIntervalMs: z.number().default(15_000),
  reconnectInitialDelayMs: z.number().default(1_000),
  reconnectMaxDelayMs: z.number().default(60_000),
  leaseTtlMs: z.number().default(30 * 60_000),
  cwd: z.string().required(),
  provider: z.string().default('deepseek-official'),
  model: z.string().default('deepseek-v4-flash'),
  shutdownTimeoutMs: z.number().default(DEFAULT_SHUTDOWN_TIMEOUT_MS),
  disposeEofGraceMs: z.number().default(DEFAULT_DISPOSE_EOF_GRACE_MS),
  disposeGraceMs: z.number().default(DEFAULT_DISPOSE_GRACE_MS),
})

/** Read one wire field that must be a non-empty string, or fail the request loudly. */
function wireString(params: Record<string, unknown>, key: string): string {
  const value = params[key]
  if (typeof value !== 'string' || value === '') {
    throw new Error(`device-agent: master sent no usable "${key}" (${JSON.stringify(value)})`)
  }
  return value
}

/** Read one wire field that must be a positive finite number, or fail the request loudly. */
function wireNumber(params: Record<string, unknown>, key: string): number {
  const value = params[key]
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`device-agent: master sent no usable "${key}" (${JSON.stringify(value)})`)
  }
  return value
}

/** Fail loud on an inventory that could never produce a valid declaration. */
function assertHarnessConfig(harnesses: readonly HarnessConfig[]): void {
  const seen = new Set<string>()
  for (const harness of harnesses) {
    if (harness.id === '') throw new Error('device-agent: a configured harness has an empty id')
    if (seen.has(harness.id)) throw new Error(`device-agent: harness "${harness.id}" is configured twice`)
    seen.add(harness.id)
  }
}

/** Fail loud on a timing bound that would skip or wedge the behaviour it bounds. */
function assertPositive(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`device-agent: ${name} must be a positive finite number, got ${value}`)
  }
}

/**
 * One outbound connection to the master, with the register/heartbeat/lease
 * behaviour that hangs off it. A lost connection reconnects with exponential
 * backoff; leases already running keep running, bounded only by their TTL,
 * and their terminal reports are held until the next registration delivers
 * them.
 */
class DeviceAgentConnection {
  private socket: Socket | undefined
  private transport: JsonRpcLineTransport | undefined
  private handshakeTimer: ReturnType<typeof setTimeout> | undefined
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private reconnectDelayMs: number
  private deviceId: DeviceId | undefined
  private declarations: readonly HarnessDeclaration[] = []
  private readonly pendingEnds = new Map<LeaseId, DeviceLeaseEndParams>()
  private readonly leases: LeaseTable
  private stopped = false

  constructor(private readonly ctx: Context, private readonly config: Config) {
    this.reconnectDelayMs = config.reconnectInitialDelayMs
    this.leases = new LeaseTable({
      executor: this.executor(),
      leaseTtlMs: config.leaseTtlMs,
      sink: {
        event: (params) => { this.send('session.event', params) },
        end: (params) => {
          this.ctx.emit('device-agent/lease-ended', params.leaseId, params.outcome)
          if (!this.send('device.lease.end', params)) this.pendingEnds.set(params.leaseId, params)
        },
      },
    })
  }

  /** Open the outbound connection, and keep reopening it until disposal. */
  open(): void {
    const socket = connect({ host: this.config.masterHost, port: this.config.masterPort })
    this.socket = socket
    socket.on('connect', () => { this.onConnected(socket) })
    socket.on('error', (error) => {
      this.ctx.logger.warn(`device-agent: connection to the master failed: ${error.message}`)
    })
    socket.on('close', () => { this.onClosed() })
  }

  /** Stop every lease, say goodbye if the master is listening, and stay closed. */
  dispose(): void {
    this.stopped = true
    this.leases.stopAll('the worker is shutting down')
    this.send('device.goodbye', { reason: 'shutdown' })
    this.clearTimers()
    this.transport?.close()
    this.socket?.destroy()
  }

  /** Attach the protocol to a live socket and wait for the master's greeting. */
  private onConnected(socket: Socket): void {
    const transport = new JsonRpcLineTransport(socket, socket)
    this.transport = transport
    transport.onNotification((method, params) => { this.onNotification(method, params) })
    transport.onRequest((method, params) => this.onRequest(method, params))
    transport.start()
    this.handshakeTimer = setTimeout(() => {
      this.ctx.logger.warn('device-agent: the master sent no device.hello; dropping the connection')
      socket.destroy()
    }, this.config.handshakeTimeoutMs)
    this.handshakeTimer.unref()
  }

  /** Drop connection-scoped state and schedule the next dial. */
  private onClosed(): void {
    this.clearTimers()
    this.transport?.close()
    this.transport = undefined
    this.socket = undefined
    if (this.stopped) return
    this.reconnectTimer = setTimeout(() => { this.open() }, this.reconnectDelayMs)
    this.reconnectTimer.unref()
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, this.config.reconnectMaxDelayMs)
  }

  private clearTimers(): void {
    if (this.handshakeTimer !== undefined) clearTimeout(this.handshakeTimer)
    if (this.heartbeatTimer !== undefined) clearInterval(this.heartbeatTimer)
    if (this.reconnectTimer !== undefined) clearTimeout(this.reconnectTimer)
    this.handshakeTimer = undefined
    this.heartbeatTimer = undefined
    this.reconnectTimer = undefined
  }

  /** The master sends exactly one notification, its greeting. */
  private onNotification(method: string, params: Record<string, unknown>): void {
    if (method !== ('device.hello' satisfies DeviceMethod)) {
      this.ctx.logger.warn(`device-agent: ignoring unknown notification "${method}" from the master`)
      return
    }
    if (this.handshakeTimer !== undefined) clearTimeout(this.handshakeTimer)
    this.handshakeTimer = undefined
    const hello = params as unknown as DeviceHelloParams
    if (hello.protocolVersion !== PROTOCOL_VERSION) {
      // A version mismatch is a deployment error, not a transient fault:
      // reconnecting would loop against a master that will refuse every
      // registration, so this worker stops and says why.
      this.stopped = true
      this.ctx.logger.error(
        `device-agent: master speaks device protocol ${hello.protocolVersion}, this worker speaks ${PROTOCOL_VERSION}`,
      )
      this.socket?.destroy()
      return
    }
    void this.register()
  }

  /** Every master-to-worker request, switched over the closed protocol method set. */
  private async onRequest(method: string, params: Record<string, unknown>): Promise<DeviceAck> {
    switch (method as keyof DeviceRequestMap) {
      case 'device.lease.start': {
        const start: DeviceLeaseStartParams = {
          leaseId: brandLeaseId(wireString(params, 'leaseId')),
          harnessId: wireString(params, 'harnessId'),
          task: wireString(params, 'task'),
          ttlMs: wireNumber(params, 'ttlMs'),
          ...typeof params['cwd'] === 'string' ? { cwd: params['cwd'] } : {},
        }
        this.leases.start(start)
        this.ctx.emit('device-agent/lease-started', start.leaseId, start.harnessId)
        return {}
      }
      case 'device.lease.cancel':
        this.leases.cancel(brandLeaseId(wireString(params, 'leaseId')), wireString(params, 'reason'))
        return {}
      case 'device.capabilities.refresh':
        this.declarations = await this.probe()
        this.send('device.capabilities', { harnesses: this.declarations })
        return {}
      // Worker-to-master methods can only arrive from a master that is not
      // speaking this protocol; refusing them is the loud answer.
      case 'device.register':
        throw new Error(`device-agent: the master may not send "${method}"`)
      default:
        return assertNever(method as never, 'device-agent master request')
    }
  }

  /** Probe, register, deliver held reports, and start heartbeating. */
  private async register(): Promise<void> {
    const transport = this.transport
    /* v8 ignore next -- registration is only reached from a live connection's greeting */
    if (transport === undefined) return
    this.declarations = await this.probe()
    const params: DeviceRegisterParams = {
      protocolVersion: PROTOCOL_VERSION,
      agentVersion: this.config.agentVersion,
      reportedHostname: '',
      os: process.platform,
      arch: process.arch,
      harnesses: this.declarations,
      suggestedConcurrency: this.config.suggestedConcurrency,
      ...this.config.enrollmentCode === undefined ? {} : { enrollmentCode: this.config.enrollmentCode },
      resumeLeases: [...this.pendingEnds.keys()],
    }
    let result: DeviceRegisterResult
    try {
      result = await transport.request('device.register', params) as DeviceRegisterResult
    } catch (error: unknown) {
      this.ctx.logger.error(`device-agent: the master refused this worker: ${String(error)}`)
      this.socket?.destroy()
      return
    }
    this.deviceId = result.deviceId
    this.reconnectDelayMs = this.config.reconnectInitialDelayMs
    for (const rejected of result.rejected) {
      this.ctx.logger.warn(`device-agent: the master will not dispatch harness "${rejected.id}": ${rejected.reason}`)
    }
    for (const [leaseId, end] of this.pendingEnds) {
      if (this.send('device.lease.end', end)) this.pendingEnds.delete(leaseId)
    }
    const periodMs = Math.min(this.config.heartbeatIntervalMs, result.heartbeatIntervalMs)
    this.heartbeatTimer = setInterval(() => { this.sendHeartbeat() }, periodMs)
    this.heartbeatTimer.unref()
  }

  private sendHeartbeat(): void {
    /* v8 ignore next -- the timer is cleared with the connection that set it */
    if (this.deviceId === undefined) return
    this.send('device.heartbeat', { deviceId: this.deviceId, leases: this.leases.progress() })
  }

  /** Probe the configured inventory once. */
  private probe(): Promise<HarnessDeclaration[]> {
    return probeHarnesses(this.config.harnesses, {
      env: hostProbeEnvironment(process.env, process.platform),
      now: () => new Date().toISOString(),
      readVersion: async (spec, executable) => {
        try {
          const { stdout } = await runNativeCommand(
            executable,
            spec.versionArgs ?? [],
            AbortSignal.timeout(this.config.probeTimeoutMs),
          )
          return firstLine(stdout)
        } catch (error: unknown) {
          // A version line is display-only: a harness that refuses `--version`,
          // times out, or exits non-zero is still declared, with no version.
          this.ctx.logger.debug(`device-agent: no version for harness "${spec.id}": ${String(error)}`)
          return null
        }
      },
    })
  }

  /**
   * Launch the leased harness as a child runtime and forward its session
   * events. The child mints its own session id; only the lease id crosses to
   * the master.
   */
  private executor(): LeaseExecutor {
    return async ({ params, signal, emit }: LeaseExecutorContext): Promise<void> => {
      const declaration = this.declarations.find(entry => entry.id === params.harnessId)
      const spec = this.config.harnesses.find(entry => entry.id === params.harnessId)
      if (declaration === undefined || declaration.path === null || spec === undefined) {
        throw Object.assign(
          new Error(`device-agent: harness "${params.harnessId}" is not launchable on this worker`),
          { code: 'E_HARNESS_MISSING' },
        )
      }
      const cwd = params.cwd ?? this.config.cwd
      const harness = new DeepSeekHarness({
        launch: {
          command: declaration.path,
          args: spec.args ?? [],
          cwd,
          env: { ...scrubbedParentEnv(), ...spec.env },
          shutdownTimeoutMs: this.config.shutdownTimeoutMs,
          disposeEofGraceMs: this.config.disposeEofGraceMs,
          disposeGraceMs: this.config.disposeGraceMs,
        },
        cwd,
        provider: this.config.provider,
        model: this.config.model,
      })
      const childSessionId = `session-${randomUUID().replaceAll('-', '')}`
      const stopped = new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => { reject(new Error('device-agent: the lease was stopped')) }, { once: true })
      })
      try {
        await Promise.race([harness.start(), stopped])
        await Promise.race([
          harness.session(childSessionId).run(params.task, {
            onNotification: (notification: HarnessNotification) => {
              // The SDK hands every notification through as a raw params
              // object; `session.event` carries its own typed payload.
              if (notification.method === 'session.event') emit(notification.params as unknown as SessionEventNotification)
            },
          }),
          stopped,
        ])
      } finally {
        await harness.close()
      }
    }
  }

  /** Send one worker-to-master message, reporting whether the connection took it. */
  private send(method: DeviceMethod, params: DeviceSessionEventParams | object): boolean {
    const transport = this.transport
    if (transport === undefined) return false
    transport.notify(method, params)
    return true
  }
}

/**
 * Mount the worker agent: validate the deployment, then own one outbound
 * connection for the lifetime of this plugin.
 * @param ctx - the worker runtime's context.
 * @param config - the master address, harness inventory, and timing bounds.
 * @returns the exact Cordis effect disposer for the connection.
 */
export function apply(ctx: Context, config: Config): () => void {
  assertHarnessConfig(config.harnesses)
  for (const field of [
    'probeTimeoutMs', 'handshakeTimeoutMs', 'heartbeatIntervalMs',
    'reconnectInitialDelayMs', 'reconnectMaxDelayMs', 'leaseTtlMs',
    'shutdownTimeoutMs', 'disposeEofGraceMs', 'disposeGraceMs',
  ] as const) {
    assertPositive(field, config[field])
  }
  const connection = new DeviceAgentConnection(ctx, config)
  // oxlint-disable-next-line typescript/no-misused-promises -- synchronous cleanup; direct return preserves disposer identity
  return ctx.effect(() => {
    connection.open()
    return () => { connection.dispose() }
  }, 'device-agent.connection()')
}
