/**
 * Package-owned invariants tying this provider's connection stream to the
 * registry rows it writes.
 *
 * The relation checked is the one the rest of the layer depends on and cannot
 * see: a device is dispatchable exactly while it has one live connection. Both
 * halves are owned here — `device-tailscale/connected` and
 * `device-tailscale/disconnected` are this package's authoritative record of
 * which workers are attached, and the enrolled rows come from the registry
 * behind `ctx.devices`. A device announced as connected while its row is not
 * `ready`, a second connection for a device already attached, or a disconnect
 * for a device that was never attached would each silently misroute dispatch.
 *
 * @module @deepseek-ai/dsh-device-tailscale/invariant
 */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantFailure, InvariantInstaller } from '@deepseek-ai/dsh-invariants'
import type { DeviceId, DeviceRecord } from '@deepseek-ai/dsh-device'
import type {} from './listener.ts'

const PACKAGE_NAME = '@deepseek-ai/dsh-device-tailscale'

/** Cordis companion plugin name. */
export const name = 'device-tailscale-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/** Assert that an announced connection matches an enrolled, dispatchable row. */
function validateConnect(ctx: Context, record: DeviceRecord, live: ReadonlySet<DeviceId>, fail: InvariantFailure): void {
  const { deviceId, state } = record.verified
  if (live.has(deviceId)) {
    fail(`device-tailscale/connected repeated device ${JSON.stringify(deviceId)} with no disconnect between`)
  }
  if (state !== 'ready') {
    fail(`device-tailscale/connected announced device ${JSON.stringify(deviceId)} in state ${JSON.stringify(state)}`)
  }
  if (!ctx.devices.devices().some(known => known.verified.deviceId === deviceId)) {
    fail(`device-tailscale/connected announced device ${JSON.stringify(deviceId)} that no provider registry holds`)
  }
}

/** Install the connection/registry correspondence checks. */
const install: InvariantInstaller = Object.assign((ctx: Context, fail: InvariantFailure) => {
  const live = new Set<DeviceId>()
  const stagedConnects = new WeakSet<DeviceRecord>()
  const stagedDisconnects = new Set<DeviceId>()

  ctx.on('internal/dispatch', (_mode, eventName, args) => {
    if (eventName === 'device-tailscale/connected') {
      const record = args[0] as DeviceRecord
      validateConnect(ctx, record, live, fail)
      stagedConnects.add(record)
      return
    }
    if (eventName !== 'device-tailscale/disconnected') return
    const deviceId = args[0] as DeviceId
    if (!live.has(deviceId)) {
      fail(`device-tailscale/disconnected names device ${JSON.stringify(deviceId)} that was not connected`)
    }
    stagedDisconnects.add(deviceId)
  }, { global: true })

  ctx.on('device-tailscale/connected', (record) => {
    /* v8 ignore next -- internal/dispatch stages the same record object */
    if (!stagedConnects.delete(record)) return
    live.add(record.verified.deviceId)
  }, { global: true })
  ctx.on('device-tailscale/disconnected', (deviceId) => {
    /* v8 ignore next -- internal/dispatch stages the same device id */
    if (!stagedDisconnects.delete(deviceId)) return
    live.delete(deviceId)
  }, { global: true })
}, { inject: ['devices'] })

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
