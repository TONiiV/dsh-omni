import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PROTOCOL_VERSION } from '@deepseek-ai/dsh-device'
import type { RegistrationIdentity } from '@deepseek-ai/dsh-device'
import {
  DeviceRegistry,
  EnrollmentCodes,
  adjudicateRegistration,
} from '@deepseek-ai/dsh-device-tailscale'
import type { ListenerOptions, RegistrationContext } from '@deepseek-ai/dsh-device-tailscale'

const AT = '2026-08-16T00:00:00.000Z'

const OPTIONS: ListenerOptions = {
  providerName: 'tailscale',
  listenAddress: '100.107.200.24',
  listenPort: 7717,
  heartbeatIntervalMs: 15_000,
  missTolerance: 3,
  leaseTtlMs: 60_000,
  defaultConcurrencyLimit: 1,
  dispatchableHarnesses: [],
}

/** The iPhone from the recorded tailnet: a real node that is not a worker. */
const STRANGER: RegistrationIdentity = {
  tsStableID: 'nGKcyEt8eu11CNTRL',
  tsUserLogin: 'tonicistoxic@gmail.com',
  tsNodeKey: 'nodekey:dbd1056a',
  tsDnsName: 'iphone181.tail0665ac.ts.net.',
  remoteAddr: '100.112.1.123',
}

function registerParams(enrollmentCode?: string): Record<string, unknown> {
  return {
    protocolVersion: PROTOCOL_VERSION,
    agentVersion: '0.1.0',
    reportedHostname: 'localhost',
    os: 'iOS',
    arch: 'arm64',
    harnesses: [{ id: 'claude-code', detection: 'in-process', path: null, version: null, probedAt: AT }],
    suggestedConcurrency: 4,
    resumeLeases: [],
    ...enrollmentCode === undefined ? {} : { enrollmentCode },
  }
}

async function context(codes: EnrollmentCodes): Promise<RegistrationContext> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-device-enrollment-'))
  return {
    registry: await DeviceRegistry.load(join(root, 'registry.json')),
    codes,
    options: OPTIONS,
    retire: () => Promise.resolve(),
  }
}

describe('EnrollmentCodes', () => {
  it('issues a code that is usable until its expiry', () => {
    let now = 1_000
    const codes = new EnrollmentCodes(500, () => now)
    const issued = codes.issue()
    expect(issued.expiresAt).toBe(new Date(1_500).toISOString())
    expect(codes.isValid(issued.code)).toBe(true)
    now = 1_500
    expect(codes.isValid(issued.code)).toBe(false)
  })

  it('spends a code exactly once', () => {
    const codes = new EnrollmentCodes(60_000)
    const { code } = codes.issue()
    codes.redeem(code)
    expect(codes.isValid(code)).toBe(false)
    expect(() => { codes.redeem(code) }).toThrow(/not outstanding/)
  })

  it('rejects an absent or unknown code', () => {
    const codes = new EnrollmentCodes(60_000)
    expect(codes.isValid(undefined)).toBe(false)
    expect(codes.isValid('guessed')).toBe(false)
  })

  it('forgets an expired code the first time it is presented', () => {
    let now = 1_000
    const codes = new EnrollmentCodes(500, () => now)
    const { code } = codes.issue()
    now = 1_600
    expect(codes.isValid(code)).toBe(false)
    expect(() => { codes.redeem(code) }).toThrow(/not outstanding/)
  })
})

