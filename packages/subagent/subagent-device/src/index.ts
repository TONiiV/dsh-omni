/**
 * Remote-device subagent backend: the model-facing way to send one task to
 * another machine. The child is a complete DeepSeek Harness runtime on a
 * tailnet worker, so this provider shares no Cordis context with it, advertises
 * no parent-enforced start capabilities, and never carries a credential — the
 * worker brings its own.
 *
 * Every refusal happens BEFORE any work leaves this machine. The contract has
 * no queue, no fallback device, and no task migration, so a dispatch that
 * cannot be made is a typed failure the delegating turn shows the model as a
 * failed tool result — which the tool layer logs, keeping the model-visible
 * and the recorded views identical. A refusal always names what the device
 * actually declared, because "no" without the inventory is a dead end for both
 * the model and the operator.
 *
 * Identity across the boundary: the worker's child runtime mints its own
 * session id, which never becomes a parent-side identity. The lease id is the
 * correlation on the wire AND the run id in the parent namespace.
 *
 * Named exports only; a default export would hide the loader metadata (see
 * `docs/postmortem/0001-acp-default-export-drops-inject.md`).
 *
 * @module @deepseek-ai/dsh-subagent-device
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { assertNever } from '@deepseek-ai/dsh-llm'
import { DeviceError, revealReported } from '@deepseek-ai/dsh-device'
import type {
  DeviceErrorCode,
  DeviceId,
  DeviceLease,
  DeviceLeaseOutcome,
  DeviceRecord,
  DeviceSelectRequest,
  DeviceSessionEventParams,
  LeaseId,
} from '@deepseek-ai/dsh-device'
import { SessionId } from '@deepseek-ai/dsh-session'
import { AssistantOutputFold, NO_START_CAPABILITIES, settleRunResult, subprocessRunHandle } from '@deepseek-ai/dsh-subagent'
import type {
  ResolvedSubagentStartRequest,
  SubagentCapabilities,
  SubagentProvider,
  SubagentResult,
  SubagentRun,
  SubagentStopReason,
} from '@deepseek-ai/dsh-subagent'

export const name = 'subagent-device'
export const inject = ['subagents', 'devices']

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * This provider leased one device for one delegation. Paired with
     * `subagent-device/dispatch-ended`; the pairing and the device identity
     * are what this package's invariant checks, because a dispatch that ends
     * on a device it never started on means two leases were confused.
     * @param leaseId - the lease the device accepted.
     * @param deviceId - the device executing it.
     * @mode emit
     */
    'subagent-device/dispatch-started'(leaseId: LeaseId, deviceId: DeviceId): void
    /**
     * One leased delegation settled.
     * @param leaseId - the lease that settled.
     * @param deviceId - the device it ran on.
     * @param outcome - the worker-reported terminal outcome, or `aborted` when the parent cancelled first.
     * @mode emit
     */
    'subagent-device/dispatch-ended'(leaseId: LeaseId, deviceId: DeviceId, outcome: string): void
  }
}

/** Config: which harness the remote work needs and how long it may run. */
export interface Config {
  /** Provider name on `ctx.subagents` (default `device`). */
  providerName: string
  /** Harness a leased device must provide, e.g. `claude-code`. */
  harnessId: string
  /** Restrict every delegation to one device; omitted means the device provider picks. */
  deviceId?: string
  /** Restrict every delegation to one registered device provider; omitted means every provider is tried. */
  deviceProvider?: string
  /** Lease lifetime requested from the worker; the worker enforces the smaller of this and its own cap. */
  ttlMs: number
  /** Working directory ON THE WORKER; omitted means the worker's configured default. */
  cwd?: string
}

export const Config: z<Config> = z.object({
  providerName: z.string().default('device'),
  harnessId: z.string().required(),
  deviceId: z.string(),
  deviceProvider: z.string(),
  ttlMs: z.number().default(30 * 60_000),
  cwd: z.string(),
})

/** Why a dispatch was refused, in the three pieces a caller has to show. */
export interface DispatchRefusal {
  /** The contract's failure code; route on this, never on {@link message}. */
  readonly code: DeviceErrorCode
  /**
   * The harness ids the refusal is about: what the named device declared, or —
   * when no device was named — every harness declared anywhere in the fleet.
   * Always present, including when it is empty: "this device declares nothing"
   * is the answer an operator needs.
   */
  readonly declaredHarnesses: readonly string[]
  /** The sentence the model and the user see, carrying {@link declaredHarnesses} in prose. */
  readonly message: string
}

