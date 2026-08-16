/**
 * Package-owned invariant companion for `@deepseek-ai/dsh-subagent-device`:
 * one delegation, one lease, one device.
 *
 * The provider keys everything by lease id — the fold that becomes the model's
 * answer, the settlement, and the cancel. If a settled dispatch ever named a
 * device other than the one it leased, two delegations swapped answers, and
 * neither the master's registry nor the worker could notice. That relation
 * lives in this package's own dispatch event stream, so it is checked here.
 *
 * @module @deepseek-ai/dsh-subagent-device/invariant
 */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantFailure, InvariantInstaller } from '@deepseek-ai/dsh-invariants'
import type { DeviceId, LeaseId } from '@deepseek-ai/dsh-device'

const PACKAGE_NAME = '@deepseek-ai/dsh-subagent-device'

/** Cordis companion plugin name. */
export const name = 'subagent-device-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/** Track in-flight leased delegations and reject an end that does not match its start. */
const install: InvariantInstaller = (ctx: Context, fail: InvariantFailure) => {
  const dispatched = new Map<LeaseId, DeviceId>()
  const staged = new Map<LeaseId, DeviceId>()

  ctx.on('internal/dispatch', (_mode, eventName, args) => {
    if (eventName === 'subagent-device/dispatch-started') {
      const [leaseId, deviceId] = args as [LeaseId, DeviceId]
      if (String(leaseId).length === 0 || String(deviceId).length === 0) {
        fail('a leased delegation must carry a non-empty lease id and device id')
      }
      if (dispatched.has(leaseId)) fail(`lease ${JSON.stringify(leaseId)} was dispatched twice`)
      staged.set(leaseId, deviceId)
      return
    }
    if (eventName !== 'subagent-device/dispatch-ended') return
    const [leaseId, deviceId] = args as [LeaseId, DeviceId]
    const startedOn = dispatched.get(leaseId)
    if (startedOn === undefined) fail(`lease ${JSON.stringify(leaseId)} settled without being dispatched`)
    if (startedOn !== deviceId) {
      fail(`lease ${JSON.stringify(leaseId)} settled on device ${JSON.stringify(deviceId)} but was leased from ${JSON.stringify(startedOn)}`)
    }
  }, { global: true })

  ctx.on('subagent-device/dispatch-started', (leaseId, deviceId) => {
    /* v8 ignore next -- internal/dispatch stages the same lease id */
    if (staged.get(leaseId) !== deviceId) return
    staged.delete(leaseId)
    dispatched.set(leaseId, deviceId)
  }, { global: true })
  ctx.on('subagent-device/dispatch-ended', (leaseId) => { dispatched.delete(leaseId) }, { global: true })
}

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
