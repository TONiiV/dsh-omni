/** Package-owned device-provider registry invariants. @module @deepseek-ai/dsh-device/invariant */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantFailure, InvariantInstaller } from '@deepseek-ai/dsh-invariants'
import type { DeviceProvider } from './types.ts'

const PACKAGE_NAME = '@deepseek-ai/dsh-device'

/** Cordis companion plugin name. */
export const name = 'device-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/**
 * Install `DeviceRuntime`'s provider-registry checks. `DeviceRuntime.providers`
 * is the only mutable state this package owns — `device/provider-added` and
 * `device/provider-removed` are its authoritative event stream — so this
 * mirrors the registry half of every provider registry across the seams: a
 * name must be non-empty, added exactly once before removal, and never
 * removed while unregistered. The lifecycle state machine in `state.ts` is
 * deliberately not asserted here: `DEVICE_TRANSITIONS` is a fixed data table
 * with no runtime relationship of its own, and the row it governs is owned by
 * the (separate) master provider package, not by this Service Definition.
 */
const install: InvariantInstaller = Object.assign((ctx: Context, fail: InvariantFailure) => {
  const providers = new Set(ctx.devices.list())
  const staged = new WeakSet<DeviceProvider>()
  const stagedRemovals = new Set<string>()

  ctx.on('internal/dispatch', (_mode, eventName, args) => {
    if (eventName === 'device/provider-added') {
      const provider = args[0] as DeviceProvider
      if (provider.name.length === 0) fail('device provider names must be non-empty')
      if (providers.has(provider.name)) fail(`device/provider-added repeated ${JSON.stringify(provider.name)}`)
      staged.add(provider)
      return
    }
    if (eventName !== 'device/provider-removed') return
    const providerName = args[0] as string
    if (!providers.has(providerName)) fail(`device/provider-removed names unknown provider ${JSON.stringify(providerName)}`)
    stagedRemovals.add(providerName)
  }, { global: true })

  ctx.on('device/provider-added', (provider) => {
    /* v8 ignore next -- internal/dispatch stages the same provider object */
    if (!staged.delete(provider)) return
    providers.add(provider.name)
  }, { global: true })
  ctx.on('device/provider-removed', (providerName) => {
    /* v8 ignore next -- internal/dispatch stages the same provider name */
    if (!stagedRemovals.delete(providerName)) return
    providers.delete(providerName)
  }, { global: true })
}, { inject: ['devices'] })

/**
 * Register the device invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
