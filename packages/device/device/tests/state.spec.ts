import { describe, expect, it } from 'vitest'
import { DEVICE_TRANSITIONS, applyDeviceTransition, decideRegistration } from '../src/state.ts'
import type { DeviceStateOrigin, DeviceTransition, DeviceTransitionTrigger, RegistrationIdentity } from '../src/state.ts'
import { PROTOCOL_VERSION, deviceId, reportedFactsFrom } from '../src/protocol.ts'
import type { DeviceRegisterParams } from '../src/protocol.ts'
import type { DeviceState, HarnessDeclaration, VerifiedDeviceFacts } from '../src/types.ts'

/**
 * The lifecycle transcribed independently from the contract, so the table is
 * checked against the specification rather than against itself.
 */
const CONTRACT_TRANSITIONS: readonly DeviceTransition[] = [
  { from: 'unregistered', trigger: 'register-accepted', to: 'ready' },
  { from: 'ready', trigger: 'connection-lost', to: 'offline' },
  { from: 'ready', trigger: 'heartbeat-timeout', to: 'offline' },
  { from: 'ready', trigger: 'drain-requested', to: 'draining' },
  { from: 'ready', trigger: 'handshake-rejected', to: 'quarantined' },
  { from: 'offline', trigger: 'register-accepted', to: 'ready' },
  { from: 'offline', trigger: 'handshake-rejected', to: 'quarantined' },
  { from: 'draining', trigger: 'lease-drained', to: 'offline' },
  { from: 'draining', trigger: 'connection-lost', to: 'offline' },
  { from: 'draining', trigger: 'undrain', to: 'ready' },
  { from: 'quarantined', trigger: 'manual-clear', to: 'offline' },
  { from: 'offline', trigger: 'manual-revoke', to: 'revoked' },
  { from: 'ready', trigger: 'manual-revoke', to: 'revoked' },
  { from: 'draining', trigger: 'manual-revoke', to: 'revoked' },
  { from: 'quarantined', trigger: 'manual-revoke', to: 'revoked' },
  { from: 'revoked', trigger: 'manual-revoke', to: 'revoked' },
  { from: 'revoked', trigger: 'manual-repair', to: 'ready' },
]

const ILLEGAL: readonly (readonly [DeviceStateOrigin, DeviceTransitionTrigger])[] = [
  // A revoked device never returns without an operator re-pairing it.
  ['revoked', 'register-accepted'],
  // Quarantine is cleared by a human, never by the device reconnecting.
  ['quarantined', 'register-accepted'],
  // Undrain applies to a draining device only.
  ['offline', 'undrain'],
  // A device with no row has nothing to revoke.
  ['unregistered', 'manual-revoke'],
]

const HARNESS: HarnessDeclaration = {
  id: 'claude-code',
  detection: 'path',
  path: '/usr/local/bin/claude',
  version: 'claude 1.2.3',
  probedAt: '2026-08-16T09:00:00.000Z',
}

const IDENTITY: RegistrationIdentity = {
  tsStableID: 'nGKcyEt8eu11CNTRL',
  tsUserLogin: 'tonicistoxic@gmail.com',
  tsNodeKey: 'nodekey:abc',
  tsDnsName: 'mac-mini.tail1234.ts.net',
  remoteAddr: '100.64.0.7',
}

const PARAMS: DeviceRegisterParams = {
  protocolVersion: PROTOCOL_VERSION,
  agentVersion: '0.1.0',
  reportedHostname: 'localhost',
  os: 'darwin',
  arch: 'arm64',
  harnesses: [HARNESS],
  suggestedConcurrency: 4,
  resumeLeases: [],
}

/** An enrolled row for the identity above, in the given state. */
function enrolled(state: DeviceState, overrides: Partial<VerifiedDeviceFacts> = {}): VerifiedDeviceFacts {
  return {
    deviceId: deviceId('dev-1'),
    tsStableID: IDENTITY.tsStableID,
    tsUserLogin: IDENTITY.tsUserLogin,
    tsNodeKey: IDENTITY.tsNodeKey,
    tsDnsName: IDENTITY.tsDnsName,
    lastVerifiedAddr: IDENTITY.remoteAddr,
    displayName: 'mac mini',
    state,
    stateChangedAt: '2026-08-16T08:00:00.000Z',
    lastSeenAt: '2026-08-16T08:30:00.000Z',
    concurrencyLimit: 2,
    pairedAt: '2026-08-01T00:00:00.000Z',
    pairedBy: 'tonic',
    revokedAt: null,
    revokeReason: null,
    ...overrides,
  }
}

