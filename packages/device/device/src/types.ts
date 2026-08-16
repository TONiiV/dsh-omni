/**
 * Pure types of the Devices layer: the branded cross-boundary ids, the
 * two-half device record, and the Service Definition's provider and dispatch
 * types. No runtime code lives here; id factories and payload constructors
 * live in `./protocol.ts`.
 *
 * The record is split so that a worker-supplied value cannot reach an
 * authorization decision by accident. Every field a worker reports is typed
 * {@link Reported}, a compile-time-only brand that no plain `string`,
 * `number`, or array accepts, and that no verified field accepts either. The
 * two halves also carry disjoint field names, so neither half substitutes for
 * the other. Reported values are legitimate for display and scheduling hints;
 * they are never identity, routing, or admission evidence.
 *
 * @module @deepseek-ai/dsh-device/types
 */

import type { Branded } from '@deepseek-ai/dsh-brand'
import type { DeviceLeaseEndParams, DeviceSessionEventParams } from './protocol.ts'

/** Master-issued device primary key, minted once when a device is enrolled. */
export type DeviceId = Branded<'DeviceId'>

/** Master-issued identity of one dispatched unit of work on one device. */
export type LeaseId = Branded<'LeaseId'>

declare const REPORTED: unique symbol

/**
 * A value the worker self-reported, held opaquely: the stored value is `T`
 * verbatim (the wrapper is erased, so the durable record stays flat JSON), but
 * the type is deliberately NOT assignable to `T`. A worker claim therefore
 * cannot land in a verified field, be compared against one, or be passed to an
 * authorization decision by accident.
 *
 * Construction happens once, at the process boundary where the claim arrives
 * (`reportedFactsFrom`); reading takes an explicit `revealReported`, which
 * makes every use of an unverifiable value a visible call site rather than a
 * property access nobody notices.
 */
export type Reported<T> = { readonly [REPORTED]: T }

/** Persisted lifecycle state of one enrolled device. */
export type DeviceState = 'offline' | 'ready' | 'draining' | 'quarantined' | 'revoked'

/** How the worker found one harness on its own machine. */
export type HarnessDetection = 'path' | 'in-process'

/** One harness a worker claims it can launch. Worker-supplied, therefore unverifiable. */
export interface HarnessDeclaration {
  /** Deployment-chosen harness identity, e.g. `claude-code`; unique within one declaration array. */
  readonly id: string
  /** Whether the harness is an executable on `PATH` or runs inside the worker process. */
  readonly detection: HarnessDetection
  /** Absolute path when `detection` is `path`; `null` for `in-process`. */
  readonly path: string | null
  /** First line of the harness's own version output verbatim, or `null` when it could not be read. */
  readonly version: string | null
  /** ISO timestamp of the worker's probe, for display only; never a freshness judgement. */
  readonly probedAt: string
}

/**
 * The half of a device record written only by the master, from the Tailscale
 * control plane or from the master's own observations. This is the ONLY half
 * an authorization, routing, or de-duplication decision may read.
 */
export interface VerifiedDeviceFacts {
  /** Primary key. */
  readonly deviceId: DeviceId
  /** Tailscale control-plane node id; the sole allowlist key, stable across node-key rotation. */
  readonly tsStableID: string
  /** Tailscale account that owns the node, re-checked on every registration. */
  readonly tsUserLogin: string
  /** Current node key, audit trail only — it rotates, so it is never a comparison key. */
  readonly tsNodeKey: string | null
  /** MagicDNS name, for display; addressing decisions do not read it. */
  readonly tsDnsName: string | null
  /** Tailnet address of the most recent registration that passed whois verification. */
  readonly lastVerifiedAddr: string | null
  /** Human-entered name. Never derived from a reported hostname. */
  readonly displayName: string
  /** Lifecycle state; transitions are the ones in `DEVICE_TRANSITIONS`. */
  readonly state: DeviceState
  /** ISO timestamp of the last state transition. */
  readonly stateChangedAt: string
  /** ISO arrival time of the last heartbeat as measured by the master; the only liveness evidence. */
  readonly lastSeenAt: string | null
  /** Master-decided cap on concurrently active leases; a worker's suggestion never overrides it. */
  readonly concurrencyLimit: number
  /** ISO timestamp at which the enrollment code was redeemed. */
  readonly pairedAt: string
  /** Operator who redeemed the enrollment code, when recorded. */
  readonly pairedBy: string | null
  /** ISO timestamp of revocation. */
  readonly revokedAt: string | null
  /** Operator-supplied revocation reason. */
  readonly revokeReason: string | null
}

/**
 * The half of a device record supplied by the worker. Every field is
 * forgeable: a phone and a tablet on the same tailnet both report
 * `localhost`. Use it for display and scheduling hints only.
 */
