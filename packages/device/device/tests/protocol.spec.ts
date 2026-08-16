import { describe, expect, it } from 'vitest'
import { assertNever } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import {
  DEVICE_MESSAGE_DIRECTIONS,
  DEVICE_METHODS,
  PROTOCOL_VERSION,
  TAILNET_IPV4_CIDR,
  TAILNET_IPV6_PREFIX,
  assertHarnessDeclarations,
  deviceId,
  harnessDeclarationProblem,
  leaseId,
  reportedFactsFrom,
  revealReported,
} from '../src/protocol.ts'
import type { DeviceMessage, DeviceMessageDirection, DeviceRegisterParams } from '../src/protocol.ts'
import type { HarnessDeclaration, HarnessDetection } from '../src/types.ts'
// Loads the `SessionEventMap` declaration merging that names `device/state-changed`;
// without it this file compiles against the unaugmented map in the full build graph.
import '../src/index.ts'

const DEVICE = deviceId('dev-1')
const LEASE = leaseId('lease-1')

const STATE_CHANGED: SessionEvent = {
  type: 'device/state-changed',
  seq: 1,
  time: 1_760_000_000_000,
  data: { deviceId: DEVICE, from: 'offline', to: 'ready', trigger: 'register-accepted', displayName: 'mac mini' },
}

const HARNESS: HarnessDeclaration = {
  id: 'claude-code',
  detection: 'path',
  path: '/usr/local/bin/claude',
  version: 'claude 1.2.3',
  probedAt: '2026-08-16T09:00:00.000Z',
}

const REGISTER: DeviceRegisterParams = {
  protocolVersion: PROTOCOL_VERSION,
  agentVersion: '0.1.0',
  reportedHostname: 'localhost',
  os: 'darwin',
  arch: 'arm64',
  harnesses: [HARNESS],
  suggestedConcurrency: 4,
  resumeLeases: [LEASE],
}

/**
 * Closed-union sink: every method is handled explicitly and the tail is
 * `assertNever`, so a message added to either map fails compilation here.
 */
function directionOf(message: DeviceMessage): DeviceMessageDirection {
  switch (message.method) {
    case 'device.hello':
    case 'device.lease.start':
    case 'device.lease.cancel':
    case 'device.capabilities.refresh':
      return 'master-to-worker'
    case 'device.register':
    case 'device.heartbeat':
    case 'session.event':
    case 'device.lease.end':
    case 'device.capabilities':
    case 'device.goodbye':
      return 'worker-to-master'
    default:
      return assertNever(message, 'DeviceMessage')
  }
}

/** One well-formed sample of every message the protocol defines. */
const MESSAGES: readonly DeviceMessage[] = [
  {
    method: 'device.hello',
    params: { protocolVersion: PROTOCOL_VERSION, masterInstanceId: 'master-1', serverTime: '2026-08-16T09:00:00.000Z' },
  },
  { method: 'device.register', params: REGISTER },
  { method: 'device.heartbeat', params: { deviceId: DEVICE, leases: [{ leaseId: LEASE, phase: 'running' }] } },
  {
    method: 'device.lease.start',
    params: { leaseId: LEASE, harnessId: 'claude-code', task: 'fix the build', ttlMs: 600_000 },
  },
  { method: 'session.event', params: { sessionId: 'session-1', event: STATE_CHANGED, leaseId: LEASE } },
  { method: 'device.lease.end', params: { leaseId: LEASE, outcome: 'ok' } },
  { method: 'device.lease.cancel', params: { leaseId: LEASE, reason: 'user interrupted' } },
  { method: 'device.capabilities', params: { harnesses: [HARNESS] } },
  { method: 'device.capabilities.refresh', params: {} },
  { method: 'device.goodbye', params: { reason: 'drain' } },
]

