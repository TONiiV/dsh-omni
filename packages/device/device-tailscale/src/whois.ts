/**
 * Step 0 and step 1 of the handshake: deciding whether a peer address is a
 * tailnet address at all, and asking the local Tailscale daemon who owns it.
 *
 * Neither step reads a message from the peer, and neither may be replaced by
 * one. The trust model rests entirely on the peer address having been
 * authenticated by WireGuard before any byte reached this process, so the only
 * admissible identity source is the control plane's answer about that address.
 * Nothing derived from `Node.Hostinfo` is extracted here: `OS` and `Hostname`
 * are device self-reports that the control plane never checks, and an iPhone
 * and an iPad on the same tailnet both report `localhost`.
 *
 * @module @deepseek-ai/dsh-device-tailscale/whois
 */

import { execFile } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { BlockList, isIP } from 'node:net'
import { TAILNET_IPV4_CIDR, TAILNET_IPV6_PREFIX } from '@deepseek-ai/dsh-device'
import type { RegistrationIdentity } from '@deepseek-ai/dsh-device'

/** Prefix Node reports for an IPv4 peer accepted on a dual-stack listening socket. */
const V4_MAPPED_PREFIX = '::ffff:'

/**
 * The admissible source ranges, built from the Service Definition's constants
 * rather than restated, so a protocol change moves them in one place.
 */
const TAILNET = ((): BlockList => {
  const split = (cidr: string): [string, number] => {
    const slash = cidr.lastIndexOf('/')
    return [cidr.slice(0, slash), Number(cidr.slice(slash + 1))]
  }
  const block = new BlockList()
  block.addSubnet(...split(TAILNET_IPV4_CIDR), 'ipv4')
  block.addSubnet(...split(TAILNET_IPV6_PREFIX), 'ipv6')
  return block
})()

/**
 * Normalize a socket peer address to the form `whois` and the block list take:
 * an IPv4-mapped IPv6 address becomes its IPv4 form, and an IPv6 zone suffix
 * is dropped.
 * @param address - `socket.remoteAddress`, or any address to be checked.
 * @returns the bare address, or `null` when it is not an IP address at all.
 */
export function normalizePeerAddress(address: string | undefined): string | null {
  if (address === undefined || address === '') return null
  const unmapped = address.startsWith(V4_MAPPED_PREFIX) ? address.slice(V4_MAPPED_PREFIX.length) : address
  const zone = unmapped.indexOf('%')
  const bare = zone < 0 ? unmapped : unmapped.slice(0, zone)
  return isIP(bare) === 0 ? null : bare
}

/**
 * Whether an address falls inside Tailscale's assigned ranges. A connection
 * from outside them is closed before any message is read, because an address
 * outside the tailnet was never authenticated by WireGuard.
 * @param address - a normalized peer address.
 * @returns true when the address is inside the IPv4 CGNAT range or the IPv6 ULA prefix.
 */
export function isTailnetAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 4) return TAILNET.check(address, 'ipv4')
  if (family === 6) return TAILNET.check(address, 'ipv6')
  return false
}

/**
 * Read the control-plane identity out of one `tailscale whois --json`
 * response. This is a process boundary carrying attacker-influenced JSON, so
 * every field is checked rather than trusted from a cast.
 *
 * `Node.Hostinfo` is deliberately never read: everything in it is a device
 * self-report, and a value that entered the verified half from there would
 * defeat the whole two-half record.
 * @param raw - the whois response body verbatim.
 * @param remoteAddr - the peer address the lookup was made for.
 * @returns the verified identity of the node behind that address.
 * @throws {Error} when the response is not JSON or lacks a usable StableID or login name.
 */
export function parseWhoisResponse(raw: string, remoteAddr: string): RegistrationIdentity {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`tailscale whois for ${remoteAddr} returned non-JSON output`, { cause: error })
  }
  const body = parsed as { Node?: Record<string, unknown>; UserProfile?: Record<string, unknown> } | null
  const node = body?.Node
  const profile = body?.UserProfile
  const tsStableID = readString(node?.StableID)
  const tsUserLogin = readString(profile?.LoginName)
  if (tsStableID === null) throw new Error(`tailscale whois for ${remoteAddr} returned no Node.StableID`)
  if (tsUserLogin === null) throw new Error(`tailscale whois for ${remoteAddr} returned no UserProfile.LoginName`)
  return {
    tsStableID,
    tsUserLogin,
    tsNodeKey: readString(node?.Key),
    tsDnsName: readString(node?.Name),
    remoteAddr,
  }
}

/** Read a non-empty string field, treating every other JSON value as absent. */
function readString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

