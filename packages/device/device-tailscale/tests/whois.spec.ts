import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import {
  WhoisResolver,
  isTailnetAddress,
  normalizePeerAddress,
  parseWhoisResponse,
} from '@deepseek-ai/dsh-device-tailscale'
import type { WhoisSource } from '@deepseek-ai/dsh-device-tailscale'

// Real `tailscale whois --json 100.112.1.123` output from a live tailnet. The
// recording elided the Services array, which is not JSON; the fixture writes it
// as an empty array and is otherwise verbatim, including the Hostinfo block
// this parser must ignore.
const WHOIS_IPHONE = readFileSync(fileURLToPath(new URL('./fixtures/whois-iphone181.json', import.meta.url)), 'utf8')

const PEER = '100.112.1.123'

describe('parseWhoisResponse', () => {
  it('reads the control-plane identity out of a real whois response', () => {
    const identity = parseWhoisResponse(WHOIS_IPHONE, PEER)
    expect(identity).toEqual({
      tsStableID: 'nGKcyEt8eu11CNTRL',
      tsUserLogin: 'tonicistoxic@gmail.com',
      tsNodeKey: 'nodekey:dbd1056a0cfb4b99875e38aa2dbbf7f1e3b48adf44c05f137d3bb9374ef0017a',
      tsDnsName: 'iphone181.tail0665ac.ts.net.',
      remoteAddr: PEER,
    })
  })

  it('lets nothing derived from Hostinfo into the verified half', () => {
    // The fixture really does carry these device self-reports, so the absence
    // below is the parser's doing and not an empty input.
    expect(WHOIS_IPHONE).toContain('"OS": "iOS"')
    expect(WHOIS_IPHONE).toContain('"Hostname": "localhost"')
    const identity = parseWhoisResponse(WHOIS_IPHONE, PEER)
    expect(Object.values(identity)).not.toContain('iOS')
    expect(Object.values(identity)).not.toContain('localhost')
    expect(JSON.stringify(identity)).not.toMatch(/iOS|localhost|Hostinfo|ComputedName/)
  })

  it('refuses a response that is not JSON', () => {
    expect(() => parseWhoisResponse('no such peer\n', PEER)).toThrow(/non-JSON output/)
  })

  it('refuses a response without a StableID or a login name', () => {
    const noStable = JSON.stringify({ Node: { Name: 'x' }, UserProfile: { LoginName: 'a@b' } })
    const noLogin = JSON.stringify({ Node: { StableID: 'nAAA' }, UserProfile: {} })
    expect(() => parseWhoisResponse(noStable, PEER)).toThrow(/no Node.StableID/)
    expect(() => parseWhoisResponse(noLogin, PEER)).toThrow(/no UserProfile.LoginName/)
    expect(() => parseWhoisResponse('null', PEER)).toThrow(/no Node.StableID/)
  })

  it('treats an empty or non-string optional field as absent', () => {
    const sparse = JSON.stringify({
      Node: { StableID: 'nAAA', Key: '', Name: 42 },
      UserProfile: { LoginName: 'a@b' },
    })
    expect(parseWhoisResponse(sparse, PEER)).toMatchObject({ tsNodeKey: null, tsDnsName: null })
  })
})

describe('tailnet address admission', () => {
  it('admits the tailnet addresses this tailnet actually assigned', () => {
    expect(isTailnetAddress('100.112.1.123')).toBe(true)
    expect(isTailnetAddress('100.107.200.24')).toBe(true)
    expect(isTailnetAddress('fd7a:115c:a1e0::4e01:191')).toBe(true)
  })

  it('refuses everything outside Tailscale\'s ranges', () => {
    expect(isTailnetAddress('192.168.178.59')).toBe(false)
    expect(isTailnetAddress('127.0.0.1')).toBe(false)
    expect(isTailnetAddress('100.63.255.255')).toBe(false)
    expect(isTailnetAddress('::1')).toBe(false)
    expect(isTailnetAddress('not-an-address')).toBe(false)
  })

  it('normalizes what a dual-stack listening socket reports', () => {
    expect(normalizePeerAddress('::ffff:100.112.1.123')).toBe('100.112.1.123')
    expect(normalizePeerAddress('fd7a:115c:a1e0::4e01:191%en0')).toBe('fd7a:115c:a1e0::4e01:191')
    expect(normalizePeerAddress(undefined)).toBeNull()
    expect(normalizePeerAddress('')).toBeNull()
    expect(normalizePeerAddress('unix-socket')).toBeNull()
  })
})

describe('WhoisResolver', () => {
  const sourceOf = (raw = WHOIS_IPHONE): WhoisSource & { lookup: ReturnType<typeof vi.fn> } => ({
    lookup: vi.fn(async () => raw),
  })

  it('answers a repeat lookup from cache instead of forking again', async () => {
    const source = sourceOf()
    const resolver = new WhoisResolver(source, 60_000)
    await resolver.resolve(PEER)
    await resolver.resolve(PEER)
    expect(source.lookup).toHaveBeenCalledTimes(1)
  })

  it('coalesces concurrent lookups of one address into one call', async () => {
    const source = sourceOf()
    const resolver = new WhoisResolver(source, 60_000)
    const [first, second] = await Promise.all([resolver.resolve(PEER), resolver.resolve(PEER)])
    expect(source.lookup).toHaveBeenCalledTimes(1)
    expect(first).toEqual(second)
  })

  it('re-reads after the TTL and after an explicit eviction', async () => {
    const source = sourceOf()
    let now = 1_000
    const resolver = new WhoisResolver(source, 500, () => now)
    await resolver.resolve(PEER)
    now = 1_400
    await resolver.resolve(PEER)
    expect(source.lookup).toHaveBeenCalledTimes(1)
    now = 1_600
    await resolver.resolve(PEER)
    expect(source.lookup).toHaveBeenCalledTimes(2)
    resolver.invalidate(PEER)
    await resolver.resolve(PEER)
    expect(source.lookup).toHaveBeenCalledTimes(3)
  })

  it('caches nothing when the daemon cannot answer', async () => {
    const source: WhoisSource & { lookup: ReturnType<typeof vi.fn> } = {
      lookup: vi.fn(async () => { throw new Error('tailscaled is down') }),
    }
    const resolver = new WhoisResolver(source, 60_000)
    await expect(resolver.resolve(PEER)).rejects.toThrow('tailscaled is down')
    await expect(resolver.resolve(PEER)).rejects.toThrow('tailscaled is down')
    expect(source.lookup).toHaveBeenCalledTimes(2)
  })

  it('caches nothing when the answer cannot be parsed', async () => {
    const resolver = new WhoisResolver(sourceOf('{}'), 60_000)
    await expect(resolver.resolve(PEER)).rejects.toThrow(/no Node.StableID/)
  })
})
