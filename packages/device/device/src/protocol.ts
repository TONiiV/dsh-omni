/**
 * The device wire protocol: one version constant, the tailnet address ranges a
 * connection must originate from, every message the master and a worker
 * exchange, and the two constructors that turn wire input into typed values.
 *
 * Framing is the SDK's newline-delimited JSON-RPC transport
 * (`@deepseek-ai/dsh-sdk-protocol`) over a worker-initiated TCP connection;
 * this module owns only the payloads. Unlike the SDK's merge-extensible
 * request and notification maps, these are closed object types: the message
 * set is fixed by {@link PROTOCOL_VERSION}, so a plugin adding a method would
 * be a protocol change, not an extension.
 *
 * Steps 0 and 1 of the handshake carry no message. Step 0 is the TCP connect,
 * admissible only from {@link TAILNET_IPV4_CIDR} or {@link TAILNET_IPV6_PREFIX};
 * step 1 is the master's local whois lookup of that peer address. Neither is
 * representable as a payload, and neither may be replaced by a message: the
 * whole trust model rests on the peer address being one WireGuard already
 * authenticated.
 *
 * @module @deepseek-ai/dsh-device/protocol
 */

import { posix, win32 } from 'node:path'
import type { SessionEventNotification } from '@deepseek-ai/dsh-sdk-protocol'
import { DeviceError } from './error.ts'
import type {
  DeviceId,
  HarnessDeclaration,
  HarnessDetection,
  LeaseId,
  Reported,
  ReportedDeviceFacts,
} from './types.ts'

/** Wire version both ends must match exactly; a mismatch fails the handshake. */
export const PROTOCOL_VERSION = 1

/** Tailscale's IPv4 CGNAT range. A connection from outside it is closed before any message is read. */
export const TAILNET_IPV4_CIDR = '100.64.0.0/10'

/** Tailscale's IPv6 ULA prefix. A connection from outside it is closed before any message is read. */
export const TAILNET_IPV6_PREFIX = 'fd7a:115c:a1e0::/48'

/** The two admissible `detection` values, as data for validation and for provider probes. */
export const HARNESS_DETECTIONS: readonly HarnessDetection[] = ['path', 'in-process']

/** Empty result of a request whose acceptance is the whole answer. */
export type DeviceAck = Record<string, never>

/** Step 2 — the master greets a verified peer and states the version it speaks. */
export interface DeviceHelloParams {
  /** The master's {@link PROTOCOL_VERSION}. */
  protocolVersion: number
  /** Identity of this master process run; a change tells a worker its leases did not survive. */
  masterInstanceId: string
  /** The master's ISO clock, for the worker's logs only. */
  serverTime: string
}

/** Step 3 — the worker registers, declaring everything it claims about itself. */
export interface DeviceRegisterParams {
  /** The worker's protocol version; unequal to the master's ends the handshake. */
  protocolVersion: number
  /** The worker agent's own version string. */
  agentVersion: string
  /** The worker's claimed hostname. Forgeable; display only. */
  reportedHostname: string
  /** The worker's claimed operating system. Forgeable; scheduling hint only. */
  os: string
  /** The worker's claimed CPU architecture. Forgeable; scheduling hint only. */
  arch: string
  /** Everything the worker probed locally; validated whole, never partially accepted. */
  harnesses: readonly HarnessDeclaration[]
  /** The worker's suggested concurrency; the master's own limit wins. */
  suggestedConcurrency: number
  /** One-time enrollment code, present only on a node's first registration. */
  enrollmentCode?: string
  /** Leases that finished while the master was unreachable and still need their result delivered. */
  resumeLeases: readonly LeaseId[]
}

/** One harness the master refused to accept, with the reason the worker should log. */
export interface RejectedHarness {
  /** The declared harness id. */
  id: string
  /** Why the master will not dispatch it, e.g. absent from the master's dispatch allowlist. */
  reason: string
}

/** Step 4 — the master admits the worker and hands it every operating parameter. */
export interface DeviceRegisterResult {
  /** The device's primary key, minted at enrollment and stable afterwards. */
  deviceId: DeviceId
  /** Identity of this connection epoch; heartbeats and leases belong to it. */
  sessionEpoch: string
  /** How often the worker must send `device.heartbeat`. */
  heartbeatIntervalMs: number
  /** Missed heartbeats the master tolerates before it treats the device as offline. */
  missTolerance: number
  /** The master's lease lifetime cap; the worker enforces the smaller of this and its own. */
  leaseTtlMs: number
  /** Harness ids this master will dispatch to this device. */
  acceptedHarnesses: readonly string[]
  /** Declared harnesses the master will not dispatch; never silently dropped. */
  rejected: readonly RejectedHarness[]
}

/** One lease's progress as the worker sees it. */
export interface DeviceLeaseProgress {
  /** The lease being reported. */
  leaseId: LeaseId
  /** Worker-defined phase label, for display only. */
  phase: string
}