/** The harness ids one device claims, opened explicitly because they are the device's own claim. */
function declaredHarnessesOf(record: DeviceRecord): string[] {
  if (record.reported === null) return []
  return revealReported(record.reported.reportedHarnesses).map(harness => harness.id)
}

/** One device rendered for a refusal message: name, state, and what it says it has. */
function describe(record: DeviceRecord): string {
  const declared = declaredHarnessesOf(record)
  const inventory = declared.length === 0 ? 'declares no harness' : `has: ${declared.join(', ')}`
  return `${record.verified.displayName} (${record.verified.state}, ${inventory})`
}

/** Refuse a named device that cannot take work right now, or `null` when it can. */
function refuseNamedDevice(record: DeviceRecord, requiredHarness: string): DispatchRefusal | null {
  const declared = declaredHarnessesOf(record)
  const { displayName, state, stateChangedAt, lastSeenAt } = record.verified
  switch (state) {
    case 'quarantined':
    case 'revoked':
      return {
        code: 'E_DEVICE_UNAVAILABLE',
        declaredHarnesses: declared,
        message: `Device "${displayName}" is ${state} since ${stateChangedAt} and an operator must clear it before it can `
          + `take work. Retrying will not help. It declares: ${declared.join(', ') || 'no harness'}.`,
      }
    case 'offline':
    case 'draining':
      return {
        code: 'E_DEVICE_OFFLINE',
        declaredHarnesses: declared,
        message: `Device "${displayName}" is ${state} (last seen ${lastSeenAt ?? 'never'}) and is not accepting work. `
          + `It declares: ${declared.join(', ') || 'no harness'}.`,
      }
    case 'ready':
      if (declared.includes(requiredHarness)) return null
      return {
        code: 'E_DEVICE_LACKS_HARNESS',
        declaredHarnesses: declared,
        message: `Device "${displayName}" does not provide harness "${requiredHarness}". `
          + `It declares: ${declared.join(', ') || 'no harness'}.`,
      }
    default:
      return assertNever(state, 'subagent-device named-device refusal')
  }
}

/**
 * Adjudicate one dispatch against the device registry BEFORE any wire message
 * is sent. Concurrency is not checked here — how many leases a device already
 * holds is the owning device provider's own state, and `ctx.devices.select`
 * raises `E_DEVICE_BUSY` for it.
 * @param devices - every known device, whatever its state.
 * @param request - the harness the work needs and any device restriction.
 * @returns the refusal to relay to the model, or `null` when the dispatch may proceed.
 */
export function refuseDispatch(
  devices: readonly DeviceRecord[],
  request: { readonly requiredHarness: string; readonly deviceId?: DeviceId },
): DispatchRefusal | null {
  if (request.deviceId !== undefined) {
    const named = devices.find(record => record.verified.deviceId === request.deviceId)
    if (named === undefined) {
      return {
        code: 'E_NO_CAPABLE_DEVICE',
        declaredHarnesses: [],
        message: `No device "${request.deviceId}" is enrolled. Known devices: ${devices.map(describe).join(', ') || 'none'}.`,
      }
    }
    return refuseNamedDevice(named, request.requiredHarness)
  }
  const capable = devices.some(record =>
    record.verified.state === 'ready' && declaredHarnessesOf(record).includes(request.requiredHarness))
  if (capable) return null
  return {
    code: 'E_NO_CAPABLE_DEVICE',
    declaredHarnesses: [...new Set(devices.flatMap(declaredHarnessesOf))],
    message: `No online device provides harness "${request.requiredHarness}". `
      + `Known devices: ${devices.map(describe).join(', ') || 'none'}.`,
  }
}

/**
 * Map a worker's terminal lease outcome to the seam's stop reason.
 * @param outcome - the outcome the worker reported.
 * @returns the harness equivalent; anything but a clean finish is a failure the
 *   consumer turns into an error tool result.
 */
export function deviceStopReason(outcome: DeviceLeaseOutcome): SubagentStopReason {
  switch (outcome) {
    case 'ok':
      return 'completed'
    case 'cancelled':
      return 'aborted'
    case 'expired':
    case 'failed':
      return 'error'
    default:
      return assertNever(outcome, 'subagent-device lease outcome')
  }
}

/** Flatten the delegating turn's prompt into the single task string a lease carries. */
function taskOf(prompt: ResolvedSubagentStartRequest['prompt']): string {
  const task = prompt.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n').trim()
  if (task === '') {
    throw new Error('subagent-device: a device lease carries only text; this delegation had none')
  }
  return task
}