/** One way of asking the local Tailscale daemon who owns an address. */
export interface WhoisSource {
  /**
   * Look one address up.
   * @param address - a normalized tailnet peer address.
   * @returns the raw whois response body.
   */
  lookup(address: string): Promise<string>
}

/**
 * Ask through the `tailscale` CLI. This is the portable source: the macOS App
 * Store build exposes no LocalAPI socket at either standard path, while its
 * CLI works normally.
 * @param command - the `tailscale` executable to run.
 * @param timeoutMs - how long one lookup may take before the child is killed.
 * @returns a source that shells out once per uncached address.
 */
export function cliWhoisSource(command: string, timeoutMs: number): WhoisSource {
  return {
    lookup: address => new Promise((resolve, reject) => {
      execFile(command, ['whois', '--json', address], { timeout: timeoutMs }, (error, stdout) => {
        if (error) reject(new Error(`${command} whois ${address} failed: ${error.message}`, { cause: error }))
        else resolve(stdout)
      })
    }),
  }
}

/**
 * Ask through the tailscaled LocalAPI over its Unix socket. Available where
 * the daemon exposes one — typically Linux at `/var/run/tailscaled.socket`.
 * @param socketPath - the daemon's Unix domain socket.
 * @param timeoutMs - how long one lookup may take before the request is aborted.
 * @returns a source that makes one local HTTP request per uncached address.
 */
export function localApiWhoisSource(socketPath: string, timeoutMs: number): WhoisSource {
  return {
    lookup: address => new Promise((resolve, reject) => {
      const call = httpRequest({
        socketPath,
        path: `/localapi/v0/whois?addr=${encodeURIComponent(address)}`,
        headers: { Host: 'local-tailscaled.sock' },
        timeout: timeoutMs,
      }, (response) => {
        let body = ''
        response.setEncoding('utf8')
        response.on('data', (chunk: string) => { body += chunk })
        response.on('end', () => {
          if (response.statusCode === 200) resolve(body)
          else reject(new Error(`tailscaled LocalAPI whois ${address} returned HTTP ${String(response.statusCode)}`))
        })
      })
      call.on('timeout', () => { call.destroy(new Error(`tailscaled LocalAPI whois ${address} timed out`)) })
      call.on('error', reject)
      call.end()
    }),
  }
}

interface CacheEntry {
  readonly identity: RegistrationIdentity
  readonly expiresAt: number
}

/**
 * Address-keyed whois cache in front of a {@link WhoisSource}.
 *
 * Without it every inbound connection forks a `tailscale` child, which is
 * exactly the wrong behavior during a reconnect storm — every worker retrying
 * at once is the moment the master can least afford one process per socket.
 * Concurrent lookups of the same address share one in-flight call for the same
 * reason.
 *
 * Entries expire on a configured TTL and are otherwise kept. A tailnet address
 * is assigned by the control plane and stays with its node for the node's
 * lifetime, so the only way a cached answer becomes wrong is a node being
 * deleted and its address later reassigned — an operator action, bounded by
 * the TTL. Nothing a peer sends can extend or refresh an entry, and a refused
 * handshake evicts one through {@link WhoisResolver.invalidate} so an operator
 * fixing a device's Tailscale account does not have to wait out the TTL.
 */
export class WhoisResolver {
  private readonly cache = new Map<string, CacheEntry>()
  private readonly inFlight = new Map<string, Promise<RegistrationIdentity>>()

  /**
   * @param source - how to reach the local Tailscale daemon.
   * @param ttlMs - how long one answer stays usable.
   * @param clock - current-time source, injectable so the TTL is testable.
   */
  constructor(
    private readonly source: WhoisSource,
    private readonly ttlMs: number,
    private readonly clock: () => number = Date.now,
  ) {}

  /**
   * Resolve the control-plane identity behind a peer address.
   * @param address - a normalized tailnet peer address.
   * @returns the verified identity of the node behind it.
   * @throws {Error} when the daemon cannot be reached or answers unusably.
   */
  async resolve(address: string): Promise<RegistrationIdentity> {
    const cached = this.cache.get(address)
    if (cached !== undefined && cached.expiresAt > this.clock()) return cached.identity
    const pending = this.inFlight.get(address)
    if (pending !== undefined) return pending
    const lookup = this.source.lookup(address)
      .then(raw => parseWhoisResponse(raw, address))
      .then((identity) => {
        this.cache.set(address, { identity, expiresAt: this.clock() + this.ttlMs })
        return identity
      })
      .finally(() => { this.inFlight.delete(address) })
    this.inFlight.set(address, lookup)
    return lookup
  }

  /**
   * Drop any cached answer for an address.
   * @param address - the peer address whose identity should be re-read next time.
   */
  invalidate(address: string): void {
    this.cache.delete(address)
  }
}