describe('registration of a node that is not on the allowlist', () => {
  it('refuses it with E_DEVICE_NOT_ENROLLED and leaves no row behind', async () => {
    const ctx = await context(new EnrollmentCodes(60_000))
    const outcome = await adjudicateRegistration(ctx, STRANGER, registerParams(), AT)

    expect(outcome.kind).toBe('reject')
    // The refusal carries the contract's code, and the code is what a caller
    // routes on: the message only restates it for the worker's log.
    expect(outcome).toMatchObject({ kind: 'reject', code: 'E_DEVICE_NOT_ENROLLED' })
    expect(outcome.kind === 'reject' && outcome.message)
      .toMatch(/^E_DEVICE_NOT_ENROLLED: node nGKcyEt8eu11CNTRL is not enrolled/)
    // The refusal behaviour itself: an unknown node gets no registry row, so a
    // stranger cannot make the master remember it by connecting repeatedly.
    expect(ctx.registry.list()).toEqual([])
    expect(ctx.registry.byStableId(STRANGER.tsStableID)).toBeUndefined()
  })

  it('refuses it just the same with a wrong or expired code', async () => {
    let now = 1_000
    const codes = new EnrollmentCodes(500, () => now)
    const ctx = await context(codes)
    const { code } = codes.issue()

    const wrong = await adjudicateRegistration(ctx, STRANGER, registerParams('not-the-code'), AT)
    expect(wrong).toMatchObject({ kind: 'reject', code: 'E_DEVICE_NOT_ENROLLED' })

    now = 2_000
    const expired = await adjudicateRegistration(ctx, STRANGER, registerParams(code), AT)
    expect(expired).toMatchObject({ kind: 'reject', code: 'E_DEVICE_NOT_ENROLLED' })
    expect(ctx.registry.list()).toEqual([])
  })

  it('admits it once with a valid code and never again on that code', async () => {
    const codes = new EnrollmentCodes(60_000)
    const ctx = await context(codes)
    const { code } = codes.issue()

    const enrolled = await adjudicateRegistration(ctx, STRANGER, registerParams(code), AT)
    expect(enrolled.kind).toBe('admit')
    expect(enrolled.kind === 'admit' && enrolled.record.verified.state).toBe('ready')
    expect(enrolled.kind === 'admit' && enrolled.record.verified.displayName).toBe('iphone181.tail0665ac.ts.net.')
    expect(enrolled.kind === 'admit' && enrolled.result.acceptedHarnesses).toEqual(['claude-code'])
    expect(ctx.registry.byStableId(STRANGER.tsStableID)).toBeDefined()

    const impostor = { ...STRANGER, tsStableID: 'nOTHER1234CNTRL', remoteAddr: '100.68.27.122' }
    const reused = await adjudicateRegistration(ctx, impostor, registerParams(code), AT)
    expect(reused).toMatchObject({ kind: 'reject', code: 'E_DEVICE_NOT_ENROLLED' })
    expect(ctx.registry.list()).toHaveLength(1)
  })

  it('re-admits an enrolled node on its StableID alone, with no code', async () => {
    const codes = new EnrollmentCodes(60_000)
    const ctx = await context(codes)
    const { code } = codes.issue()
    await adjudicateRegistration(ctx, STRANGER, registerParams(code), AT)
    await ctx.registry.transition(
      ctx.registry.byStableId(STRANGER.tsStableID)!.verified.deviceId,
      'connection-lost',
      AT,
    )

    const again = await adjudicateRegistration(ctx, STRANGER, registerParams(), AT)
    expect(again.kind).toBe('admit')
    expect(ctx.registry.list()).toHaveLength(1)
  })
})

describe('registration refusals that quarantine an enrolled node', () => {
  const enrol = async (): Promise<RegistrationContext> => {
    const codes = new EnrollmentCodes(60_000)
    const ctx = await context(codes)
    const { code } = codes.issue()
    await adjudicateRegistration(ctx, STRANGER, registerParams(code), AT)
    return ctx
  }

  it('refuses a Tailscale account change and quarantines the row', async () => {
    const ctx = await enrol()
    const outcome = await adjudicateRegistration(
      ctx,
      { ...STRANGER, tsUserLogin: 'someone-else@example.com' },
      registerParams(),
      AT,
    )
    expect(outcome).toMatchObject({ kind: 'reject', code: 'E_DEVICE_IDENTITY_CHANGED', evictWhois: true })
    expect(ctx.registry.byStableId(STRANGER.tsStableID)?.verified.state).toBe('quarantined')
  })

  it('refuses a malformed capability declaration whole', async () => {
    const ctx = await enrol()
    const duplicated = {
      ...registerParams(),
      harnesses: [
        { id: 'codex', detection: 'in-process', path: null, version: null, probedAt: AT },
        { id: 'codex', detection: 'in-process', path: null, version: null, probedAt: AT },
      ],
    }
    const outcome = await adjudicateRegistration(ctx, STRANGER, duplicated, AT)
    expect(outcome).toMatchObject({ kind: 'reject', code: 'E_CAPABILITY_INVALID' })
    expect(ctx.registry.byStableId(STRANGER.tsStableID)?.verified.state).toBe('quarantined')
  })

  it('refuses a protocol version it does not speak', async () => {
    const ctx = await enrol()
    const outcome = await adjudicateRegistration(
      ctx,
      STRANGER,
      { ...registerParams(), protocolVersion: PROTOCOL_VERSION + 1 },
      AT,
    )
    expect(outcome).toMatchObject({ kind: 'reject', code: 'E_PROTOCOL_VERSION' })
    expect(ctx.registry.byStableId(STRANGER.tsStableID)?.verified.state).toBe('quarantined')
  })

  it('refuses wire input too malformed to adjudicate', async () => {
    const ctx = await context(new EnrollmentCodes(60_000))
    await expect(adjudicateRegistration(ctx, STRANGER, {}, AT))
      .rejects.toMatchObject({ code: 'E_PROTOCOL_VERSION' })
    await expect(adjudicateRegistration(ctx, STRANGER, { protocolVersion: PROTOCOL_VERSION }, AT))
      .rejects.toMatchObject({ code: 'E_CAPABILITY_INVALID' })
    await expect(adjudicateRegistration(ctx, STRANGER, { protocolVersion: PROTOCOL_VERSION, harnesses: [null] }, AT))
      .rejects.toMatchObject({ code: 'E_CAPABILITY_INVALID' })
  })
})