describe('device wire protocol', () => {
  it('pins the version and the admissible peer ranges', () => {
    expect(PROTOCOL_VERSION).toBe(1)
    expect(TAILNET_IPV4_CIDR).toBe('100.64.0.0/10')
    expect(TAILNET_IPV6_PREFIX).toBe('fd7a:115c:a1e0::/48')
  })

  it('defines every message of the handshake exactly once', () => {
    expect([...DEVICE_METHODS].sort()).toEqual([
      'device.capabilities',
      'device.capabilities.refresh',
      'device.goodbye',
      'device.heartbeat',
      'device.hello',
      'device.lease.cancel',
      'device.lease.end',
      'device.lease.start',
      'device.register',
      'session.event',
    ])
    expect(new Set(MESSAGES.map(message => message.method)).size).toBe(DEVICE_METHODS.length)
  })

  it('exhausts the discriminant: every sample narrows and agrees with the direction table', () => {
    for (const message of MESSAGES) {
      expect(directionOf(message)).toBe(DEVICE_MESSAGE_DIRECTIONS[message.method])
    }
  })

  it('throws on a value that escaped the union at run time', () => {
    const impostor = { method: 'device.teleport', params: {} } as unknown as DeviceMessage
    expect(() => directionOf(impostor)).toThrow(/unreachable variant in DeviceMessage/)
  })
})

describe('capability declaration validation', () => {
  it('accepts a well-formed declaration', () => {
    expect(harnessDeclarationProblem([HARNESS, { ...HARNESS, id: 'codex', detection: 'in-process', path: null }]))
      .toBeNull()
    expect(() => { assertHarnessDeclarations([HARNESS]) }).not.toThrow()
  })

  it('accepts an absolute Windows path from a Windows worker', () => {
    expect(harnessDeclarationProblem([{ ...HARNESS, path: 'C:\\Program Files\\claude.exe' }])).toBeNull()
  })

  it.each([
    [[{ ...HARNESS, id: '' }], /empty id/],
    [[HARNESS, HARNESS], /declared more than once/],
    [[{ ...HARNESS, detection: 'guess' as HarnessDetection }], /unknown detection/],
    [[{ ...HARNESS, path: null }], /declares no path/],
    [[{ ...HARNESS, path: '' }], /declares no path/],
    [[{ ...HARNESS, path: 'claude' }], /relative path/],
  ])('rejects declaration %#', (harnesses: HarnessDeclaration[], expected: RegExp) => {
    expect(harnessDeclarationProblem(harnesses)).toMatch(expected)
    expect(() => { assertHarnessDeclarations(harnesses) }).toThrow(
      expect.objectContaining({ code: 'E_CAPABILITY_INVALID' }),
    )
  })
})

describe('reported facts', () => {
  it('brands every worker claim and stamps the master receive time', () => {
    const reported = reportedFactsFrom(REGISTER, '2026-08-16T09:00:01.000Z')
    expect(revealReported(reported.reportedHostname!)).toBe('localhost')
    expect(revealReported(reported.reportedOs!)).toBe('darwin')
    expect(revealReported(reported.reportedArch!)).toBe('arm64')
    expect(revealReported(reported.reportedAgentVersion)).toBe('0.1.0')
    expect(revealReported(reported.reportedProtocolVersion)).toBe(PROTOCOL_VERSION)
    expect(revealReported(reported.reportedHarnesses)).toEqual([HARNESS])
    expect(revealReported(reported.reportedConcurrency!)).toBe(4)
    expect(reported.reportedAt).toBe('2026-08-16T09:00:01.000Z')
  })

  it('records an unstated hostname, OS, or architecture as absent rather than empty', () => {
    const reported = reportedFactsFrom(
      { ...REGISTER, reportedHostname: '', os: '', arch: '' },
      '2026-08-16T09:00:01.000Z',
    )
    expect(reported.reportedHostname).toBeNull()
    expect(reported.reportedOs).toBeNull()
    expect(reported.reportedArch).toBeNull()
  })
})

describe('branded ids', () => {
  it('carries the value through unchanged', () => {
    expect(deviceId('dev-2')).toBe('dev-2')
    expect(leaseId('lease-2')).toBe('lease-2')
  })
})