/** The device provider. Advertises NO start-time capabilities: the child runs on another machine. */
class DeviceSubagentProvider implements SubagentProvider {
  readonly capabilities: SubagentCapabilities = NO_START_CAPABILITIES
  // Context contract: a leased worker starts fresh — no parent conversation crosses the tailnet.
  readonly inheritsParentContext = false

  constructor(readonly name: string, private readonly ctx: Context, private readonly config: Config) {}

  async start(request: ResolvedSubagentStartRequest): Promise<SubagentRun> {
    const deviceId = this.config.deviceId as DeviceId | undefined
    const selectRequest: DeviceSelectRequest = {
      requiredHarness: this.config.harnessId,
      ...deviceId === undefined ? {} : { deviceId },
      ...this.config.deviceProvider === undefined ? {} : { provider: this.config.deviceProvider },
    }
    const refusal = refuseDispatch(this.ctx.devices.devices(), {
      requiredHarness: this.config.harnessId,
      ...deviceId === undefined ? {} : { deviceId },
    })
    if (refusal !== null) throw new DeviceError(refusal.message, refusal.code)
    const task = taskOf(request.prompt)
    if (request.signal.aborted) throw new Error('subagent-device: the delegation was cancelled before any device was leased')

    const selection = this.ctx.devices.select(selectRequest)
    const fold = new AssistantOutputFold()
    const correlation: { leaseId: LeaseId | undefined } = { leaseId: undefined }
    const lease: DeviceLease = await this.ctx.devices.startLease(selection, {
      task,
      ttlMs: this.config.ttlMs,
      ...this.config.cwd === undefined ? {} : { cwd: this.config.cwd },
      onEvent: (event: DeviceSessionEventParams) => {
        // The worker's own session id is evidence, never identity: the lease
        // id is the only correlation, so a stray lease's events are dropped.
        if (correlation.leaseId !== undefined && event.leaseId !== correlation.leaseId) return
        fold.push(event.event)
      },
    })
    correlation.leaseId = lease.leaseId
    this.ctx.emit('subagent-device/dispatch-started', lease.leaseId, lease.deviceId)

    const flags = { cancelled: false }
    let signalCancelSettled!: () => void
    const cancelSettled = new Promise<void>((resolve) => { signalCancelSettled = resolve })
    const requestCancel = (): void => {
      if (flags.cancelled) return
      flags.cancelled = true
      lease.cancel('the delegating turn cancelled this device lease')
      signalCancelSettled()
    }
    const onAbort = (): void => { requestCancel() }
    request.signal.addEventListener('abort', onAbort, { once: true })

    const collectOutput = (): SubagentResult['output'] => fold.collect() ?? []
    const result = settleRunResult({
      attempt: async () => {
        const end = await Promise.race([lease.ended, cancelSettled.then(() => 'cancelled' as const)])
        if (end === 'cancelled') return { output: collectOutput(), stopReason: 'aborted' }
        return { output: collectOutput(), stopReason: deviceStopReason(end.outcome) }
      },
      collectOutput,
      cancelled: () => flags.cancelled,
      onError: (error, stopReason) => {
        this.ctx.logger.warn(`subagent-device "${this.name}": lease ${lease.leaseId} failed (${stopReason}): ${error.message}`)
      },
      signal: request.signal,
      onAbort,
    })
    void result.then((settled) => {
      this.ctx.emit('subagent-device/dispatch-ended', lease.leaseId, lease.deviceId, settled.stopReason)
    })

    return subprocessRunHandle({
      // The run id in the PARENT namespace is the lease id; the worker's own
      // session id stays on the worker.
      id: SessionId(lease.leaseId),
      result,
      signal: request.signal,
      onAbort,
      requestCancel,
      // Cancelling is fire-and-return by contract: the outcome still arrives
      // through `lease.ended`, and a disposing parent must not wait on a
      // machine that may already be gone.
      teardown: () => Promise.resolve(),
    })
  }
}

/**
 * Register the device-backed subagent provider.
 * @param ctx - context carrying the subagent and device services.
 * @param config - the required harness, device restriction, and lease lifetime.
 * @returns the exact Cordis effect disposer from the subagent registry.
 */
export function apply(ctx: Context, config: Config): () => void {
  if (config.harnessId === '') throw new Error('subagent-device: harnessId must name a harness')
  if (!Number.isFinite(config.ttlMs) || config.ttlMs <= 0) {
    throw new Error(`subagent-device: ttlMs must be a positive finite number, got ${config.ttlMs}`)
  }
  return ctx.subagents.registerProvider(new DeviceSubagentProvider(config.providerName, ctx, config))
}