export interface ReportedDeviceFacts {
  /** Worker-claimed hostname; UI subtitle only, never a match key. */
  readonly reportedHostname: Reported<string> | null
  /** Worker-claimed operating system; scheduling hint only. */
  readonly reportedOs: Reported<string> | null
  /** Worker-claimed CPU architecture; scheduling hint only. */
  readonly reportedArch: Reported<string> | null
  /** Worker agent version; a false value causes a run-time failure, not an authorization failure. */
  readonly reportedAgentVersion: Reported<string>
  /** Protocol version the worker speaks; a mismatch fails the handshake loudly. */
  readonly reportedProtocolVersion: Reported<number>
  /** Harnesses the worker claims; a false claim surfaces as a lease failure and a capability retraction. */
  readonly reportedHarnesses: Reported<readonly HarnessDeclaration[]>
  /** Worker-suggested concurrency; advisory only. */
  readonly reportedConcurrency: Reported<number> | null
  /** ISO time the MASTER received this report; deliberately not the worker's clock, so it is unbranded. */
  readonly reportedAt: string
}

/**
 * One enrolled device. `reported` is absent until the device completes its
 * first registration; busy/idle is not stored because it is a function of the
 * active lease count and {@link VerifiedDeviceFacts.concurrencyLimit}.
 */
export interface DeviceRecord {
  /** Master-written half; the only admissible input to authorization and routing. */
  readonly verified: VerifiedDeviceFacts
  /** Worker-written half, absent before the first successful registration. */
  readonly reported: ReportedDeviceFacts | null
}

/** What a dispatch caller needs from a device before any work is sent. */
export interface DeviceSelectRequest {
  /** Harness the work needs; a device must have declared and had it accepted. */
  readonly requiredHarness: string
  /** Restrict the choice to one device; absent means the provider picks. */
  readonly deviceId?: DeviceId
  /** Restrict the choice to one registered provider; absent means every provider is tried in registration order. */
  readonly provider?: string
}

/** A device adjudicated fit for one dispatch, before any wire message is sent. */
export interface DeviceSelection {
  /** Provider that owns the device's connection and registry row. */
  readonly provider: string
  /** The chosen device. */
  readonly deviceId: DeviceId
  /** Harness the lease will launch on that device. */
  readonly harnessId: string
}

/** One unit of work to run on a selected device. */
export interface DeviceLeaseSpec {
  /** Prompt or input content handed to the harness; the skeleton transfers no files. */
  readonly task: string
  /** Working directory on the WORKER; absent means the worker's own configured default. */
  readonly cwd?: string
  /** Caller-decided lifetime; the worker enforces the smaller of this and its own configured cap. */
  readonly ttlMs: number
  /**
   * Receives every session event the worker streams for this lease, in
   * arrival order, until the lease ends.
   * @param event - one worker session event tagged with its lease id.
   */
  onEvent(event: DeviceSessionEventParams): void
}

/** A dispatched lease, owned by the caller until it settles. */
export interface DeviceLease {
  /** Master-issued identity of this dispatch. */
  readonly leaseId: LeaseId
  /** Device executing it. */
  readonly deviceId: DeviceId
  /** Settles with the worker-reported outcome; the skeleton never re-dispatches to another device. */
  readonly ended: Promise<DeviceLeaseEndParams>
  /**
   * Ask the worker to stop this lease. Fire-and-return: the outcome still
   * arrives through {@link DeviceLease.ended}.
   * @param reason - operator- or caller-supplied reason, relayed to the worker.
   */
  cancel(reason: string): void
}

/**
 * One transport-and-registry implementation behind `ctx.devices`. The
 * provider owns connections, whois verification, the registry rows, and the
 * enrollment codes; the Service Definition owns only the naming, the wire
 * types, the error codes, and the state machine.
 */
export interface DeviceProvider {
  /** Registry key; registering a second provider under the same name fails loud. */
  readonly name: string
  /**
   * Snapshot every device this provider knows, whatever its state.
   * @returns the provider's device rows, for display and diagnostics.
   */
  devices(): readonly DeviceRecord[]
  /**
   * Adjudicate one dispatch before any wire message is sent. The skeleton
   * neither queues nor re-dispatches: an unfit request fails here.
   * @param request - the required harness and any device or provider restriction.
   * @returns the device chosen for this dispatch.
   * @throws {DeviceError} with `E_NO_CAPABLE_DEVICE`, `E_DEVICE_OFFLINE`,
   *   `E_DEVICE_LACKS_HARNESS`, `E_DEVICE_UNAVAILABLE`, or `E_DEVICE_BUSY`.
   */
  select(request: DeviceSelectRequest): DeviceSelection
  /**
   * Send one adjudicated selection to its worker as a lease.
   * @param selection - a selection this provider returned.
   * @param spec - the work, its working directory, its lifetime, and the event sink.
   * @returns the dispatched lease once the worker has accepted it.
   */
  startLease(selection: DeviceSelection, spec: DeviceLeaseSpec): Promise<DeviceLease>
}