/** Step 5 — the worker's periodic liveness report; its arrival time is the only liveness evidence. */
export interface DeviceHeartbeatParams {
  /** The registered device. */
  deviceId: DeviceId
  /** Every lease the worker currently holds. */
  leases: readonly DeviceLeaseProgress[]
  /** Optional load hint, e.g. a run-queue average. */
  load?: number
}

/** Step 6 — the master dispatches one unit of work. */
export interface DeviceLeaseStartParams {
  /** Master-issued lease identity. */
  leaseId: LeaseId
  /** Which accepted harness to launch. */
  harnessId: string
  /** Prompt or input content; the skeleton transfers no files. */
  task: string
  /** Working directory on the worker; absent means the worker's configured default. */
  cwd?: string
  /** Lifetime after which the worker aborts the lease on its own, master reachable or not. */
  ttlMs: number
}

/**
 * Step 7 — one session-log event streamed from the worker, reusing the SDK's
 * `session.event` payload verbatim and adding the lease correlation the SDK
 * transport has no need for.
 */
export type DeviceSessionEventParams = SessionEventNotification & {
  /** The lease that produced the event. */
  leaseId: LeaseId
}

/** Terminal outcome a worker reports for a lease. */
export type DeviceLeaseOutcome = 'ok' | 'failed' | 'cancelled' | 'expired'

/**
 * How a lease ended in the master's own records. `lost` is master-only: the
 * worker disconnected without reporting, so no worker ever sends it.
 */
export type DeviceLeaseRecordOutcome = DeviceLeaseOutcome | 'lost'

/** Failure detail carried by a non-`ok` lease end. */
export interface DeviceLeaseError {
  /** A device error code when the failure is one of ours, otherwise a harness-supplied code. */
  code: string
  /** Human-readable detail, relayed to the model and the user. */
  message: string
}

/** Step 8 — the worker reports one lease's terminal outcome. */
export interface DeviceLeaseEndParams {
  /** The lease that ended. */
  leaseId: LeaseId
  /** Its terminal outcome. */
  outcome: DeviceLeaseOutcome
  /** Present when `outcome` is not `ok`. */
  error?: DeviceLeaseError
}

/** Step 9 — the master asks the worker to stop one lease. */
export interface DeviceLeaseCancelParams {
  /** The lease to stop. */
  leaseId: LeaseId
  /** Why, relayed into the worker's own logs. */
  reason: string
}

/** Step 10 — the worker re-declares its complete capability set after a re-probe. */
export interface DeviceCapabilitiesParams {
  /** The full probe result; this replaces the previous declaration whole. */
  harnesses: readonly HarnessDeclaration[]
}

/** Step 11 — the master asks for a re-probe. It carries no fields; the answer is step 10. */
export type DeviceCapabilitiesRefreshParams = Record<string, never>

/** Why a worker is leaving. */
export type DeviceGoodbyeReason = 'drain' | 'shutdown'

/** Step 12 — the worker announces its departure. */
export interface DeviceGoodbyeParams {
  /** `drain` keeps running leases and stops new dispatch; `shutdown` ends the connection. */
  reason: DeviceGoodbyeReason
}

/** Every request method with its params and result. Closed: adding one is a version change. */
export type DeviceRequestMap = {
  'device.register': { params: DeviceRegisterParams; result: DeviceRegisterResult }
  'device.lease.start': { params: DeviceLeaseStartParams; result: DeviceAck }
  'device.lease.cancel': { params: DeviceLeaseCancelParams; result: DeviceAck }
  'device.capabilities.refresh': { params: DeviceCapabilitiesRefreshParams; result: DeviceAck }
}

/** Every notification method with its params. Closed: adding one is a version change. */
export type DeviceNotificationMap = {
  'device.hello': DeviceHelloParams
  'device.heartbeat': DeviceHeartbeatParams
  'session.event': DeviceSessionEventParams
  'device.lease.end': DeviceLeaseEndParams
  'device.capabilities': DeviceCapabilitiesParams
  'device.goodbye': DeviceGoodbyeParams
}

/** One request as it appears on the wire, tagged by its method. */
export type DeviceRequestMessage = {
  [K in keyof DeviceRequestMap]: { method: K; params: DeviceRequestMap[K]['params'] }
}[keyof DeviceRequestMap]

/** One notification as it appears on the wire, tagged by its method. */
export type DeviceNotificationMessage = {
  [K in keyof DeviceNotificationMap]: { method: K; params: DeviceNotificationMap[K] }
}[keyof DeviceNotificationMap]

/** Every message of the protocol, discriminated by `method`. Closed: switches end in `assertNever`. */
export type DeviceMessage = DeviceRequestMessage | DeviceNotificationMessage

/** Every method name of the protocol. */
export type DeviceMethod = DeviceMessage['method']

/** Which end sends a message. */
export type DeviceMessageDirection = 'master-to-worker' | 'worker-to-master'

/**
 * The direction of every method, as data. Typed as a total `Record` over
 * {@link DeviceMethod}, so a method added to either map fails compilation here
 * until its direction is stated.
 */
