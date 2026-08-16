/**
 * Package-owned invariant companion for `@deepseek-ai/dsh-device-agent`: the
 * worker's lease ledger must stay one-to-one.
 *
 * The master cannot detect a broken ledger from its side — a lease reported
 * twice looks like two answers to one dispatch, and a lease never reported
 * looks like a network loss. Both are checkable here, against this package's
 * own authoritative lease event stream.
 *
 * @module @deepseek-ai/dsh-device-agent/invariant
 */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantFailure, InvariantInstaller } from '@deepseek-ai/dsh-invariants'
import type { LeaseId } from '@deepseek-ai/dsh-device'

const PACKAGE_NAME = '@deepseek-ai/dsh-device-agent'

/** Cordis companion plugin name. */
export const name = 'device-agent-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/** Track the worker's held leases and reject a ledger that stops being one-to-one. */
const install: InvariantInstaller = (ctx: Context, fail: InvariantFailure) => {
  const held = new Set<LeaseId>()
  const staged = new Set<LeaseId>()

  ctx.on('internal/dispatch', (_mode, eventName, args) => {
    if (eventName === 'device-agent/lease-started') {
      const leaseId = args[0] as LeaseId
      if (String(leaseId).length === 0) fail('a started lease must carry a non-empty lease id')
      if (held.has(leaseId)) fail(`lease ${JSON.stringify(leaseId)} started twice on this worker`)
      staged.add(leaseId)
      return
    }
    if (eventName !== 'device-agent/lease-ended') return
    const leaseId = args[0] as LeaseId
    if (!held.has(leaseId)) {
      fail(`lease ${JSON.stringify(leaseId)} reported an outcome without being started on this worker`)
    }
  }, { global: true })

  ctx.on('device-agent/lease-started', (leaseId) => {
    /* v8 ignore next -- internal/dispatch stages the same lease id */
    if (!staged.delete(leaseId)) return
    held.add(leaseId)
  }, { global: true })
  ctx.on('device-agent/lease-ended', (leaseId) => { held.delete(leaseId) }, { global: true })
}

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
