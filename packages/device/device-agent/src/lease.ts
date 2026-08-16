/**
 * The worker's lease table: what is running, how long it may run, and the one
 * terminal report each lease produces.
 *
 * Two rules from the contract live here rather than in the connection. First,
 * the lifetime a lease actually gets is the SMALLER of the master's `ttlMs`
 * and the worker's own configured cap, and the timer keeps running while the
 * master is unreachable — an unsupervised agent with real side effects is the
 * failure this layer refuses to allow. Second, every lease reports exactly one
 * {@link DeviceLeaseEndParams}, so a lease that expires or is cancelled is
 * never also reported as a failure.
 *
 * Executing the harness itself is NOT here: the executor is supplied by the
 * plugin, which owns the child runtime, its credentials, and its session
 * events. This module owns only the lease lifecycle and the lease correlation
 * added to every forwarded event.
 *
 * @module @deepseek-ai/dsh-device-agent/lease
 */

import { assertNever } from '@deepseek-ai/dsh-llm'
import type {
  DeviceLeaseEndParams,
  DeviceLeaseProgress,
  DeviceLeaseStartParams,
  DeviceSessionEventParams,
  LeaseId,
} from '@deepseek-ai/dsh-device'
import type { SessionEventNotification } from '@deepseek-ai/dsh-sdk-protocol'

/** Failure code reported for a lease whose executor threw something that is not a device failure. */
export const LEASE_FAILURE_CODE = 'E_LEASE_FAILED'

/** What the worker is doing with a lease, as reported in each heartbeat. */
export type LeasePhase = 'running' | 'stopping'

/** What the plugin's executor receives for one lease. */
export interface LeaseExecutorContext {
  /** The master's dispatch, verbatim. */
  readonly params: DeviceLeaseStartParams
  /** Fires when the lease is cancelled by the master or expires on this worker. */
  readonly signal: AbortSignal
  /**
   * Forward one event from the worker's own session log to the master. The
   * lease correlation is added by the table, so the executor passes the
   * runtime's payload unchanged.
   * @param event - one `session.event` payload from the worker-side runtime.
   */
  readonly emit: (event: SessionEventNotification) => void
}

/**
 * Run one lease to completion.
 * @param context - the dispatch, its cancellation signal, and the event sink.
 * @returns when the work finished; a rejection becomes a `failed` outcome.
 */
export type LeaseExecutor = (context: LeaseExecutorContext) => Promise<void>

/** Where the table's wire output goes. */
export interface LeaseSink {
  /**
   * One lease-tagged session event, ready to send as `session.event`.
   * @param params - the forwarded event with its lease correlation.
   */
  event(params: DeviceSessionEventParams): void
  /**
   * One lease's single terminal report. Delivery is the sink's problem: a
   * disconnected worker holds it until it re-registers.
   * @param params - the lease's terminal outcome.
   */
  end(params: DeviceLeaseEndParams): void
}

/** How one lease finished, before it becomes a wire report. */
type LeaseSettlement =
  | { readonly kind: 'ok' }
  | { readonly kind: 'cancelled'; readonly reason: string }
  | { readonly kind: 'expired'; readonly ttlMs: number }
  | { readonly kind: 'failed'; readonly code: string; readonly message: string }

/**
 * The lifetime a lease actually gets. The master caps it and so does the
 * worker; the worker enforces whichever is smaller, so neither end can hand a
 * runaway lease an unbounded life.
 * @param requestedMs - the master's `ttlMs` for this lease.
 * @param capMs - the worker's own configured maximum.
 * @returns the smaller of the two.
 * @throws {RangeError} when either bound is not a positive finite number.
 */
export function effectiveLeaseTtlMs(requestedMs: number, capMs: number): number {
  for (const [label, value] of [['ttlMs', requestedMs], ['leaseTtlMs', capMs]] as const) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new RangeError(`device-agent: ${label} must be a positive finite number, got ${value}`)
    }
  }
  return Math.min(requestedMs, capMs)
}

/**
 * Turn one settlement into the lease's single wire report.
 * @param leaseId - the lease that ended.
 * @param settlement - how it ended.
 * @returns the `device.lease.end` payload, with `error` present exactly when the outcome is not `ok`.
 */