export const DEVICE_MESSAGE_DIRECTIONS: Readonly<Record<DeviceMethod, DeviceMessageDirection>> = {
  'device.hello': 'master-to-worker',
  'device.register': 'worker-to-master',
  'device.heartbeat': 'worker-to-master',
  'device.lease.start': 'master-to-worker',
  'session.event': 'worker-to-master',
  'device.lease.end': 'worker-to-master',
  'device.lease.cancel': 'master-to-worker',
  'device.capabilities': 'worker-to-master',
  'device.capabilities.refresh': 'master-to-worker',
  'device.goodbye': 'worker-to-master',
}

/** Every method name, in handshake order, derived from the direction table. */
export const DEVICE_METHODS = Object.keys(DEVICE_MESSAGE_DIRECTIONS) as readonly DeviceMethod[]

/**
 * Mint a device id from a master-generated string.
 * @param value - the generated identity; the caller owns its uniqueness.
 * @returns the same string, branded so it cannot be confused with a lease id.
 */
export function deviceId(value: string): DeviceId {
  return value as DeviceId
}

/**
 * Mint a lease id from a master-generated string.
 * @param value - the generated identity; the caller owns its uniqueness.
 * @returns the same string, branded so it cannot be confused with a device id.
 */
export function leaseId(value: string): LeaseId {
  return value as LeaseId
}

/**
 * Check one capability declaration array whole, per the registration
 * contract: ids non-empty and unique, `detection` one of the two literals, and
 * a non-empty absolute `path` whenever `detection` is `path`. A worker may run
 * a different OS than the master, so both path flavours are accepted.
 *
 * There is deliberately no partial acceptance: a malformed declaration is a
 * misconfigured worker, and skipping the bad entry would hide it. The
 * declared parameter type is the worker's claim, not a guarantee — this runs
 * at a process boundary, so `detection` is re-checked against data.
 * @param harnesses - the declaration array from `device.register` or `device.capabilities`.
 * @returns the first violation as a message, or `null` when the array is admissible.
 */
export function harnessDeclarationProblem(harnesses: readonly HarnessDeclaration[]): string | null {
  const seen = new Set<string>()
  for (const harness of harnesses) {
    if (harness.id === '') return 'harness declaration has an empty id'
    if (seen.has(harness.id)) return `harness "${harness.id}" is declared more than once`
    seen.add(harness.id)
    if (!HARNESS_DETECTIONS.includes(harness.detection)) {
      return `harness "${harness.id}" declares an unknown detection ${JSON.stringify(harness.detection)}`
    }
    if (harness.detection !== 'path') continue
    if (harness.path === null || harness.path === '') {
      return `harness "${harness.id}" is path-detected but declares no path`
    }
    if (!posix.isAbsolute(harness.path) && !win32.isAbsolute(harness.path)) {
      return `harness "${harness.id}" declares a relative path ${JSON.stringify(harness.path)}`
    }
  }
  return null
}

/**
 * Fail loud on an inadmissible capability declaration.
 * @param harnesses - the declaration array from `device.register` or `device.capabilities`.
 * @throws {DeviceError} `E_CAPABILITY_INVALID` naming the first violation.
 */
export function assertHarnessDeclarations(harnesses: readonly HarnessDeclaration[]): void {
  const problem = harnessDeclarationProblem(harnesses)
  if (problem !== null) throw new DeviceError(problem, 'E_CAPABILITY_INVALID')
}

/**
 * Open one worker claim for display or for a scheduling hint. The wrapper is
 * erased, so this returns the stored value unchanged; its purpose is to make
 * every use of an unverified value an explicit, greppable act.
 * @param value - the opaque worker claim.
 * @returns the underlying value, which remains unverifiable evidence.
 */
export function revealReported<T>(value: Reported<T>): T {
  return value as unknown as T
}

/**
 * Build the reported half of a device record from one registration payload.
 * This is the single place a worker claim becomes a typed value, so the
 * {@link Reported} brand is applied exactly once, at the process boundary
 * where the claim arrives.
 * @param params - the worker's registration payload, already version-checked.
 * @param reportedAt - the MASTER's ISO receive time; the worker's own clock is never used.
 * @returns the reported half, with every worker-supplied field branded.
 */
export function reportedFactsFrom(params: DeviceRegisterParams, reportedAt: string): ReportedDeviceFacts {
  const claim = <T>(value: T): Reported<T> => value as unknown as Reported<T>
  return {
    reportedHostname: params.reportedHostname === '' ? null : claim(params.reportedHostname),
    reportedOs: params.os === '' ? null : claim(params.os),
    reportedArch: params.arch === '' ? null : claim(params.arch),
    reportedAgentVersion: claim(params.agentVersion),
    reportedProtocolVersion: claim(params.protocolVersion),
    reportedHarnesses: claim(params.harnesses),
    reportedConcurrency: claim(params.suggestedConcurrency),
    reportedAt,
  }
}
