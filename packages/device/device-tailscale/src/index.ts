/**
 * Master-side Service Provider for the device seam. Binds one TCP listener to
 * a tailnet address, identifies every peer through the Tailscale control
 * plane, admits it by a StableID allowlist or a one-time pairing code, and
 * persists the result to an atomically replaced registry file.
 *
 * Every deployment-varying value — the listen address and port, how whois is
 * reached, the heartbeat interval and miss tolerance, the lease lifetime cap,
 * the pairing-code lifetime, the registry location, and the harnesses this
 * master will dispatch — is a validated Config field. Misconfiguration that is
 * self-contained fails at load: binding a listener for tailnet workers to an
 * address outside the tailnet would publish it to whatever else can reach that
 * interface, which is not a mistake worth discovering at the first connection.
 *
 * This package uses named exports only; a default would hide its loader
 * metadata (see `docs/postmortem/0001-acp-default-export-drops-inject.md`).
 *
 * @module @deepseek-ai/dsh-device-tailscale
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { DeviceRegistry } from './registry.ts'
import { EnrollmentCodes } from './enrollment.ts'
import { TailscaleDeviceProvider } from './listener.ts'
import type { ListenerOptions } from './listener.ts'
import { WhoisResolver, cliWhoisSource, isTailnetAddress, localApiWhoisSource } from './whois.ts'

export { DeviceRegistry, REGISTRY_FORMAT_VERSION } from './registry.ts'
export { EnrollmentCodes } from './enrollment.ts'
export type { EnrollmentCode } from './enrollment.ts'
export {
  TailscaleDeviceProvider,
  adjudicateRegistration,
  checkedRegisterParams,
  partitionHarnesses,
  registrationErrorMessage,
} from './listener.ts'
export type { ListenerOptions, RegistrationContext, RegistrationOutcome } from './listener.ts'
export {
  WhoisResolver,
  cliWhoisSource,
  isTailnetAddress,
  localApiWhoisSource,
  normalizePeerAddress,
  parseWhoisResponse,
} from './whois.ts'
export type { WhoisSource } from './whois.ts'

export const name = 'device-tailscale'
export const inject = ['devices']

/** How the master reaches the local Tailscale daemon to identify a peer. */
export type WhoisTransport = 'cli' | 'local-api'

/** Config: where to listen, how to identify peers, and the operating parameters handed to each worker. */
export interface Config {
  /** Provider name on `ctx.devices`. */
  providerName: string
  /** Tailnet address to bind. Must be inside Tailscale's ranges; checked at load. */
  listenAddress: string
  /** Port to bind on that address. */
  listenPort: number
  /** Registry file holding the allowlist and every device record. */
  registryPath: string
  /**
   * How to reach the daemon. `cli` shells out to `tailscale whois --json` and
   * works everywhere; `local-api` speaks HTTP over the daemon's Unix socket,
   * which the macOS App Store build does not expose.
   */
  whoisTransport: WhoisTransport
  /** The `tailscale` executable, used when {@link Config.whoisTransport} is `cli`. */
  whoisCommand: string
  /** The daemon socket, required when {@link Config.whoisTransport} is `local-api`. */
  whoisLocalApiSocket?: string
  /** Bound on one whois lookup. */
  whoisTimeoutMs: number
  /** How long one address-to-node answer stays cached, so a reconnect storm is not one child process per socket. */
  whoisCacheTtlMs: number
  /** Interval the master requires between worker heartbeats. */
  heartbeatIntervalMs: number
  /** Missed heartbeats tolerated before the device is treated as offline. */
  missTolerance: number
  /** Master's cap on lease lifetime; a worker enforces the smaller of this and its own. */
  leaseTtlMs: number
  /** How long an issued pairing code stays usable. */
  enrollmentCodeTtlMs: number
  /** Concurrent leases a freshly enrolled device is allowed. */
  defaultConcurrencyLimit: number
  /** Harness ids this master will dispatch; empty accepts every harness a device declares. */
  dispatchableHarnesses: string[]
}

export const Config: z<Config> = z.object({
  providerName: z.string().default('tailscale'),
  listenAddress: z.string().required(),
  listenPort: z.number().step(1).min(1).max(65535).required(),
  registryPath: z.string().required(),
  whoisTransport: z.union(['cli', 'local-api'] as const).default('cli'),
  whoisCommand: z.string().default('tailscale'),
  whoisLocalApiSocket: z.string(),
  whoisTimeoutMs: z.number().step(1).min(1).default(5_000),
  whoisCacheTtlMs: z.number().step(1).min(1).default(300_000),
  heartbeatIntervalMs: z.number().step(1).min(1).default(15_000),
  missTolerance: z.number().step(1).min(1).default(3),
  leaseTtlMs: z.number().step(1).min(1).default(1_800_000),
  enrollmentCodeTtlMs: z.number().step(1).min(1).default(900_000),
  defaultConcurrencyLimit: z.number().step(1).min(1).default(1),
  dispatchableHarnesses: z.array(z.string()).default([]),
})

/**
 * Turn a validated Config into the listener's parameters, refusing at load
 * every combination the schema alone cannot express.
 * @param config - the plugin config after schemastery applied its defaults.
 * @returns the whois resolver and the listener options.
 * @throws {Error} when the listen address is not a tailnet address, or when
 *   the LocalAPI transport is selected without a socket path.
 */
function resolve(config: Config): { whois: WhoisResolver; options: ListenerOptions } {
  if (!isTailnetAddress(config.listenAddress)) {
    throw new Error(
      `device-tailscale listenAddress ${JSON.stringify(config.listenAddress)} is not a Tailscale address; `
      + 'the listener admits only tailnet peers, so binding it elsewhere would publish the port off the tailnet',
    )
  }
  if (config.whoisTransport === 'local-api' && (config.whoisLocalApiSocket ?? '') === '') {
    throw new Error('device-tailscale whoisTransport "local-api" requires whoisLocalApiSocket')
  }
  const source = config.whoisTransport === 'cli'
    ? cliWhoisSource(config.whoisCommand, config.whoisTimeoutMs)
    : localApiWhoisSource(config.whoisLocalApiSocket as string, config.whoisTimeoutMs)
  return {
    whois: new WhoisResolver(source, config.whoisCacheTtlMs),
    options: {
      providerName: config.providerName,
      listenAddress: config.listenAddress,
      listenPort: config.listenPort,
      heartbeatIntervalMs: config.heartbeatIntervalMs,
      missTolerance: config.missTolerance,
      leaseTtlMs: config.leaseTtlMs,
      defaultConcurrencyLimit: config.defaultConcurrencyLimit,
      dispatchableHarnesses: config.dispatchableHarnesses,
    },
  }
}

/**
 * Load the registry, bind the listener, and register the provider.
 * @param ctx - the plugin's Cordis context, carrying `ctx.devices`.
 * @param config - the validated plugin config.
 * @returns nothing, once the listener is bound and the provider resolvable.
 * @throws {Error} on misconfiguration, a damaged registry file, or a listen failure.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const { whois, options } = resolve(config)
  const registry = await DeviceRegistry.load(config.registryPath)
  const codes = new EnrollmentCodes(config.enrollmentCodeTtlMs)
  const provider = new TailscaleDeviceProvider(ctx, registry, whois, codes, options)
  const stop = await provider.listen()
  ctx.effect(() => stop, 'device-tailscale.listener')
  ctx.devices.registerProvider(provider)
}