export function leaseEndParams(leaseId: LeaseId, settlement: LeaseSettlement): DeviceLeaseEndParams {
  switch (settlement.kind) {
    case 'ok':
      return { leaseId, outcome: 'ok' }
    case 'cancelled':
      return { leaseId, outcome: 'cancelled', error: { code: 'E_LEASE_CANCELLED', message: settlement.reason } }
    case 'expired':
      return {
        leaseId,
        outcome: 'expired',
        error: { code: 'E_LEASE_EXPIRED', message: `lease exceeded its ${settlement.ttlMs}ms lifetime on this worker` },
      }
    case 'failed':
      return { leaseId, outcome: 'failed', error: { code: settlement.code, message: settlement.message } }
    default:
      return assertNever(settlement, 'device-agent lease settlement')
  }
}

/** One lease the worker currently holds. */
interface ActiveLease {
  phase: LeasePhase
  readonly abort: AbortController
  readonly expiry: ReturnType<typeof setTimeout>
  settlement: LeaseSettlement | undefined
}

/** How the table reaches the outside world. */
export interface LeaseTableOptions {
  /** Where forwarded events and terminal reports go. */
  readonly sink: LeaseSink
  /** Runs the work for one lease. */
  readonly executor: LeaseExecutor
  /** The worker's own maximum lease lifetime, from Config. */
  readonly leaseTtlMs: number
}

/** The leases this worker currently holds, and the lifetime rules they run under. */
export class LeaseTable {
  private readonly leases = new Map<LeaseId, ActiveLease>()

  constructor(private readonly options: LeaseTableOptions) {}

  /**
   * Accept one dispatch and start running it. Returning is the acceptance the
   * master's `device.lease.start` request is waiting for; the outcome arrives
   * later as `device.lease.end`.
   * @param params - the master's dispatch.
   * @throws {Error} when the lease id is already active — a repeated id would
   *   make two runs share one terminal report.
   */
  start(params: DeviceLeaseStartParams): void {
    if (this.leases.has(params.leaseId)) {
      throw new Error(`device-agent: lease ${params.leaseId} is already running on this worker`)
    }
    const ttlMs = effectiveLeaseTtlMs(params.ttlMs, this.options.leaseTtlMs)
    const abort = new AbortController()
    const expiry = setTimeout(() => { this.stop(params.leaseId, { kind: 'expired', ttlMs }) }, ttlMs)
    expiry.unref()
    const lease: ActiveLease = { phase: 'running', abort, expiry, settlement: undefined }
    this.leases.set(params.leaseId, lease)
    const context: LeaseExecutorContext = {
      params,
      signal: abort.signal,
      emit: (event) => { this.options.sink.event({ ...event, leaseId: params.leaseId }) },
    }
    void this.options.executor(context).then(
      () => { this.settle(params.leaseId, { kind: 'ok' }) },
      (error: unknown) => { this.settle(params.leaseId, failureOf(error)) },
    )
  }

  /**
   * Stop one lease on the master's instruction. The terminal report still
   * arrives through the sink once the executor unwinds.
   * @param leaseId - the lease to stop.
   * @param reason - the master's reason, relayed into this worker's report.
   */
  cancel(leaseId: LeaseId, reason: string): void {
    this.stop(leaseId, { kind: 'cancelled', reason })
  }

  /**
   * Stop every lease, for worker shutdown.
   * @param reason - why the worker is stopping them.
   */
  stopAll(reason: string): void {
    for (const leaseId of [...this.leases.keys()]) this.cancel(leaseId, reason)
  }

  /**
   * The lease list carried by each heartbeat.
   * @returns one entry per held lease, in start order.
   */
  progress(): DeviceLeaseProgress[] {
    return [...this.leases].map(([leaseId, lease]) => ({ leaseId, phase: lease.phase }))
  }

  /** Begin stopping a lease and remember why, so the executor's own outcome cannot overwrite it. */
  private stop(leaseId: LeaseId, settlement: LeaseSettlement): void {
    const lease = this.leases.get(leaseId)
    if (lease === undefined || lease.settlement !== undefined) return
    lease.settlement = settlement
    lease.phase = 'stopping'
    lease.abort.abort()
  }

  /** Report one lease exactly once and forget it. */
  private settle(leaseId: LeaseId, settlement: LeaseSettlement): void {
    const lease = this.leases.get(leaseId)
    /* v8 ignore next -- a lease is deleted only here, and the executor settles once */
    if (lease === undefined) return
    clearTimeout(lease.expiry)
    this.leases.delete(leaseId)
    this.options.sink.end(leaseEndParams(leaseId, lease.settlement ?? settlement))
  }
}

/** Classify an executor rejection: a failure the worker can name, else the generic lease failure. */
function failureOf(error: unknown): LeaseSettlement {
  const code = typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : LEASE_FAILURE_CODE
  return { kind: 'failed', code, message: error instanceof Error ? error.message : String(error) }
}