describe('device lifecycle table', () => {
  it('exports exactly the contract transitions, as data', () => {
    const key = (transition: DeviceTransition): string =>
      `${transition.from}|${transition.trigger}|${transition.to}`
    expect([...DEVICE_TRANSITIONS].map(key).sort()).toEqual([...CONTRACT_TRANSITIONS].map(key).sort())
  })

  it.each(CONTRACT_TRANSITIONS.map(transition => [transition.from, transition.trigger, transition.to] as const))(
    'moves %s on %s to %s',
    (from, trigger, to) => {
      expect(applyDeviceTransition(from, trigger)).toBe(to)
    },
  )

  it.each(ILLEGAL)('refuses %s on %s', (from, trigger) => {
    expect(() => applyDeviceTransition(from, trigger)).toThrow(/is not legal/)
  })

  it('names the illegal pair with the seam error code', () => {
    expect(() => applyDeviceTransition('revoked', 'register-accepted')).toThrow(
      expect.objectContaining({ code: 'E_ILLEGAL_TRANSITION' }),
    )
  })
})

describe('registration adjudication', () => {
  it('admits an allowlisted device and keeps its device id', () => {
    const known = enrolled('offline')
    expect(decideRegistration({ identity: IDENTITY, params: PARAMS, known, enrollmentValid: false })).toEqual({
      kind: 'authorize',
      deviceId: known.deviceId,
      trigger: 'register-accepted',
    })
  })

  it('enrols an unknown node that redeems a valid code', () => {
    expect(decideRegistration({ identity: IDENTITY, params: PARAMS, known: undefined, enrollmentValid: true }))
      .toEqual({ kind: 'enroll', trigger: 'register-accepted' })
  })

  it('creates no row for an unknown node without a usable code', () => {
    expect(decideRegistration({ identity: IDENTITY, params: PARAMS, known: undefined, enrollmentValid: false }))
      .toMatchObject({ kind: 'reject', code: 'E_DEVICE_NOT_ENROLLED', trigger: null })
  })

  it('rejects a protocol mismatch and quarantines only an enrolled device', () => {
    const params = { ...PARAMS, protocolVersion: PROTOCOL_VERSION + 1 }
    expect(decideRegistration({ identity: IDENTITY, params, known: enrolled('ready'), enrollmentValid: false }))
      .toMatchObject({ kind: 'reject', code: 'E_PROTOCOL_VERSION', trigger: 'handshake-rejected' })
    expect(decideRegistration({ identity: IDENTITY, params, known: undefined, enrollmentValid: true }))
      .toMatchObject({ kind: 'reject', code: 'E_PROTOCOL_VERSION', trigger: null })
  })

  it('keeps a revoked device revoked', () => {
    expect(decideRegistration({
      identity: IDENTITY,
      params: PARAMS,
      known: enrolled('revoked'),
      enrollmentValid: true,
    })).toMatchObject({ kind: 'reject', code: 'E_DEVICE_REVOKED', trigger: null })
  })

  it('quarantines a node whose Tailscale account changed', () => {
    expect(decideRegistration({
      identity: IDENTITY,
      params: PARAMS,
      known: enrolled('offline', { tsUserLogin: 'someone-else@example.com' }),
      enrollmentValid: false,
    })).toMatchObject({ kind: 'reject', code: 'E_DEVICE_IDENTITY_CHANGED', trigger: 'handshake-rejected' })
  })

  it('rejects a malformed capability declaration before admitting an allowlisted device', () => {
    const params = { ...PARAMS, harnesses: [HARNESS, { ...HARNESS, path: 'claude' }] }
    expect(decideRegistration({ identity: IDENTITY, params, known: enrolled('offline'), enrollmentValid: false }))
      .toMatchObject({ kind: 'reject', code: 'E_CAPABILITY_INVALID', trigger: 'handshake-rejected' })
  })

  it('rejects a malformed capability declaration from an unknown node without creating a row', () => {
    const params = { ...PARAMS, harnesses: [{ ...HARNESS, id: '' }] }
    expect(decideRegistration({ identity: IDENTITY, params, known: undefined, enrollmentValid: true }))
      .toMatchObject({ kind: 'reject', code: 'E_CAPABILITY_INVALID', trigger: null })
  })
})

describe('reported facts cannot reach the authorization decision', () => {
  it('refuses a worker-claimed value in the verified identity', () => {
    const reported = reportedFactsFrom(PARAMS, '2026-08-16T09:00:01.000Z')
    decideRegistration({
      identity: {
        ...IDENTITY,
        // @ts-expect-error a worker-reported value is not admissible as the allowlist key
        tsStableID: reported.reportedAgentVersion,
      },
      params: PARAMS,
      known: undefined,
      enrollmentValid: false,
    })
    decideRegistration({
      // @ts-expect-error the reported half is not a control-plane identity
      identity: reported,
      params: PARAMS,
      known: undefined,
      enrollmentValid: false,
    })
    expect(reported.reportedAt).toBe('2026-08-16T09:00:01.000Z')
  })
})
